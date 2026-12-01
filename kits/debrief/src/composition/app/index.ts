import { createClient, type Client } from "@libsql/client";
import { createAppRegistry, type AppRegistry } from "../../adapters/auth/index.js";
import type { McpAuthMode } from "../../adapters/auth/mcp.js";
import { DebriefService, type DebriefSession, type MemoryStoreLike, type PhoneDirectory, type TextInference } from "../../functions/index.js";
import { createDebriefPersistence, type DebriefPersistence, type LibsqlDebriefPersistence } from "../../functions/persistence.js";
import { LibsqlVoiceDestinationStore, VoiceDestinationService } from "../../functions/voice-destinations.js";
import { createInstructionPlugin, type InstructionPlugin } from "../../instructions/plugin.js";
import { createMemoryStore, type MemoryContext, type MemoryReadQuery, type MemoryStore, type MemoryWriteInput } from "../../memory/plugin.js";
import { createDemoPluginRegistry, type DemoPluginContext, type PluginContextInput, type PluginRegistry } from "../../plugins/registry/index.js";
import { handleProxyRequest } from "../../adapters/proxy/index.js";
import type { ClaimDueInput, CompleteCallInput, FailCallInput, ScheduleCallInput, ScheduledCallOperations } from "../../scheduler/index.js";
import { createScheduledCallStore, type LibsqlScheduledCallStore } from "../../scheduler/index.js";
import { createTelemetryStore, type TelemetryStore } from "../../telemetry/index.js";
import { VoiceSimulator } from "../../adapters/voice/index.js";
import { createLibsqlStorageAdapter } from "../../storage/libsql.js";
import { createDeclarativeModelRouter, createTelemetryExporter, type StorageAdapter, type TelemetryExportConfig } from "@kitstackco/sdk";
import { createTwilioVerifyClient } from "@kitstackco/voice";

/** Guardrail: at most this many calls may be placed for one user in a rolling 24h window. */
const DAILY_SCHEDULED_CALL_LIMIT = 5;
/** Calls per day across every self-service organization; caps Twilio and OpenAI spend now that anyone signed in can schedule. */
const DEFAULT_SELF_SERVICE_DAILY_CALL_LIMIT = 20;

export interface DemoApp {
  readonly client: Client;
  readonly orgId: string;
  readonly appId: string | null;
  readonly telemetry: TelemetryStore;
  readonly modelRouter: ReturnType<typeof createDeclarativeModelRouter>;
  readonly apps: AppRegistry;
  readonly memory: MemoryStore;
  readonly instructions: InstructionPlugin;
  readonly debrief: DebriefService;
  readonly voice: VoiceSimulator;
  /** Self-service callback-number registration and verification (Twilio Verify). */
  readonly phone: VoiceDestinationService;
  /** Registry-backed scheduled-call operations. The provider seam is owned by the poller. */
  readonly scheduler: ScheduledCallOperations;
  /** Scoped SDK storage (sql + objects) for this org and kit. */
  readonly storage: StorageAdapter;
  readonly plugins: PluginRegistry;
  readonly mcpAuthMode: McpAuthMode;
  readonly adminToken: string;
  /**
   * Every organization's workspace on the same database, telemetry and
   * scheduler store. This app is the operator organization's workspace.
   */
  readonly tenants: DebriefTenants;
  /** Clears this organization's sessions, memory, scheduled calls and telemetry. */
  reset(): Promise<void>;
  /** Closes the shared database and telemetry for every workspace. */
  close(): Promise<void>;
}

/**
 * Per-organization workspaces of one debrief host. Workspaces are created on
 * first use and cached; they share the libSQL client, the telemetry store,
 * the app registry and the scheduled-call store, so a new tenant adds no
 * connections and no polling.
 */
export interface DebriefTenants {
  /** The operator organization (`org-demo` by default); admin routes use it. */
  readonly operatorOrgId: string;
  /** The workspace of one organization. */
  forOrg(orgId: string): Promise<DemoApp>;
  /** The workspace that owns a session (voice callbacks carry only the session). */
  forSession(sessionId: string): Promise<DemoApp>;
  /** Remember the organization an authenticated MCP principal acts in. */
  bindPrincipal(principal: string, orgId: string): void;
  /** The organization bound to a principal by authentication, if any. */
  orgForPrincipal(principal: string): string | undefined;
  /** The session of a provider call, in any organization. */
  sessionIdForProviderCall(providerCallId: string): Promise<string | null>;
  /** Organizations with a workspace in this process. */
  loadedOrgIds(): string[];
}

export interface CreateDemoAppOptions {
  url?: string;
  /** Optional libSQL/Turso auth token for a remote demo database. */
  authToken?: string;
  orgId?: string;
  appId?: string | null;
  secret?: string;
  /** Explicit MCP auth mode. Defaults to none for loopback-only development. */
  mcpAuthMode?: McpAuthMode;
  /** Separate operator token required to register/issue apps in app-token mode. */
  adminToken?: string;
  /** Optional host-owned OTel/OTLP exporter for the metadata-only telemetry stream. */
  telemetry?: TelemetryExportConfig;
  /** Export failures are reported here while local telemetry remains available. */
  onTelemetryExportError?: (error: Error) => void | Promise<void>;
  /** Declarative model policy used by text inference in the debrief host. */
  models?: { conversation?: string; extraction?: string; fallback?: string };
  /** Keeps the existing operator demo dialable while self-service numbers roll out. */
  operatorFallback?: { orgId?: string; destination?: string } | null;
  /** Twilio Verify config for self-service phone verification; an empty serviceSid disables the feature. */
  twilioVerify?: { accountSid?: string; authToken?: string; serviceSid?: string; fetch?: (input: string, init?: RequestInit) => Promise<Response> };
  /** Calls per day across every organization except the operator's (default 20). */
  selfServiceDailyCallLimit?: number;
}

const KIT_ID = "kit:debrief";
const MAX_ORG_ID_LENGTH = 200;

interface SharedResources {
  readonly client: Client;
  readonly appId: string | null;
  readonly telemetry: TelemetryStore;
  readonly modelRouter: ReturnType<typeof createDeclarativeModelRouter>;
  readonly apps: AppRegistry;
  readonly memory: MemoryStore;
  readonly debriefStore: LibsqlDebriefPersistence;
  readonly scheduledCallStore: LibsqlScheduledCallStore;
  readonly mcpAuthMode: McpAuthMode;
  readonly adminToken: string;
  readonly tenants: DebriefTenants;
  readonly operatorFallback: CreateDemoAppOptions["operatorFallback"];
  readonly twilioVerify: CreateDemoAppOptions["twilioVerify"];
  readonly selfServiceDailyCallLimit: number;
  close(): Promise<void>;
}

/**
 * The debrief host's operator workspace. Other organizations' workspaces are
 * reached through `app.tenants`; they all share one client and telemetry store.
 */
export async function createDemoApp(options: CreateDemoAppOptions = {}): Promise<DemoApp> {
  const operatorOrgId = options.orgId ?? "org-demo";
  const appId = options.appId ?? null;
  const mcpAuthMode = options.mcpAuthMode ?? "none";
  const adminToken = options.adminToken ?? "demo-admin-token";
  if (!adminToken.trim()) throw new Error("adminToken must not be empty");
  const client = createClient({
    url: options.url ?? ":memory:",
    ...(options.authToken ? { authToken: options.authToken } : {}),
  });
  const telemetry = await createTelemetryStore({
    client,
    exporter: createTelemetryExporter(options.telemetry),
    onExportError: options.onTelemetryExportError
      ? (error) => options.onTelemetryExportError!(error)
      : undefined,
  });
  const modelRouter = createDeclarativeModelRouter({
    policy: {
      models: {
        conversation: options.models?.conversation ?? "gpt-4o-mini",
        extraction: options.models?.extraction ?? "gpt-4o-mini",
      },
      fallback: options.models?.fallback,
    },
    telemetry,
  });
  const apps = createAppRegistry({ secret: options.secret ?? "demo-secret-at-least-32-characters-long" });
  const memory = createMemoryStore(client, telemetry);
  // Session, customer and draft rows are org-keyed; the scoped storage
  // adapter passes SQL through, so one store serves every workspace.
  const debriefStore = createDebriefPersistence(client, {
    storage: createLibsqlStorageAdapter(client, { scope: { orgId: operatorOrgId, kitId: KIT_ID } }),
  });
  const scheduledCallStore = createScheduledCallStore(client);

  const workspaces = new Map<string, Promise<DemoApp>>();
  const ready = new Map<string, DemoApp>();
  const principals = new Map<string, string>();
  let closed = false;

  const tenants: DebriefTenants = {
    operatorOrgId,
    forOrg(orgId) {
      const normalized = normalizeOrgId(orgId);
      let workspace = workspaces.get(normalized);
      if (!workspace) {
        workspace = createWorkspace(shared, normalized).then((created) => {
          ready.set(normalized, created);
          return created;
        }, (error: unknown) => {
          workspaces.delete(normalized);
          throw error;
        });
        workspaces.set(normalized, workspace);
      }
      return workspace;
    },
    async forSession(sessionId) {
      for (const workspace of ready.values()) {
        if (hasSession(workspace, sessionId)) return workspace;
      }
      const orgId = await debriefStore.findSessionOrgId(sessionId, KIT_ID);
      if (!orgId) throw new Error(`Debrief session "${sessionId}" was not found`);
      const workspace = await tenants.forOrg(orgId);
      await workspace.debrief.hydrateSession(sessionId);
      return workspace;
    },
    bindPrincipal(principal, orgId) {
      principals.set(principal, normalizeOrgId(orgId));
    },
    orgForPrincipal: (principal) => principals.get(principal),
    sessionIdForProviderCall: (providerCallId) => scheduledCallStore.findSessionIdByProviderCallId(providerCallId),
    loadedOrgIds: () => [...ready.keys()],
  };

  const shared: SharedResources = {
    client, appId, telemetry, modelRouter, apps, memory, debriefStore, scheduledCallStore, mcpAuthMode, adminToken, tenants,
    operatorFallback: options.operatorFallback,
    twilioVerify: options.twilioVerify,
    selfServiceDailyCallLimit: options.selfServiceDailyCallLimit ?? DEFAULT_SELF_SERVICE_DAILY_CALL_LIMIT,
    async close() {
      if (closed) return;
      closed = true;
      await telemetry.close();
      client.close();
    },
  };

  return tenants.forOrg(operatorOrgId);
}

/** One organization's debrief workspace on the shared resources. */
async function createWorkspace(shared: SharedResources, orgId: string): Promise<DemoApp> {
  const { client, appId, telemetry, modelRouter, apps, memory, debriefStore, scheduledCallStore, mcpAuthMode, adminToken, tenants } = shared;
  const options = { operatorFallback: shared.operatorFallback, twilioVerify: shared.twilioVerify };
  const storage = createLibsqlStorageAdapter(client, { scope: { orgId, kitId: KIT_ID } });
  const initialSessions = await debriefStore.loadSessions(orgId, KIT_ID);
  const instructions = createInstructionPlugin({ kitId: "kit:debrief", context: "prebrief" });
  const voiceDestinationStore = new LibsqlVoiceDestinationStore(client);
  const twilioVerifyConfig = options.twilioVerify ?? {};
  const verifyServiceSid = twilioVerifyConfig.serviceSid?.trim() ?? "";
  const phone = new VoiceDestinationService({
    store: voiceDestinationStore,
    ...(verifyServiceSid
      ? {
        verify: createTwilioVerifyClient({
          accountSid: twilioVerifyConfig.accountSid ?? "",
          authToken: twilioVerifyConfig.authToken ?? "",
          serviceSid: verifyServiceSid,
          ...(twilioVerifyConfig.fetch ? { fetch: twilioVerifyConfig.fetch } : {}),
        }),
      }
      : {}),
  });
  const phoneDirectory: PhoneDirectory = { hasVerifiedNumber: (scopeOrgId, userId) => phone.hasVerifiedNumber(scopeOrgId, userId) };
  const operatorFallback = options.operatorFallback?.destination?.trim()
    ? { orgId: options.operatorFallback.orgId?.trim() || "org-demo", destination: options.operatorFallback.destination.trim() }
    : null;
  let plugins!: PluginRegistry;
  let debrief!: DebriefService;
  let voice!: VoiceSimulator;

  const dispatchContext = (context: MemoryContext): PluginContextInput => ({
    orgId: context.orgId,
    appId: context.appId,
    sessionId: context.sessionId,
    traceId: context.traceId,
    parentId: context.parentId,
    telemetry,
  });

  const memoryBoundary: MemoryStoreLike = {
    writeCandidate: (input, context) => plugins.dispatch("memory:default", { operation: "write_candidate", input, context }, dispatchContext(context)),
    approveCandidate: (memoryId, context) => plugins.dispatch("memory:default", { operation: "approve", memoryId, context }, dispatchContext(context)),
    publishCandidate: (memoryId, context) => plugins.dispatch("memory:default", { operation: "publish", memoryId, context }, dispatchContext(context)),
    readRelevant: (query, context) => plugins.dispatch("memory:default", { operation: "read_relevant", query, context }, dispatchContext(context)),
  };

  const instructionBoundary: InstructionPlugin = {
    ...instructions,
    invoke: (request, context) => plugins.dispatch("instructions:debrief-baseline", { request }, {
      orgId: context.orgId,
      appId: context.appId,
      sessionId: context.sessionId,
      traceId: context.traceId,
      parentId: context.parentId,
      telemetry,
    }),
    resolve: (request, context) => plugins.dispatch("instructions:debrief-baseline", { request }, {
      orgId: context.orgId,
      appId: context.appId,
      sessionId: context.sessionId,
      traceId: context.traceId,
      parentId: context.parentId,
      telemetry,
    }),
  };

  const pluginHandlers = {
    "persistence:libsql": async (input: unknown) => {
      const request = input as { operation?: string; run?: () => Promise<unknown> };
      const operation = request.operation ?? "health";
      await client.execute("SELECT 1");
      return request.run ? request.run() : { operation, backend: "libsql", durable: true };
    },
    "memory:default": async (input: unknown, context: DemoPluginContext) => {
      const request = input as { operation: string; input?: MemoryWriteInput; memoryId?: string; query?: MemoryReadQuery; context: MemoryContext };
      if (request.operation === "write_candidate" && request.input) {
        return plugins.dispatch("persistence:libsql", { operation: "memory.write_candidate", run: () => memory.writeCandidate(request.input!, request.context) }, contextToPluginInput(context, telemetry));
      }
      if (request.operation === "approve" && request.memoryId) {
        return plugins.dispatch("persistence:libsql", { operation: "memory.approve", run: () => memory.approveCandidate(request.memoryId!, request.context) }, contextToPluginInput(context, telemetry));
      }
      if (request.operation === "publish" && request.memoryId) {
        return plugins.dispatch("persistence:libsql", { operation: "memory.publish", run: () => memory.publishCandidate(request.memoryId!, request.context) }, contextToPluginInput(context, telemetry));
      }
      if (request.operation === "read_relevant" && request.query) {
        return plugins.dispatch("persistence:libsql", { operation: "memory.read_relevant", run: () => memory.readRelevant(request.query!, request.context) }, contextToPluginInput(context, telemetry));
      }
      if (request.operation === "reset") {
        return plugins.dispatch("persistence:libsql", { operation: "memory.reset", run: async () => { await memory.reset(request.context); return { ok: true }; } }, contextToPluginInput(context, telemetry));
      }
      throw new Error(`Unknown memory plugin operation: ${request.operation}`);
    },
    "instructions:debrief-baseline": async (input: unknown, context: DemoPluginContext) => {
      const request = (input as { request: Parameters<InstructionPlugin["resolve"]>[0] }).request;
      return instructions.resolve(request, context);
    },
    "kit:debrief": async (input: unknown) => {
      const request = input as {
        operation: string;
        sessionId?: string;
        goal?: string;
        company?: string;
        contactName?: string;
        location?: string;
        callbackAt?: string;
        callbackTimezone?: string;
        bufferMinutes?: number;
        prebriefCallAt?: string;
        correction?: string;
        outcome?: "confirmed" | "partial";
        memoryId?: string;
        ownerId?: string;
        phone?: string;
        code?: string;
      };
      if (request.operation === "prepare") {
        if (request.company && request.contactName && request.location && request.callbackAt && request.callbackTimezone) {
          // A prepare that also schedules a prebrief call places two calls
          // for this owner, not one; check the cap against the total.
          const callsToPlace = request.prebriefCallAt ? 2 : 1;
          // Operators in the operator org are not capped; every other owner is.
          if (request.ownerId && orgId !== tenants.operatorOrgId) {
            const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            const placedToday = await scheduler.countForOwnerSince(orgId, request.ownerId, since);
            if (placedToday + callsToPlace > DAILY_SCHEDULED_CALL_LIMIT) {
              throw new Error(`Daily call limit reached (${DAILY_SCHEDULED_CALL_LIMIT} per day). Try scheduling again tomorrow.`);
            }
          }
          if (orgId !== tenants.operatorOrgId) {
            const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
            const placedByEveryone = await scheduler.countOutsideOrgSince(tenants.operatorOrgId, since);
            if (placedByEveryone + callsToPlace > shared.selfServiceDailyCallLimit) {
              throw new Error("The demo has reached today's call capacity. Try scheduling again tomorrow.");
            }
          }
          const prepared = await debrief.prepareDebrief({
            goal: request.goal ?? "",
            company: request.company,
            contactName: request.contactName,
            location: request.location,
            callbackAt: request.callbackAt,
            callbackTimezone: request.callbackTimezone,
            bufferMinutes: request.bufferMinutes,
            prebriefCallAt: request.prebriefCallAt,
            ownerId: request.ownerId,
          });
          if ("scheduled_call_at" in prepared && "session_id" in prepared) {
            await scheduler.schedule({
              orgId,
              sessionId: String(prepared.session_id),
              scheduledAt: String(prepared.scheduled_call_at),
              purpose: "debrief",
              ownerId: request.ownerId,
            });
            if ("prebrief_call_at" in prepared && prepared.prebrief_call_at) {
              await scheduler.schedule({
                orgId,
                sessionId: String(prepared.session_id),
                scheduledAt: String(prepared.prebrief_call_at),
                purpose: "prebrief",
                ownerId: request.ownerId,
              });
            }
          }
          return prepared;
        }
        return debrief.prepareDebrief({ goal: request.goal ?? "", ownerId: request.ownerId });
      }
      if (request.operation === "get_session" && request.sessionId) return debrief.getSession(request.sessionId);
      if (request.operation === "get_debrief" && request.sessionId) return debrief.getDebrief(request.sessionId);
      if (request.operation === "confirm" && request.sessionId) return request.outcome === "partial" ? debrief.markPartial(request.sessionId) : debrief.confirmDebrief(request.sessionId);
      if (request.operation === "teach" && request.sessionId && request.correction) return debrief.teachFromCorrection(request.sessionId, request.correction);
      if (request.operation === "approve" && request.sessionId && request.memoryId) return debrief.approve(request.sessionId, request.memoryId);
      if (request.operation === "publish" && request.sessionId && request.memoryId) return debrief.publish(request.sessionId, request.memoryId);
      if (request.operation === "register_phone" && request.ownerId && request.phone) return phone.register(orgId, request.ownerId, request.phone);
      if (request.operation === "verify_phone" && request.ownerId && request.phone && request.code) return phone.verifyCode(orgId, request.ownerId, request.phone, request.code);
      if (request.operation === "get_phone" && request.ownerId) return phone.status(orgId, request.ownerId);
      if (request.operation === "remove_phone" && request.ownerId) { await phone.remove(orgId, request.ownerId); return { removed: true }; }
      throw new Error(`Unknown debrief kit operation: ${request.operation}`);
    },
    "ai:demo-compatible": async (input: unknown) => {
      const request = (input as { request: Request }).request;
      const body = await request.clone().json() as { model?: string };
      return new Response(JSON.stringify({
        id: `demo-${crypto.randomUUID()}`,
        object: "chat.completion",
        model: body.model ?? "gpt-4o-mini",
        choices: [{ index: 0, message: { role: "assistant", content: "Demo extraction complete." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      }), { status: 200, headers: { "content-type": "application/json" } });
    },
    "http:demo-routes": async (input: unknown) => ({ accepted: true, ...(input as Record<string, unknown>) }),
    "trigger:voice-http": async (input: unknown) => {
      const request = input as { operation: string; sessionId: string };
      if (request.operation === "start") return voice.start(request.sessionId);
      if (request.operation === "complete") return voice.complete(request.sessionId, (input as { outcome: "confirmed" | "partial" }).outcome);
      throw new Error(`Unknown voice trigger operation: ${request.operation}`);
    },
    "channel:voice": async (input: unknown) => {
      const request = input as { operation: string; sessionId: string };
      if (request.operation === "status") return voice.status(request.sessionId);
      if (request.operation === "advance") return voice.advance(request.sessionId);
      throw new Error(`Unknown voice channel operation: ${request.operation}`);
    },
    "proxy:demo-openai-compatible": async (input: unknown, context: DemoPluginContext) => {
      const request = (input as { request: Request }).request;
      return handleProxyRequest(request, {
        registry: apps,
        telemetry,
        upstream: (upstreamRequest) => plugins.dispatch("ai:demo-compatible", { request: upstreamRequest }, contextToPluginInput(context, telemetry)),
      });
    },
    "scheduler:scheduled-calls": async (input: unknown, context: DemoPluginContext) => {
      const request = input as {
        operation: "schedule" | "claim_due" | "complete" | "fail" | "reset";
        input?: ScheduleCallInput | ClaimDueInput | CompleteCallInput | FailCallInput | { orgId: string };
      };
      const persist = <T>(operation: string, run: () => Promise<T>) => plugins.dispatch("persistence:libsql", {
        operation,
        run,
      }, contextToPluginInput(context, telemetry));
      if (request.operation === "schedule") {
        return persist("scheduled_call.schedule", () => scheduledCallStore.schedule(request.input as ScheduleCallInput));
      }
      if (request.operation === "claim_due") {
        return plugins.dispatch("persistence:libsql", {
          operation: "scheduled_call.claim_due",
          run: () => scheduledCallStore.claimDue(request.input as ClaimDueInput),
        }, { ...contextToPluginInput(context, telemetry), unrecorded: nothingClaimed });
      }
      if (request.operation === "complete") {
        return persist("scheduled_call.complete", () => scheduledCallStore.complete(request.input as CompleteCallInput));
      }
      if (request.operation === "fail") {
        return persist("scheduled_call.fail", () => scheduledCallStore.fail(request.input as FailCallInput));
      }
      if (request.operation === "reset") {
        const reset = request.input as { orgId: string };
        return persist("scheduled_call.reset", () => scheduledCallStore.reset(reset.orgId).then(() => ({ ok: true })));
      }
      throw new Error(`Unknown scheduler operation: ${request.operation}`);
    },
  };

  plugins = await createDemoPluginRegistry({ orgId, appId, telemetry, handlers: pluginHandlers });
  const inferPrebrief: TextInference = async (input) => {
    const startedAt = Date.now();
    const route = await modelRouter.resolve("extraction", {
      orgId,
      appId,
      sessionId: input.sessionId,
      traceId: input.sessionId,
      kitId: "kit:debrief",
      pluginId: "ai:demo-compatible",
    });
    const request = new Request("http://demo.local/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: route.model,
        messages: [{
          role: "user",
          content: [
            "Write a concise sales prebrief from these structured facts.",
            JSON.stringify({ goal: input.goal, sections: input.sections, memory_count: input.memories.length }),
          ].join("\n"),
        }],
      }),
    });
    try {
      const response = await plugins.dispatch<{ request: Request }, Response>(
        "ai:demo-compatible",
        { request },
        {
          orgId,
          appId,
          sessionId: input.sessionId ?? "prebrief",
          traceId: input.sessionId ?? "prebrief",
          telemetry,
        },
      );
      const payload = await response.clone().json() as {
        choices?: Array<{ message?: { content?: unknown } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
      };
      const usage = payload.usage ?? {};
      await telemetry.append({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        orgId,
        appId,
        customerId: input.customer?.customerId ?? null,
        sessionId: input.sessionId ?? null,
        traceId: input.sessionId ?? null,
        channel: "proxy",
        pluginId: "ai:demo-compatible",
        kitId: "kit:debrief",
        type: "inference",
        operation: "prebrief",
        model: route.model,
        routingReason: route.reason,
        provider: "demo-compatible",
        requestTokens: usage.prompt_tokens ?? null,
        responseTokens: usage.completion_tokens ?? null,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: estimateInferenceCost(usage.prompt_tokens, usage.completion_tokens),
        outcome: response.ok ? "success" : "error",
        memoryIds: input.memories.map((memory) => memory.memoryId),
      });
      const content = payload.choices?.[0]?.message?.content;
      return typeof content === "string" ? content : "";
    } catch (error) {
      await telemetry.append({
        id: crypto.randomUUID(),
        timestamp: new Date().toISOString(),
        orgId,
        appId,
        customerId: input.customer?.customerId ?? null,
        sessionId: input.sessionId ?? null,
        traceId: input.sessionId ?? null,
        channel: "proxy",
        pluginId: "ai:demo-compatible",
        kitId: "kit:debrief",
        type: "inference",
        operation: "prebrief",
        model: route.model,
        routingReason: route.reason,
        provider: "demo-compatible",
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: 0,
        outcome: "error",
        memoryIds: input.memories.map((memory) => memory.memoryId),
      });
      throw error;
    }
  };
  const persistenceBoundary: DebriefPersistence = {
    loadSessions: (scopeOrgId, kitId) => debriefStore.loadSessions(scopeOrgId, kitId),
    saveSession: (session) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.session.save",
      run: () => debriefStore.saveSession(session),
    }, sessionPluginContext(session, telemetry)),
    upsertCustomer: (scopeOrgId, identity, scope) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.customer.upsert",
      run: () => debriefStore.upsertCustomer(scopeOrgId, identity),
    }, {
      orgId: scopeOrgId,
      appId,
      sessionId: scope?.sessionId ?? "customer-context",
      traceId: scope?.traceId ?? scope?.sessionId ?? "customer-context",
      telemetry,
    }),
    getCustomer: (scopeOrgId, customerId) => debriefStore.getCustomer(scopeOrgId, customerId),
    listCustomerEvents: (scopeOrgId, customerId, kitId) => debriefStore.listCustomerEvents(scopeOrgId, customerId, kitId),
    appendCustomerEvent: (event) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.customer_event.append",
      run: () => debriefStore.appendCustomerEvent(event),
    }, sessionPluginContext(event, telemetry)),
    getDraft: (scopeOrgId, sessionId) => debriefStore.getDraft(scopeOrgId, sessionId),
    saveDraft: (draft) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.draft.save",
      run: () => debriefStore.saveDraft(draft),
    }, sessionPluginContext(draft, telemetry)),
    saveMeetingPlan: (record) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.meeting_plan.save",
      run: () => debriefStore.saveMeetingPlan(record),
    }, sessionPluginContext(record, telemetry)),
    getMeetingPlan: (scopeOrgId, sessionId) => debriefStore.getMeetingPlan(scopeOrgId, sessionId),
    listMeetingPlans: (scopeOrgId, customerId, kitId) => debriefStore.listMeetingPlans(scopeOrgId, customerId, kitId),
    reset: (scopeOrgId, kitId) => plugins.dispatch("persistence:libsql", {
      operation: "debrief.reset",
      run: () => debriefStore.reset(scopeOrgId, kitId),
    }, {
      orgId: scopeOrgId,
      appId,
      sessionId: "demo-reset",
      traceId: "demo-reset",
      telemetry,
    }),
  };
  debrief = new DebriefService(memoryBoundary, instructionBoundary, telemetry, { orgId, appId }, inferPrebrief, {
    persistence: persistenceBoundary,
    initialSessions,
    phoneDirectory,
    operatorFallback,
  });
  voice = new VoiceSimulator({ debrief, telemetry, orgId, appId });
  const scheduler: ScheduledCallOperations = {
    schedule: (input) => plugins.dispatch("scheduler:scheduled-calls", { operation: "schedule", input }, schedulerPluginContext(input.orgId, input.sessionId, appId, telemetry)),
    // Without an orgId the claim spans every organization (the shared poller).
    claimDue: (input) => plugins.dispatch("scheduler:scheduled-calls", { operation: "claim_due", input }, { ...schedulerPluginContext(input.orgId ?? orgId, "scheduler", appId, telemetry), unrecorded: nothingClaimed }),
    complete: (input) => plugins.dispatch("scheduler:scheduled-calls", { operation: "complete", input }, schedulerPluginContext(input.orgId, input.scheduledCallId, appId, telemetry)),
    fail: (input) => plugins.dispatch("scheduler:scheduled-calls", { operation: "fail", input }, schedulerPluginContext(input.orgId, input.scheduledCallId, appId, telemetry)),
    get: (scopeOrgId, scheduledCallId) => scheduledCallStore.get(scopeOrgId, scheduledCallId),
    list: (scopeOrgId) => scheduledCallStore.list(scopeOrgId),
    countForOwnerSince: (scopeOrgId, ownerId, sinceIso) => scheduledCallStore.countForOwnerSince(scopeOrgId, ownerId, sinceIso),
    countOutsideOrgSince: (excludedOrgId, sinceIso) => scheduledCallStore.countOutsideOrgSince(excludedOrgId, sinceIso),
    reset: async (scopeOrgId) => {
      await plugins.dispatch("scheduler:scheduled-calls", { operation: "reset", input: { orgId: scopeOrgId } }, schedulerPluginContext(scopeOrgId, "demo-reset", appId, telemetry));
    },
  };

  return {
    client, orgId, appId, telemetry, modelRouter, apps, memory, instructions, debrief, voice, phone, scheduler, storage, plugins, mcpAuthMode, adminToken, tenants,
    async reset() {
      debrief.clearSessions();
      await plugins.dispatch("memory:default", {
        operation: "reset",
        context: { orgId, appId, sessionId: "demo-reset", traceId: "demo-reset", parentId: null, kitId: "kit:debrief" },
      }, { orgId, appId, sessionId: "demo-reset", traceId: "demo-reset", telemetry });
      await plugins.dispatch("persistence:libsql", {
        operation: "debrief.reset",
        run: () => debriefStore.reset(orgId, "kit:debrief"),
      }, { orgId, appId, sessionId: "demo-reset", traceId: "demo-reset", telemetry });
      await scheduler.reset(orgId);
      await telemetry.reset(orgId);
    },
    close: () => shared.close(),
  };
}

function normalizeOrgId(orgId: string): string {
  const normalized = orgId.trim();
  if (!normalized || normalized.length > MAX_ORG_ID_LENGTH) throw new Error("A valid organization id is required");
  return normalized;
}

function hasSession(workspace: DemoApp, sessionId: string): boolean {
  try {
    workspace.debrief.getSession(sessionId);
    return true;
  } catch {
    return false;
  }
}

/** An empty scheduler poll: nothing was due. */
const nothingClaimed = (output: unknown) => output === null;

function schedulerPluginContext(
  orgId: string,
  sessionId: string,
  appId: string | null,
  telemetry: TelemetryStore,
): PluginContextInput {
  return { orgId, appId, sessionId, traceId: sessionId, parentId: null, telemetry };
}

function estimateInferenceCost(promptTokens?: number, completionTokens?: number): number {
  return ((promptTokens ?? 0) * 0.15 + (completionTokens ?? 0) * 0.6) / 1_000_000;
}

function sessionPluginContext(
  value: { orgId: string; appId?: string | null; sessionId: string },
  telemetry: TelemetryStore,
): PluginContextInput {
  return {
    orgId: value.orgId,
    appId: value.appId ?? null,
    sessionId: value.sessionId,
    traceId: value.sessionId,
    telemetry,
  };
}

function contextToPluginInput(
  context: { orgId: string; appId: string | null; sessionId: string; traceId: string; parentId: string | null },
  telemetry: TelemetryStore,
): PluginContextInput {
  return { ...context, telemetry };
}
