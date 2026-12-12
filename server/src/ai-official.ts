import { randomUUID } from "node:crypto";
import {
  createModels,
  ModelsError,
  type AuthEvent,
  type AuthPrompt,
  type Credential,
  type CredentialStore,
  type Model,
  type Provider,
  type Api,
  type Context,
  type AssistantMessage,
  type UserMessage,
  type JsonObject,
  type Tool,
} from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import {
  githubCopilotProvider,
} from "@earendil-works/pi-ai/providers/github-copilot";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  ANTIGRAVITY_API_BASE,
  ANTIGRAVITY_LEGACY_API_BASE,
  antigravityModel,
  createAntigravityProvider,
  discoverAntigravityModels,
} from "./ai-antigravity.js";
import { encryptText, decryptText } from "./crypto.js";
import type { Db } from "./db.js";
import { WorkspaceError } from "./ssh.js";
import { isContextOverflowError } from "./ai-context.js";
import { CodexCatalog } from "./ai-codex.js";
import { readProfiles, type AIConfig } from "./ai-profiles.js";
import type { ModelDelta, ModelTurn } from "./ai.js";

/** These are the built-in pi providers we have tested with the yaws tool loop. */
export const OFFICIAL_PROVIDERS = [
  "openai-codex", "anthropic", "github-copilot", "openrouter", "antigravity",
] as const;
export type OfficialProvider = (typeof OFFICIAL_PROVIDERS)[number];
export function officialProvider(id: string): id is OfficialProvider {
  return OFFICIAL_PROVIDERS.some((value) => value === id);
}

// pi-ai 1.x retired these IDs. Keep the original budget-based limits for
// existing Sonnet 4.5 profiles and compatible Messages endpoints.
function compatibleAnthropicProvider(): Provider {
  const provider = anthropicProvider();
  const models = [...provider.getModels()];
  for (const id of ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929"]) {
    if (!models.some((model) => model.id === id)) models.push({
      id, name: "Claude Sonnet 4.5", api: "anthropic-messages", provider: provider.id,
      baseUrl: provider.baseUrl!, input: ["text", "image"], reasoning: true,
      contextWindow: 1_000_000, maxTokens: 64_000, compat: { supportsStrictTools: true },
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    });
  }
  return { ...provider, getModels: () => models };
}

/** Official endpoints/models are never supplied by the browser. */
const providers = new Map<string, Provider>(
  [openaiCodexProvider(), compatibleAnthropicProvider(), githubCopilotProvider(),
    openrouterProvider(), createAntigravityProvider()].map((provider) => [provider.id, provider]),
);
export function officialCatalog() {
  return OFFICIAL_PROVIDERS.map((id) => {
    const provider = providers.get(id)!;
    return {
      id,
      name: provider.name,
      baseUrl: provider.baseUrl!,
      models: provider.getModels().map((model) => ({
        id: model.id, name: model.name,
      })),
    };
  });
}
export function officialModel(id: string, model: string): Model<Api> | undefined {
  return providers.get(id)?.getModels().find((entry) => entry.id === model);
}

/**
 * Fast mode (`service_tier`) is an OpenAI request field. The other official
 * providers reject unknown body keys, so only Codex is ever offered a tier —
 * an empty value means "let the provider decide".
 */
export function officialServiceTier(config: AIConfig): string {
  return config.officialProvider === "openai-codex" ? config.speed : "";
}

/**
 * The app's encrypted settings table is the credential store, not pi's
 * ~/.pi/agent/auth.json (which would mix yaws and a local CLI installation).
 * pi-ai performs refresh under `modify`; serialize modifications per provider
 * so concurrent conversations cannot rotate the same refresh token twice.
 */
export class OfficialCredentials implements CredentialStore {
  private locks = new Map<string, Promise<void>>();
  constructor(private db: Db, private secret: string) {}
  private key(id: string) { return `ai_official_auth_${id}`; }
  async read(id: string): Promise<Credential | undefined> {
    if (!officialProvider(id)) return undefined;
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?")
      .get(this.key(id)) as { value: string } | undefined;
    if (!row) return undefined;
    try { return JSON.parse(decryptText(row.value, this.secret)) as Credential; }
    catch { throw new WorkspaceError(500, "official_auth_corrupt"); }
  }
  async list() {
    const ids = [];
    for (const id of OFFICIAL_PROVIDERS) {
      const credential = await this.read(id);
      if (credential) ids.push({ providerId: id, type: credential.type });
    }
    return ids;
  }
  private async serialized<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => { release = resolve; });
    this.locks.set(id, next);
    await previous;
    try { return await work(); }
    finally {
      if (this.locks.get(id) === next) this.locks.delete(id);
      release();
    }
  }
  async modify(
    id: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) {
    if (!officialProvider(id))
      throw new WorkspaceError(400, "official_model_invalid");
    return this.serialized(id, async () => {
      const credential = await fn(await this.read(id));
      if (credential) {
        // Never persist an implausibly large or malformed credential.
        const text = JSON.stringify(credential);
        if (text.length > 32_000 || !["api_key", "oauth"].includes(credential.type))
          throw new WorkspaceError(400, "official_auth_failed");
        this.db.prepare(`INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value,
            updated_at=excluded.updated_at`)
          .run(this.key(id), encryptText(text, this.secret), Date.now());
      }
      return credential;
    });
  }
  async delete(id: string) {
    if (!officialProvider(id))
      throw new WorkspaceError(400, "official_model_invalid");
    await this.serialized(id, async () => {
      this.db.prepare("DELETE FROM settings WHERE key = ?").run(this.key(id));
    });
  }
}

type PendingPrompt = {
  resolve: (value: string) => void;
  reject: (reason: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
};
type Login = {
  provider: OfficialProvider;
  userId: number;
  controller: AbortController;
  status: "running" | "done" | "failed" | "cancelled";
  event: AuthEvent | { type: "prompt"; message: string; secret?: boolean;
    options?: readonly { id: string; label: string }[] } | null;
  authEvent: Extract<AuthEvent, { type: "auth_url" | "device_code" }> | null;
  pending: PendingPrompt | null;
  createdAt: number;
};

export class OfficialModels {
  readonly credentials: OfficialCredentials;
  readonly models;
  private readonly codex: CodexCatalog;
  private logins = new Map<string, Login>();
  constructor(db: Db, secret: string, overrides: readonly Provider[] = []) {
    this.credentials = new OfficialCredentials(db, secret);
    this.models = createModels({ credentials: this.credentials });
    for (const id of OFFICIAL_PROVIDERS) this.models.setProvider(providers.get(id)!);
    for (const provider of overrides) {
      if (!officialProvider(provider.id))
        throw new WorkspaceError(400, "official_model_invalid");
      this.models.setProvider(provider);
    }
    this.codex = new CodexCatalog(this.models.getProvider("openai-codex")!, () =>
      readProfiles(db, secret).filter((profile) => profile.officialProvider === "openai-codex")
        .map((profile) => profile.model));
    this.models.setProvider(this.codex.provider);
  }
  checkConfig(config: AIConfig, previous?: AIConfig) {
    const id = config.officialProvider;
    if (!id) return;
    // A catalog upgrade may retire another provider's model. Allow an
    // unchanged saved selection to coexist with a new profile, but always
    // require a known model on load, on stream and for any new selection.
    const unchanged = previous?.officialProvider === id && previous.model === config.model;
    const known = id === "antigravity" ? antigravityModel(config.model)
      : this.models.getModel(id, config.model);
    if (!officialProvider(id) || (!known && !unchanged))
      throw new WorkspaceError(400, "official_model_invalid");
    const baseOk = id === "antigravity"
      ? (config.baseUrl === ANTIGRAVITY_API_BASE || config.baseUrl === ANTIGRAVITY_LEGACY_API_BASE)
      : config.baseUrl === providers.get(id)!.baseUrl;
    if (
      !baseOk ||
      config.apiKey || config.allowPrivate || config.protocol !== "chat" ||
      (!!config.reasoning && !["minimal", "low", "medium", "high", "xhigh", "max"]
        .includes(config.reasoning))
    ) throw new WorkspaceError(400, "official_model_invalid");
  }
  async catalog(refreshCodex = false) {
    const catalog = officialCatalog();
    return Promise.all(catalog.map(async (item) => {
      const credential = await this.credentials.read(item.id);
      if (item.id === "openai-codex" && credential?.type === "oauth") {
        const account = credential.accountId;
        const result = typeof account === "string" && account
          ? await this.codex.list(account, refreshCodex, async (signal) =>
              (await this.models.getAuth(item.id, { signal }))?.auth.apiKey)
          : undefined;
        return {
          ...item, connected: true, source: result?.source ?? "bundled",
          models: result?.models.map(({ id, name }) => ({ id, name })) ?? item.models,
        };
      }
      let discoveredModels = item.models;
      if (item.id === "antigravity" && credential?.type === "oauth") {
        try {
          const resolved = await this.models.getAuth(item.id);
          const access = resolved?.auth.apiKey ?? credential.access;
          const projectHint = resolved?.auth.headers?.["x-yaws-antigravity-project"] ?? undefined;
          discoveredModels = await discoverAntigravityModels(access, undefined, projectHint);
        } catch { /* Keep the last known catalog if the upstream is temporarily unavailable. */ }
      }
      const provider = this.models.getProvider(item.id) ?? providers.get(item.id)!;
      const available = provider.filterModels?.(
        provider.getModels(), credential,
      );
      return {
        ...item,
        connected: !!credential,
        // Copilot's account can have fewer models enabled than the catalog.
        models: available?.map((model) => ({ id: model.id, name: model.name }))
          ?? discoveredModels,
      };
    }));
  }
  start(id: string, userId: number) {
    if (!officialProvider(id))
      throw new WorkspaceError(400, "official_model_invalid");
    for (const login of this.logins.values())
      if (login.provider === id && login.status === "running")
        throw new WorkspaceError(409, "official_login_busy");
    // Only finished attempts are pruned. Never abort another login to make room.
    for (const [key, login] of this.logins)
      if (login.status !== "running" && Date.now() - login.createdAt > 300_000)
        this.logins.delete(key);
    const loginId = randomUUID();
    const login: Login = {
      provider: id, userId, controller: new AbortController(),
      status: "running", event: null, authEvent: null,
      pending: null, createdAt: Date.now(),
    };
    this.logins.set(loginId, login);
    const timer = setTimeout(() => login.controller.abort(), 10 * 60_000);
    timer.unref?.();
    void this.models.login(id, "oauth", {
      signal: login.controller.signal,
      notify: (event) => {
        if (login.status !== "running") return;
        // Fail closed rather than displaying or silently discarding an OAuth
        // link pointed at a host other than that provider's real login site.
        if ((event.type === "auth_url" && !safeAuthUrl(event.url, id)) ||
          (event.type === "device_code" &&
            !safeAuthUrl(event.verificationUri, id))) {
          login.status = "failed";
          login.controller.abort();
          return;
        }
        if (event.type === "auth_url" || event.type === "device_code")
          login.authEvent = event;
        else if (!login.pending) login.event = event;
      },
      prompt: async (prompt) => {
        if (id === "antigravity" && prompt.type === "manual_code") return this.prompt(login, { ...prompt, type: "text" });
        // Device authorization works across computers; unlike a loopback
        // callback, it does not require the browser to run on the panel host.
        if (id === "openai-codex" && prompt.type === "select") {
          const device = prompt.options.find((option) => /device/i.test(option.id));
          if (device) return device.id;
        }
        // An arbitrary Enterprise host is not an official endpoint whitelist
        // entry. Don't let a browser-supplied domain receive OAuth traffic.
        if (id === "github-copilot" && prompt.type === "text" &&
          prompt.message.includes("GitHub Enterprise")) return "";
        return this.prompt(login, prompt);
      },
    }).then(() => {
      if (id === "openai-codex") this.codex.clear();
      if (login.status === "running") { login.status = "done"; login.event = null; }
    }).catch((error: unknown) => {
      if (login.status === "running") {
        login.status = login.controller.signal.aborted ? "cancelled" : "failed";
        // Provider errors may contain tokens. Show only a short diagnostic so
        // an operator can distinguish OAuth rejection from network failure.
        const message = error instanceof Error ? error.message : "官方授权失败";
        login.event = { type: "info", message: message.slice(0, 240) };
      }
    }).finally(() => {
      clearTimeout(timer);
      login.pending?.reject(new Error("login ended"));
      login.pending = null;
    });
    return { loginId };
  }
  private prompt(login: Login, prompt: AuthPrompt): Promise<string> {
    if (login.controller.signal.aborted)
      return Promise.reject(new Error("cancelled"));
    return new Promise<string>((resolve, reject) => {
      const abort = () => {
        login.pending = null;
        reject(new Error("cancelled"));
      };
      login.pending = { resolve, reject, signal: prompt.signal, abort };
      login.event = {
        type: "prompt", message: prompt.message,
        secret: prompt.type === "secret",
        ...(prompt.type === "select" ? {
          options: prompt.options.map(({ id, label }) => ({ id, label })),
        } : {}),
      };
      prompt.signal?.addEventListener("abort", abort, { once: true });
      login.controller.signal.addEventListener("abort", abort, { once: true });
    });
  }
  private owned(loginId: string, userId: number) {
    const login = this.logins.get(loginId);
    if (!login || login.userId !== userId)
      throw new WorkspaceError(404, "not_found");
    return login;
  }
  status(loginId: string, userId: number) {
    const { status, event, authEvent, provider } = this.owned(loginId, userId);
    return { status, event, authEvent: status === "running" ? authEvent : null,
      provider };
  }
  answer(loginId: string, userId: number, value: string) {
    const login = this.owned(loginId, userId);
    const pending = login.pending;
    if (login.status !== "running" || !pending || !value || value.length > 4096)
      throw new WorkspaceError(409, "official_login_step");
    if (login.event?.type === "prompt" && login.event.options?.length &&
      !login.event.options.some((option) => option.id === value))
      throw new WorkspaceError(400, "official_login_step");
    pending.signal?.removeEventListener("abort", pending.abort!);
    login.controller.signal.removeEventListener("abort", pending.abort!);
    login.pending = null;
    login.event = { type: "progress", message: "正在完成授权…" };
    pending.resolve(value);
  }
  cancel(loginId: string, userId: number) {
    const login = this.owned(loginId, userId);
    if (login.status === "running") {
      login.status = "cancelled";
      login.controller.abort();
    }
  }
  async logout(id: string) {
    if (!officialProvider(id))
      throw new WorkspaceError(400, "official_model_invalid");
    for (const login of this.logins.values())
      if (login.provider === id && login.status === "running")
        throw new WorkspaceError(409, "official_login_busy");
    await this.models.logout(id);
    if (id === "openai-codex") this.codex.clear();
  }
  async stream(
    config: AIConfig, body: Record<string, unknown>, signal: AbortSignal,
    onDelta: (delta: ModelDelta) => void,
  ): Promise<ModelTurn> {
    this.checkConfig(config);
    const model = config.officialProvider === "antigravity"
      ? antigravityModel(config.model)
      : this.models.getModel(config.officialProvider, config.model);
    if (!model) throw new WorkspaceError(400, "official_model_invalid");
    const storedCredential = await this.credentials.read(config.officialProvider);
    if (!storedCredential)
      throw new WorkspaceError(409, "official_not_logged_in");
    if (
      config.officialProvider === "antigravity" &&
      storedCredential.type === "oauth" &&
      (storedCredential as { authVersion?: number }).authVersion !== 2
    ) {
      throw new WorkspaceError(401, "official_auth_expired");
    }
    if (!(await this.models.getAvailable(config.officialProvider))
      .some((entry) => entry.id === model.id)) {
      if (config.officialProvider === "antigravity") {
        let resolved;
        try {
          resolved = await this.models.getAuth("antigravity", { signal });
        } catch (error) {
          if (error instanceof ModelsError && error.code === "oauth")
            throw new WorkspaceError(401, "official_auth_expired");
          throw error;
        }
        if (resolved?.auth.apiKey) {
          try {
            await discoverAntigravityModels(
              resolved.auth.apiKey,
              signal,
              resolved.auth.headers?.["x-yaws-antigravity-project"] ?? undefined,
            );
          } catch { /* Keep the existing catalog if upstream discovery is unavailable. */ }
        }
      }
      if (!(await this.models.getAvailable(config.officialProvider))
        .some((entry) => entry.id === model.id))
        throw new WorkspaceError(409, "official_model_unavailable");
    }
    const context = toContext(body, model);
    let message: AssistantMessage | null = null;
    try {
      // `streamSimple` has no service-tier knob, but the OpenAI responses
      // adapters read `service_tier` from the request body, so Fast mode rides
      // along through `onPayload`.
      const tier = officialServiceTier(config);
      const events = this.models.streamSimple(model, context, {
        signal,
        ...(tier ? {
          onPayload: (payload: unknown) =>
            payload && typeof payload === "object"
              ? { ...(payload as Record<string, unknown>), service_tier: tier }
              : undefined,
        } : {}),
        ...(config.reasoning ? {
          reasoning: config.reasoning as "minimal" | "low" | "medium" |
            "high" | "xhigh" | "max",
        } : {}),
      });
      for await (const event of events) {
        if (event.type === "text_delta")
          onDelta({ type: "text", text: event.delta });
        if (event.type === "thinking_delta")
          onDelta({ type: "thinking", text: event.delta });
        if (event.type === "toolcall_start") {
          const call = event.partial.content[event.contentIndex];
          if (call?.type === "toolCall") onDelta({
            type: "toolcall", index: event.contentIndex, name: call.name,
          });
        }
        if (event.type === "done") message = event.message;
        if (event.type === "error") {
          const detail = event.error?.errorMessage ?? "";
          if (isContextOverflowError(400, detail))
            throw new WorkspaceError(413, "ai_context_overflow");
          if (config.officialProvider === "antigravity" || config.officialProvider === "openai-codex") {
            if (/\b401\b/.test(detail))
              throw new WorkspaceError(401, "official_auth_expired");
            if (/\b403\b/.test(detail))
              throw new WorkspaceError(403, "official_model_permission");
            if (/\b429\b/.test(detail))
              throw new WorkspaceError(429, "official_model_rate_limited");
            if (/\b404\b/.test(detail))
              throw new WorkspaceError(409, "official_model_unavailable");
          }
          if (/\b429\b|rate.?limit/i.test(detail))
            throw new WorkspaceError(429, "official_model_rate_limited");
          throw new WorkspaceError(502, "official_model_failed");
        }
      }
    } catch (error) {
      if (signal.aborted) throw new WorkspaceError(499, "cancelled");
      if (error instanceof WorkspaceError) throw error;
      if (error instanceof ModelsError && error.code === "oauth")
        throw new WorkspaceError(401, "official_auth_expired");
      // Provider errors may include request headers or tokens. Never echo them.
      throw new WorkspaceError(502, "official_model_failed");
    }
    if (!message) throw new WorkspaceError(502, "official_model_failed");
    const usage = message.usage;
    if (usage) onDelta({
      type: "usage", usage: {
        promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
        completionTokens: usage.output,
        totalTokens: usage.totalTokens,
        cachedTokens: usage.cacheRead > 0 ? usage.cacheRead : null,
      },
    });
    return {
      content: message.content.filter((item) => item.type === "text")
        .map((item) => item.text).join(""),
      reasoning: message.content.filter((item) => item.type === "thinking")
        .map((item) => item.thinking).join(""),
      toolCalls: message.content.filter((item) => item.type === "toolCall")
        .map((item) => ({
          id: item.id, name: item.name, arguments: JSON.stringify(item.arguments),
        })),
      usage: usage ? {
        promptTokens: usage.input + usage.cacheRead + usage.cacheWrite,
        completionTokens: usage.output,
        totalTokens: usage.totalTokens,
        cachedTokens: usage.cacheRead > 0 ? usage.cacheRead : null,
      } : null,
      output: [], native: message,
      truncated: message.stopReason === "length",
    };
  }
}

const AUTH_HOSTS: Record<OfficialProvider, string> = {
  "openai-codex": "auth.openai.com",
  anthropic: "claude.ai",
  "github-copilot": "github.com",
  openrouter: "openrouter.ai",
  antigravity: "accounts.google.com",
};
function safeAuthUrl(value: string, id: OfficialProvider) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === AUTH_HOSTS[id] &&
      !url.username && !url.password && !url.port;
  } catch { return false; }
}

/** Chat Completions text/image_url parts as pi content; pi drops images for
 * models without vision. */
function userContent(content: unknown): UserMessage["content"] {
  if (!Array.isArray(content)) return String(content ?? "");
  const parts: Exclude<UserMessage["content"], string> = [];
  for (const part of content as Array<Record<string, any>>) {
    if (part?.type === "text") parts.push({ type: "text", text: String(part.text ?? "") });
    const url = part?.type === "image_url" ? String(part.image_url?.url ?? "") : "";
    const match = /^data:([^;]+);base64,(.+)$/.exec(url);
    if (match) parts.push({ type: "image", mimeType: match[1], data: match[2] });
  }
  return parts;
}

/** Translate yaws's Chat Completions history to pi's native, provider-neutral
 * messages. This preserves tool calls/results across every round; replayed
 * finished turns are text only, as they were before official login support. */
export function toContext(
  body: Record<string, unknown>, model: Model<Api>,
): Context {
  const raw = body.messages as Array<Record<string, any>> | undefined;
  if (!Array.isArray(raw)) throw new WorkspaceError(400, "official_model_invalid");
  const context: Context = { messages: [], tools: [] };
  for (const item of raw) {
    if (item.role === "system") {
      context.systemPrompt = String(item.content ?? "");
      continue;
    }
    if (item.role === "user") {
      context.messages.push({
        role: "user", content: userContent(item.content),
        timestamp: Date.now(),
      });
    } else if (item.role === "assistant") {
      const native = item.native as AssistantMessage | undefined;
      if (native?.role === "assistant" && native.provider === model.provider &&
        native.model === model.id && Array.isArray(native.content)) {
        context.messages.push(native);
        continue;
      }
      const content: AssistantMessage["content"] = [];
      if (item.content) content.push({ type: "text", text: String(item.content) });
      for (const call of item.tool_calls ?? []) {
        let args: JsonObject = {};
        try { args = JSON.parse(call.function.arguments); } catch { /* old call */ }
        content.push({ type: "toolCall", id: call.id,
          name: call.function.name, arguments: args });
      }
      context.messages.push({ role: "assistant", content,
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0,
            cacheWrite: 0, total: 0 } },
        stopReason: item.tool_calls?.length ? "toolUse" : "stop",
        timestamp: Date.now(),
      });
    } else if (item.role === "tool") {
      const previous = [...context.messages].reverse()
        .find((value) => value.role === "assistant" &&
          value.content.some((part) => part.type === "toolCall" &&
            part.id === item.tool_call_id));
      const call = previous?.role === "assistant" ? previous.content
        .find((part) => part.type === "toolCall" &&
          part.id === item.tool_call_id) : null;
      context.messages.push({ role: "toolResult",
        toolCallId: item.tool_call_id,
        toolName: call?.type === "toolCall" ? call.name : "tool",
        content: [{ type: "text", text: String(item.content ?? "") }],
        isError: false, timestamp: Date.now() });
    }
  }
  const rawTools = body.tools as Array<{ function: Tool }> | undefined;
  context.tools = (rawTools ?? []).map((entry) => entry.function);
  return context;
}
