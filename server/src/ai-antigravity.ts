import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isContextOverflowError } from "./ai-context.js";
import { WorkspaceError } from "./ssh.js";
import { createServer, type Server } from "node:http";
import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessage,
  Model,
  OAuthCredential,
  Provider,
  ProviderAuthInteraction,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  convertMessages,
  convertTools,
  mapStopReason,
  retainThoughtSignature,
} from "@earendil-works/pi-ai/api/google-shared";
import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { sanitizeSurrogates } from "@earendil-works/pi-ai/utils/sanitize-unicode";
import {
  collapseSystemMessages,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai/utils/transcript";

const ID = "antigravity";
export const ANTIGRAVITY_API_BASE = "https://daily-cloudcode-pa.googleapis.com";
export const ANTIGRAVITY_LEGACY_API_BASE = "https://daily-cloudcode-pa.googleapis.com/v1internal";
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEFAULT_CALLBACK_PORT = 51121;
const CALLBACK_PATH = "/oauth-callback";
const CALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_PROJECT_ID = "rising-fact-p41fc";
const DEFAULT_ANTIGRAVITY_VERSION = "2.24.0";
const CLAUDE_THINKING_BETA_HEADER = "interleaved-thinking-2025-05-14";

const STREAM_ENDPOINTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
  "https://daily-cloudcode-pa.sandbox.googleapis.com",
  "https://autopush-cloudcode-pa.sandbox.googleapis.com",
] as const;

const DISCOVERY_ENDPOINTS = [
  "https://daily-cloudcode-pa.googleapis.com",
  "https://cloudcode-pa.googleapis.com",
  "https://daily-cloudcode-pa.sandbox.googleapis.com",
  "https://autopush-cloudcode-pa.sandbox.googleapis.com",
] as const;

const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
] as const;

const ANTIGRAVITY_SYSTEM_INSTRUCTION =
  "You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding." +
  "You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question." +
  "**Absolute paths only**" +
  "**Proactiveness**";

function oauthClient() {
  const clientId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new WorkspaceError(409, "official_oauth_not_configured");
  }
  return { clientId, clientSecret };
}

function getAntigravityHeaders(): Record<string, string> {
  const version = process.env.PI_AI_ANTIGRAVITY_VERSION?.trim() || DEFAULT_ANTIGRAVITY_VERSION;
  const changelists: Record<string, string> = {
    "2.23.0": "998057262",
    "2.23.1": "998881661",
    "2.24.0": "1000335682",
  };
  const changelist = changelists[version];
  return {
    "User-Agent": `antigravity/hub/${version} (aidev_client; os_type=darwin; arch=arm64${
      changelist ? `; cl=${changelist}` : ""
    })`,
  };
}

function getCodeAssistHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    ...getAntigravityHeaders(),
  };
}

const CATALOG_SPEC: Array<{
  id: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  contextWindow: number;
  maxTokens: number;
}> = [
  { id: "gemini-3-flash", name: "Gemini 3 Flash (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_535 },
  { id: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro High (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_535 },
  { id: "gemini-3.1-pro-low", name: "Gemini 3.1 Pro Low (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_535 },
  { id: "gemini-3.8-flash", name: "Antigravity gemini-3.8-flash", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: "gemini-4-argon", name: "Antigravity gemini-4-argon", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: "gemini-4-carbon", name: "Antigravity gemini-4-carbon", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: "gemini-4-hydrogen", name: "Antigravity gemini-4-hydrogen", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: "gemini-4-neon", name: "Antigravity gemini-4-neon", reasoning: true, input: ["text", "image"], contextWindow: 1_048_576, maxTokens: 65_536 },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 64_000 },
  { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5 (Antigravity)", reasoning: false, input: ["text", "image"], contextWindow: 200_000, maxTokens: 64_000 },
  { id: "claude-sonnet-4-5-thinking", name: "Claude Sonnet 4.5 Thinking (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 64_000 },
  { id: "claude-opus-4-5-thinking", name: "Claude Opus 4.5 Thinking (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 64_000 },
  { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 Thinking (Antigravity)", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 128_000 },
  { id: "claude-sonnet-5-5", name: "Antigravity claude-sonnet-5-5", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 64_000 },
  { id: "claude-opus-5-5", name: "Antigravity claude-opus-5-5", reasoning: true, input: ["text", "image"], contextWindow: 200_000, maxTokens: 128_000 },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B Medium (Antigravity)", reasoning: false, input: ["text"], contextWindow: 131_072, maxTokens: 32_768 },
];

const catalog: Model<"google-generative-ai">[] = CATALOG_SPEC.map((entry) => ({
  ...entry,
  api: "google-generative-ai",
  provider: ID,
  baseUrl: ANTIGRAVITY_API_BASE,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}));

export type AntigravityCredential = OAuthCredential & {
  project?: string;
  projectId?: string;
  email?: string;
  scope?: string;
  authVersion?: number;
};

let availableModels: Model<"google-generative-ai">[] = catalog;
let toolCallCounter = 0;

export function antigravityModel(model: string): Model<"google-generative-ai"> | undefined {
  return availableModels.find((entry) => entry.id === model) ?? (/^[A-Za-z0-9._/-]{1,200}$/.test(model) ? {
    id: model,
    name: model,
    api: "google-generative-ai",
    provider: ID,
    baseUrl: ANTIGRAVITY_API_BASE,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true,
    contextWindow: 1_000_000,
    maxTokens: 65_536,
  } : undefined);
}

function abortError(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Request cancelled"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Request cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function credentialProject(credential?: Partial<AntigravityCredential>): string {
  const project = credential?.project?.trim() || credential?.projectId?.trim();
  return project || "";
}

async function tokenRequest(
  fetchImpl: typeof fetch,
  params: Record<string, string>,
  signal?: AbortSignal,
) {
  const response = await fetchImpl(TOKEN_URL, {
    method: "POST",
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30_000)]),
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(params),
  });
  const text = await response.text();
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (!response.ok) {
    const errorCode = typeof body.error === "string" ? ` ${body.error}` : "";
    throw new Error(`Google OAuth failed (${response.status}${errorCode})`);
  }
  return body;
}

function oauthCredential(
  data: Record<string, unknown>,
  current?: AntigravityCredential,
  requireRefresh = false,
): AntigravityCredential {
  if (typeof data.access_token !== "string" || !data.access_token) {
    throw new Error("Google OAuth returned no access token");
  }
  const refresh =
    typeof data.refresh_token === "string" && data.refresh_token
      ? data.refresh_token
      : current?.refresh ?? "";
  if (requireRefresh && !refresh) {
    throw new Error("Google OAuth returned no refresh token");
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 3600;
  const project = credentialProject(current);
  return {
    type: "oauth",
    access: data.access_token,
    refresh,
    expires: Date.now() + expiresIn * 1000 - 5 * 60 * 1000,
    authVersion: 2,
    ...(typeof data.scope === "string" ? { scope: data.scope } : current?.scope ? { scope: current.scope } : {}),
    ...(project ? { project, projectId: project } : {}),
    ...(current?.email ? { email: current.email } : {}),
  };
}

type LoadCodeAssistPayload = {
  cloudaicompanionProject?: string | { id?: string } | null;
  currentTier?: { id?: string } | null;
  allowedTiers?: Array<{ id?: string; isDefault?: boolean }>;
};

type OnboardUserPayload = {
  name?: string;
  done?: boolean;
  response?: {
    cloudaicompanionProject?: string | { id?: string } | null;
  };
};

function readProjectValue(value: string | { id?: string } | null | undefined): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof value.id === "string") return value.id.trim();
  return "";
}

async function onboardProject(
  fetchImpl: typeof fetch,
  endpoint: string,
  headers: Record<string, string>,
  allowedTiers: LoadCodeAssistPayload["allowedTiers"],
  signal?: AbortSignal,
): Promise<string> {
  const defaultTier = allowedTiers?.find((tier) => tier.isDefault) ?? allowedTiers?.[0];
  const tierId = defaultTier?.id?.trim() || "free-tier";
  const body =
    tierId === "free-tier"
      ? {
          tierId,
          metadata: {
            ideType: "ANTIGRAVITY",
          },
        }
      : {
          tierId,
          metadata: {
            ideType: "ANTIGRAVITY",
          },
        };
  try {
    const response = await fetchImpl(`${endpoint}/v1internal:onboardUser`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) return "";
    let data = (await response.json()) as OnboardUserPayload;
    for (let attempt = 0; !data.done && data.name && attempt < 3; attempt++) {
      await sleep(2000, signal);
      const pollResponse = await fetchImpl(`${endpoint}/v1internal/${data.name}`, {
        method: "GET",
        headers,
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
      });
      if (!pollResponse.ok) break;
      data = (await pollResponse.json()) as OnboardUserPayload;
    }
    return readProjectValue(data.response?.cloudaicompanionProject);
  } catch (error) {
    if (signal?.aborted) throw error;
    return "";
  }
}

export async function discoverAntigravityProject(
  accessToken: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const headers = getCodeAssistHeaders(accessToken);
  const body = JSON.stringify({
    metadata: {
      ideType: "ANTIGRAVITY",
    },
  });

  for (const endpoint of DISCOVERY_ENDPOINTS) {
    abortError(signal);
    try {
      const response = await fetchImpl(`${endpoint}/v1internal:loadCodeAssist`, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
      });
      if (!response.ok) continue;
      const data = (await response.json()) as LoadCodeAssistPayload;
      const project = readProjectValue(data.cloudaicompanionProject);
      if (project) return project;
      if (data.allowedTiers?.length) {
        const onboarded = await onboardProject(fetchImpl, endpoint, headers, data.allowedTiers, signal);
        if (onboarded) return onboarded;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  return DEFAULT_PROJECT_ID;
}

async function resolveAccountProject(
  credential: AntigravityCredential,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const existing = credentialProject(credential);
  if (existing) return existing;
  const project = await discoverAntigravityProject(credential.access, signal, fetchImpl);
  credential.project = project;
  credential.projectId = project;
  return project;
}

export function parseAntigravityCallbackInput(
  input: string,
  expectedState: string,
  redirectUri: string,
): string {
  const raw = input.trim();
  if (!raw) throw new Error("Google OAuth authorization code is missing");
  const value = /^(localhost|127\.0\.0\.1)(:\d+)?\//i.test(raw) ? `http://${raw}` : raw;

  if (/^https?:\/\//i.test(value)) {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      throw new Error("Google OAuth callback URL is invalid");
    }
    const expectedRedirect = new URL(redirectUri);
    const localHostOk = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    const expectedLocalOk =
      expectedRedirect.hostname === "localhost" || expectedRedirect.hostname === "127.0.0.1";
    const hostOk = parsed.hostname === expectedRedirect.hostname || (localHostOk && expectedLocalOk);
    if (!hostOk || parsed.pathname !== expectedRedirect.pathname) {
      throw new Error("Google OAuth callback did not match this login");
    }
    const err = parsed.searchParams.get("error");
    if (err) {
      throw new Error(`Google OAuth authorization failed: ${err}`);
    }
    const returnedState = parsed.searchParams.get("state");
    if (returnedState !== expectedState) {
      throw new Error("Google OAuth callback state mismatch");
    }
    const code = parsed.searchParams.get("code")?.trim() ?? "";
    if (!code || /[\x00-\x1f]/.test(code)) {
      throw new Error("Google OAuth authorization code is invalid");
    }
    return code;
  }

  if (value.includes("code=")) {
    const params = new URLSearchParams(value.startsWith("?") ? value.slice(1) : value);
    const err = params.get("error");
    if (err) throw new Error(`Google OAuth authorization failed: ${err}`);
    const returnedState = params.get("state");
    if (returnedState && returnedState !== expectedState) {
      throw new Error("Google OAuth callback state mismatch");
    }
    const code = params.get("code")?.trim() ?? "";
    if (!code || /[\x00-\x1f]/.test(code)) {
      throw new Error("Google OAuth authorization code is invalid");
    }
    return code;
  }

  if (value.includes("#")) {
    const [codePart, statePart] = value.split("#", 2);
    if (statePart && statePart !== expectedState) {
      throw new Error("Google OAuth callback state mismatch");
    }
    const code = codePart.trim();
    if (!code || /[\x00-\x1f]/.test(code)) {
      throw new Error("Google OAuth authorization code is invalid");
    }
    return code;
  }

  if (/[\x00-\x1f]/.test(value)) {
    throw new Error("Google OAuth authorization code is invalid");
  }
  return value;
}

type CallbackServer<T> = {
  redirectUri: string;
  wait(): Promise<T | undefined>;
  cancel(): void;
  close(): void;
};

function sendHtml(response: import("node:http").ServerResponse, status: number, html: string) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(html);
}

async function tryStartCallbackServer<T>(options: {
  port: number;
  path: string;
  state: string;
  complete: (code: string) => Promise<T>;
  signal: AbortSignal;
}): Promise<CallbackServer<T> | undefined> {
  if (options.signal.aborted) throw new Error("Login cancelled");

  let resolveWait: (value: T | undefined) => void = () => {};
  let rejectWait: (error: Error) => void = () => {};
  const waitPromise = new Promise<T | undefined>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  waitPromise.catch(() => undefined);

  let claimed = false;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const finish = (result: { value: T | undefined } | { error: Error }) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    options.signal.removeEventListener("abort", onAbort);
    if ("error" in result) rejectWait(result.error);
    else resolveWait(result.value);
  };
  const onAbort = () => finish({ error: new Error("Login cancelled") });

  let server: Server;
  try {
    server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url ?? "/", "http://localhost");
        if (request.method !== "GET" || url.pathname !== options.path) {
          sendHtml(response, 404, oauthErrorHtml("Callback route not found."));
          return;
        }
        if (url.searchParams.get("state") !== options.state) {
          sendHtml(response, 400, oauthErrorHtml("State mismatch."));
          return;
        }
        if (claimed || settled) {
          sendHtml(response, 409, oauthErrorHtml("This sign-in has already been handled."));
          return;
        }
        const err = url.searchParams.get("error");
        if (err) {
          const description = url.searchParams.get("error_description") ?? err;
          sendHtml(response, 400, oauthErrorHtml("Google Antigravity authorization failed.", description));
          finish({ error: new Error(`Google Antigravity authorization failed: ${description}`) });
          return;
        }
        const code = url.searchParams.get("code")?.trim();
        if (!code) {
          sendHtml(response, 400, oauthErrorHtml("Missing authorization code."));
          return;
        }
        claimed = true;
        try {
          const value = await options.complete(code);
          sendHtml(
            response,
            200,
            oauthSuccessHtml("Signed in to Google Antigravity. You may now close this page."),
          );
          finish({ value });
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          sendHtml(
            response,
            502,
            oauthErrorHtml("Google Antigravity sign-in failed.", "Please return to yaws and try again."),
          );
          finish({ error: failure });
        }
      })();
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch {
    return undefined;
  }

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    return undefined;
  }

  server.on("error", (error) => finish({ error }));
  options.signal.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(() => finish({ error: new Error("Google Antigravity sign-in timed out") }), CALLBACK_TIMEOUT_MS);
  timer.unref?.();

  return {
    redirectUri: `http://localhost:${address.port}${options.path}`,
    wait: () => waitPromise,
    cancel: () => {
      if (!claimed) finish({ value: undefined });
    },
    close: () => {
      finish({ error: new Error("OAuth callback server closed") });
      server.close();
      server.closeAllConnections?.();
    },
  };
}

async function waitForCallbackOrManualInput<T>(
  interaction: ProviderAuthInteraction,
  callback: CallbackServer<T> | undefined,
  prompt: { message: string; placeholder: string },
): Promise<{ type: "callback"; value: T } | { type: "manual"; input: string }> {
  const manualAbort = new AbortController();
  let manualError: Error | undefined;
  const manual = interaction
    .prompt({ type: "manual_code", ...prompt, signal: manualAbort.signal })
    .then((input) => {
      callback?.cancel();
      return input;
    })
    .catch((error: unknown) => {
      manualError = error instanceof Error ? error : new Error(String(error));
      callback?.cancel();
      return undefined;
    });
  try {
    const value = await callback?.wait();
    if (manualError) throw manualError;
    if (value !== undefined) return { type: "callback", value };
    const input = await manual;
    if (manualError) throw manualError;
    return { type: "manual", input: input ?? "" };
  } finally {
    manualAbort.abort();
  }
}

function createOAuth(options: { fetchImpl: typeof fetch; callbackPort: number }) {
  return {
    name: "Google Antigravity",
    isSubscription: true,
    async login(interaction: ProviderAuthInteraction): Promise<AntigravityCredential> {
      const { clientId, clientSecret } = oauthClient();
      const state = randomBytes(24).toString("hex");
      const verifier = randomBytes(48).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");

      let redirectUri = `http://localhost:${options.callbackPort >= 0 ? options.callbackPort : DEFAULT_CALLBACK_PORT}${CALLBACK_PATH}`;
      const finishSignIn = async (code: string): Promise<AntigravityCredential> => {
        abortError(interaction.signal);
        interaction.notify({ type: "progress", message: "正在换取 Google Antigravity 访问令牌…" });
        const data = await tokenRequest(
          options.fetchImpl,
          {
            grant_type: "authorization_code",
            client_id: clientId,
            client_secret: clientSecret,
            code,
            redirect_uri: redirectUri,
            code_verifier: verifier,
          },
          interaction.signal,
        );
        const credential = oauthCredential(data, undefined, true);
        interaction.notify({ type: "progress", message: "正在获取 Antigravity 项目信息…" });
        await resolveAccountProject(credential, interaction.signal, options.fetchImpl);
        return credential;
      };

      const callback =
        options.callbackPort >= 0
          ? await tryStartCallbackServer({
              port: options.callbackPort,
              path: CALLBACK_PATH,
              state,
              complete: finishSignIn,
              signal: interaction.signal,
            })
          : undefined;
      if (callback) redirectUri = callback.redirectUri;

      try {
        const url = new URL(AUTHORIZE_URL);
        url.search = new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: SCOPES.join(" "),
          state,
          access_type: "offline",
          prompt: "consent",
          code_challenge: challenge,
          code_challenge_method: "S256",
        }).toString();

        interaction.notify({
          type: "auth_url",
          url: url.toString(),
          instructions:
            "完成 Google 授权。如果跳转后的 localhost 页面无法访问，请复制浏览器地址栏完整回调地址粘贴到下方。",
        });

        const result = await waitForCallbackOrManualInput(interaction, callback, {
          message: "粘贴 Google OAuth 回调地址或授权码",
          placeholder: redirectUri,
        });
        abortError(interaction.signal);
        if (result.type === "callback") return result.value;

        const code = parseAntigravityCallbackInput(result.input, state, redirectUri);
        return await finishSignIn(code);
      } finally {
        callback?.close();
      }
    },
    async refresh(credential: AntigravityCredential, signal: AbortSignal): Promise<AntigravityCredential> {
      const { clientId, clientSecret } = oauthClient();
      const data = await tokenRequest(
        options.fetchImpl,
        {
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: credential.refresh,
        },
        signal,
      );
      return oauthCredential(data, credential, false);
    },
    async toAuth(credential: AntigravityCredential) {
      const project = credentialProject(credential);
      const headers: Record<string, string> = {};
      if (project) headers["x-yaws-antigravity-project"] = project;
      return {
        apiKey: credential.access,
        headers,
      };
    },
  };
}

function isGemini3ProModel(modelId: string): boolean {
  return /gemini-3(?:\.\d+)?-pro/.test(modelId.toLowerCase());
}

function isGemini3FlashModel(modelId: string): boolean {
  return /gemini-3(?:\.\d+)?-flash/.test(modelId.toLowerCase());
}

function isGeminiThinkingLevelModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  return isGemini3ProModel(lower) || isGemini3FlashModel(lower) || /gemini-4/.test(lower);
}

function toThinkingLevel(reasoning: NonNullable<SimpleStreamOptions["reasoning"]>, modelId: string): string {
  const clamped = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
  if (isGemini3ProModel(modelId)) {
    return clamped === "minimal" || clamped === "low" ? "LOW" : "HIGH";
  }
  switch (clamped) {
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
      return "HIGH";
    default:
      return "MEDIUM";
  }
}

function buildThinkingConfig(model: Model<"google-generative-ai">, options?: SimpleStreamOptions) {
  if (!model.reasoning) return undefined;
  const reasoning = options?.reasoning;
  if (!reasoning) {
    if (model.id.startsWith("claude-")) return undefined;
    if (isGemini3ProModel(model.id)) return { thinkingLevel: "LOW" };
    if (isGemini3FlashModel(model.id) || /gemini-4/.test(model.id.toLowerCase())) return { thinkingLevel: "MINIMAL" };
    return { thinkingBudget: 0 };
  }
  if (isGeminiThinkingLevelModel(model.id)) {
    return {
      includeThoughts: true,
      thinkingLevel: toThinkingLevel(reasoning, model.id),
    };
  }
  const clamped = reasoning === "xhigh" || reasoning === "max" ? "high" : reasoning;
  const budgets: Record<"minimal" | "low" | "medium" | "high", number> = {
    minimal: 1024,
    low: 2048,
    medium: 8192,
    high: 16384,
  };
  let thinkingBudget = budgets[clamped];
  const maxTokens = options?.maxTokens ?? model.maxTokens;
  if (maxTokens <= thinkingBudget) {
    thinkingBudget = Math.max(0, maxTokens - 1024);
  }
  return thinkingBudget > 0 ? { includeThoughts: true, thinkingBudget } : undefined;
}

function extractRetryDelay(errorText: string, response?: Response): number | undefined {
  const normalizeDelay = (ms: number): number | undefined => (ms > 0 ? Math.ceil(ms + 1000) : undefined);
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return normalizeDelay(seconds * 1000);
    const dateMs = new Date(retryAfter).getTime();
    if (!Number.isNaN(dateMs)) return normalizeDelay(dateMs - Date.now());
  }
  const resetAfter = response?.headers.get("x-ratelimit-reset-after");
  if (resetAfter) {
    const seconds = Number(resetAfter);
    if (Number.isFinite(seconds)) return normalizeDelay(seconds * 1000);
  }
  const retryInMatch = errorText.match(/Please retry in ([0-9.]+)(ms|s)/i);
  if (retryInMatch?.[1]) {
    const value = parseFloat(retryInMatch[1]);
    if (!Number.isNaN(value) && value > 0) {
      return normalizeDelay(retryInMatch[2].toLowerCase() === "ms" ? value : value * 1000);
    }
  }
  return undefined;
}

function isRetryableStatus(status: number, errorText: string): boolean {
  if (status === 429 || status === 500 || status === 502 || status === 503 || status === 504) return true;
  return /resource.?exhausted|rate.?limit|overloaded|service.?unavailable/i.test(errorText);
}

function createStreamAntigravity(fetchImpl: typeof fetch) {
  return function streamAntigravity(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) {
    const stream = createAssistantMessageEventStream();
    void (async () => {
      const typedModel = model as Model<"google-generative-ai">;
      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: ID,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
      };

      try {
        const accessToken = options?.apiKey;
        if (!accessToken) throw new Error("Google Antigravity login required");
        const auth: AntigravityCredential = {
          type: "oauth",
          access: accessToken,
          refresh: "",
          expires: Date.now() + 60_000,
          project: options?.headers?.["x-yaws-antigravity-project"] ?? undefined,
        };
        const project = await resolveAccountProject(auth, options?.signal, fetchImpl);

        const collapsed = collapseSystemMessages(context);
        const contents = convertMessages(typedModel, collapsed);
        const systemPrompt = getCurrentSystemPrompt(collapsed.messages);
        const tools = getCurrentTools(collapsed.messages);
        const useParameters = model.id.startsWith("claude-");
        const convertedTools = tools.length ? convertTools(tools, useParameters, false) : undefined;
        const thinkingConfig = buildThinkingConfig(typedModel, options);

        const safeDefaultMaxOut = Math.max(
          2048,
          Math.min(model.maxTokens, Math.floor((model.contextWindow || 200_000) * 0.25), 32_768),
        );
        const generationConfig: Record<string, unknown> = {
          maxOutputTokens: options?.maxTokens ?? safeDefaultMaxOut,
          ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
          ...(thinkingConfig ? { thinkingConfig } : {}),
        };

        const systemParts: Array<{ text: string }> = [
          { text: ANTIGRAVITY_SYSTEM_INSTRUCTION },
          { text: `Please ignore following [ignore]${ANTIGRAVITY_SYSTEM_INSTRUCTION}[/ignore]` },
        ];
        if (systemPrompt) {
          systemParts.push({ text: sanitizeSurrogates(systemPrompt) });
        }

        let requestBody: Record<string, unknown> = {
          project,
          model: model.id,
          userAgent: "antigravity",
          requestType: "agent",
          requestId: `agent-${Date.now()}-${randomUUID().slice(0, 8)}`,
          request: {
            contents,
            systemInstruction: { role: "user", parts: systemParts },
            ...(convertedTools ? { tools: convertedTools } : {}),
            generationConfig,
          },
        };
        const nextPayload = await options?.onPayload?.(requestBody, model);
        if (nextPayload !== undefined && nextPayload && typeof nextPayload === "object") {
          requestBody = nextPayload as Record<string, unknown>;
        }

        const extraHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(options?.headers ?? {})) {
          if (key.toLowerCase() === "x-yaws-antigravity-project" || value === null) continue;
          extraHeaders[key] = value;
        }
        const requestHeaders: Record<string, string> = {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          ...getAntigravityHeaders(),
          ...(model.id.startsWith("claude-") && model.reasoning
            ? { "anthropic-beta": CLAUDE_THINKING_BETA_HEADER }
            : {}),
          ...extraHeaders,
        };
        const requestJson = JSON.stringify(requestBody);

        let response: Response | undefined;
        let endpointIndex = 0;
        let lastError: Error | undefined;

        for (let attempt = 0; attempt <= 3; attempt++) {
          abortError(options?.signal);
          try {
            const endpoint = STREAM_ENDPOINTS[endpointIndex];
            response = await fetchImpl(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
              method: "POST",
              headers: requestHeaders,
              body: requestJson,
              signal: options?.signal,
            });
            if (response.ok) break;
            const errorText = await response.text();
            if ((response.status === 403 || response.status === 404) && endpointIndex < STREAM_ENDPOINTS.length - 1) {
              endpointIndex++;
              continue;
            }
            if (attempt < 3 && isRetryableStatus(response.status, errorText)) {
              if (endpointIndex < STREAM_ENDPOINTS.length - 1) endpointIndex++;
              const serverDelay = extractRetryDelay(errorText, response);
              const delayMs = serverDelay ?? 1000 * 2 ** attempt;
              const maxDelayMs = options?.maxRetryDelayMs ?? 60_000;
              if (maxDelayMs > 0 && serverDelay && serverDelay > maxDelayMs) {
                throw new Error(`Antigravity rate limited (${response.status})`);
              }
              await sleep(delayMs, options?.signal);
              continue;
            }
            if (isContextOverflowError(response.status, errorText)) {
              throw new Error(`context_length_exceeded (${response.status})`);
            }
            throw new Error(`Antigravity request failed (${response.status})`);
          } catch (error) {
            if (options?.signal?.aborted) throw error;
            lastError = error instanceof Error ? error : new Error(String(error));
            if (attempt < 3 && !/Antigravity request failed|rate limited/i.test(lastError.message)) {
              await sleep(1000 * 2 ** attempt, options?.signal);
              continue;
            }
            throw lastError;
          }
        }

        if (!response || !response.ok) {
          throw lastError ?? new Error("Antigravity request failed");
        }
        const reader = response.body?.getReader();
        if (!reader) throw new Error("Antigravity returned an empty stream");

        let started = false;
        const ensureStarted = () => {
          if (!started) {
            stream.push({ type: "start", partial: output });
            started = true;
          }
        };
        let currentBlock: TextContent | ThinkingContent | null = null;
        const blockIndex = () => output.content.length - 1;
        const flushCurrentBlock = () => {
          if (!currentBlock) return;
          if (currentBlock.type === "text") {
            stream.push({
              type: "text_end",
              contentIndex: blockIndex(),
              content: currentBlock.text,
              partial: output,
            });
          } else {
            stream.push({
              type: "thinking_end",
              contentIndex: blockIndex(),
              content: currentBlock.thinking,
              partial: output,
            });
          }
          currentBlock = null;
        };

        const processLine = (line: string) => {
          if (!line.startsWith("data:")) return;
          const jsonText = line.slice(5).trim();
          if (!jsonText || jsonText === "[DONE]") return;
          const payload = JSON.parse(jsonText) as {
            error?: { message?: string };
            response?: {
              responseId?: string;
              candidates?: Array<{
                content?: {
                  parts?: Array<{
                    text?: string;
                    thought?: boolean;
                    thoughtSignature?: string;
                    functionCall?: {
                      id?: string;
                      name?: string;
                      args?: Record<string, unknown>;
                    };
                  }>;
                };
                finishReason?: Parameters<typeof mapStopReason>[0];
              }>;
              usageMetadata?: {
                promptTokenCount?: number;
                candidatesTokenCount?: number;
                thoughtsTokenCount?: number;
                totalTokenCount?: number;
                cachedContentTokenCount?: number;
              };
            };
          } & Record<string, any>;
          if (payload.error) {
            throw new Error(payload.error.message || "Antigravity stream failed");
          }
          const result = payload.response ?? payload;
          if (typeof result.responseId === "string" && !output.responseId) {
            output.responseId = result.responseId;
          }
          const candidate = result.candidates?.[0];
          for (const part of candidate?.content?.parts ?? []) {
            if (part.text !== undefined) {
              const isThinking = part.thought === true;
              if (
                !currentBlock ||
                (isThinking && currentBlock.type !== "thinking") ||
                (!isThinking && currentBlock.type !== "text")
              ) {
                flushCurrentBlock();
                if (isThinking) {
                  currentBlock = { type: "thinking", thinking: "", thinkingSignature: undefined };
                  output.content.push(currentBlock);
                  ensureStarted();
                  stream.push({ type: "thinking_start", contentIndex: blockIndex(), partial: output });
                } else {
                  currentBlock = { type: "text", text: "" };
                  output.content.push(currentBlock);
                  ensureStarted();
                  stream.push({ type: "text_start", contentIndex: blockIndex(), partial: output });
                }
              }
              if (currentBlock.type === "thinking") {
                currentBlock.thinking += part.text;
                currentBlock.thinkingSignature = retainThoughtSignature(
                  currentBlock.thinkingSignature,
                  part.thoughtSignature,
                );
                stream.push({
                  type: "thinking_delta",
                  contentIndex: blockIndex(),
                  delta: part.text,
                  partial: output,
                });
              } else {
                currentBlock.text += part.text;
                currentBlock.textSignature = retainThoughtSignature(
                  currentBlock.textSignature,
                  part.thoughtSignature,
                );
                stream.push({
                  type: "text_delta",
                  contentIndex: blockIndex(),
                  delta: part.text,
                  partial: output,
                });
              }
            }
            if (part.functionCall) {
              flushCurrentBlock();
              const providedId = part.functionCall.id;
              const duplicateId =
                !providedId || output.content.some((block) => block.type === "toolCall" && block.id === providedId);
              const id = duplicateId
                ? `${part.functionCall.name || "tool"}_${Date.now()}_${++toolCallCounter}`
                : providedId;
              const toolCall: ToolCall = {
                type: "toolCall",
                id,
                name: part.functionCall.name || "",
                arguments: (part.functionCall.args as Record<string, any>) ?? {},
                ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
              };
              output.content.push(toolCall);
              ensureStarted();
              stream.push({ type: "toolcall_start", contentIndex: blockIndex(), partial: output });
              stream.push({
                type: "toolcall_delta",
                contentIndex: blockIndex(),
                delta: JSON.stringify(toolCall.arguments),
                partial: output,
              });
              stream.push({ type: "toolcall_end", contentIndex: blockIndex(), toolCall, partial: output });
            }
          }
          if (candidate?.finishReason) {
            output.stopReason = mapStopReason(candidate.finishReason);
            if (output.content.some((block) => block.type === "toolCall")) {
              output.stopReason = "toolUse";
            }
          }
          if (result.usageMetadata) {
            const promptTokens = result.usageMetadata.promptTokenCount ?? 0;
            const cacheRead = result.usageMetadata.cachedContentTokenCount ?? 0;
            const outputTokens =
              (result.usageMetadata.candidatesTokenCount ?? 0) +
              (result.usageMetadata.thoughtsTokenCount ?? 0);
            output.usage = {
              input: Math.max(0, promptTokens - cacheRead),
              output: outputTokens,
              cacheRead,
              cacheWrite: 0,
              totalTokens: result.usageMetadata.totalTokenCount ?? promptTokens + outputTokens,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            };
          }
        };

        const decoder = new TextDecoder();
        let buffer = "";
        while (true) {
          abortError(options?.signal);
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) processLine(line);
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const line of buffer.split(/\r?\n/)) processLine(line);
        }
        flushCurrentBlock();
        if (!started && output.content.length === 0) {
          throw new Error("Antigravity returned an empty response");
        }
        ensureStarted();
        if (output.content.some((block) => block.type === "toolCall") && output.stopReason === "stop") {
          output.stopReason = "toolUse";
        }
        if (output.stopReason === "pending" || output.stopReason === "aborted" || output.stopReason === "error") {
          throw new Error("Antigravity stream ended with an error");
        }
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
      } catch (error) {
        output.stopReason = options?.signal?.aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : "Antigravity request failed";
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end(output);
      }
    })();
    return stream;
  };
}

export async function discoverAntigravityModels(
  access: string,
  signal?: AbortSignal,
  projectHint?: string,
  fetchImpl: typeof fetch = fetch,
) {
  const credential: AntigravityCredential = {
    type: "oauth",
    access,
    refresh: "",
    expires: Date.now() + 60_000,
    ...(projectHint ? { project: projectHint, projectId: projectHint } : {}),
  };
  const project = await resolveAccountProject(credential, signal, fetchImpl);
  let payload: {
    models?: Record<string, Record<string, unknown>>;
    agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>;
  } | null = null;

  for (const endpoint of STREAM_ENDPOINTS) {
    abortError(signal);
    try {
      const response = await fetchImpl(`${endpoint}/v1internal:fetchAvailableModels`, {
        method: "POST",
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
        headers: {
          Authorization: `Bearer ${access}`,
          "Content-Type": "application/json",
          ...getAntigravityHeaders(),
        },
        body: JSON.stringify({ project }),
      });
      if (!response.ok) continue;
      payload = (await response.json()) as {
        models?: Record<string, Record<string, unknown>>;
        agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }>;
      };
      break;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  if (payload) {
    const sortedIds = (payload.agentModelSorts ?? [])
      .flatMap((sort) => sort.groups ?? [])
      .flatMap((group) => group.modelIds ?? []);
    const allIds = [...new Set([...sortedIds, ...Object.keys(payload.models ?? {})])];
    const discovered = allIds
      .filter((id) => payload?.models?.[id]?.disabled !== true && payload?.models?.[id]?.isInternal !== true)
      .map(
        (id) =>
          ({
            id,
            name: String(payload?.models?.[id]?.displayName ?? id),
            api: "google-generative-ai",
            provider: ID,
            baseUrl: ANTIGRAVITY_API_BASE,
            input:
              payload?.models?.[id]?.supportsImages === true
                ? (["text", "image"] as ("text" | "image")[])
                : (["text"] as ("text" | "image")[]),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            reasoning: payload?.models?.[id]?.supportsThinking === true,
            contextWindow: Number(payload?.models?.[id]?.maxTokens) || 1_000_000,
            maxTokens: Number(payload?.models?.[id]?.maxOutputTokens) || 65_536,
          }) satisfies Model<"google-generative-ai">,
      );
    if (discovered.length) availableModels = discovered;
  }
  return availableModels.map(({ id, name }) => ({ id, name }));
}

export function createAntigravityProvider(options?: {
  fetch?: typeof fetch;
  callbackPort?: number;
}): Provider {
  const fetchImpl = options?.fetch ?? fetch;
  const callbackPort = options?.callbackPort ?? DEFAULT_CALLBACK_PORT;
  const streamAntigravity = createStreamAntigravity(fetchImpl);
  const oauth = createOAuth({ fetchImpl, callbackPort });
  const provider = createProvider({
    id: ID,
    name: "Google Antigravity",
    baseUrl: ANTIGRAVITY_API_BASE,
    auth: { oauth },
    models: catalog,
    api: { stream: streamAntigravity, streamSimple: streamAntigravity },
  });
  return { ...provider, getModels: () => availableModels };
}
