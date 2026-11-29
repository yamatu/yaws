import { createAssistantMessageEventStream, createProvider } from "@earendil-works/pi-ai";
import type { OAuthCredential, Provider, Model, Api, TranscriptContext, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { randomUUID, createHash, randomBytes } from "node:crypto";

const ID = "antigravity";
const API = "https://daily-cloudcode-pa.googleapis.com/v1internal";
const AUTHORIZE = "https://accounts.google.com/o/oauth2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
function oauthClient() {
  const clientId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID?.trim();
  const clientSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) throw new Error("Antigravity OAuth requires ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET on the server");
  return { clientId, clientSecret };
}
const REDIRECT = "https://antigravity.google/oauth-callback";
const SCOPES = ["https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile", "https://www.googleapis.com/auth/cclog", "https://www.googleapis.com/auth/experimentsandconfigs", "https://www.googleapis.com/auth/aicode", "openid"].join(" ");
const catalog: Model<Api>[] = ["gemini-3.8-flash", "gemini-4-argon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-4-neon", "claude-sonnet-5-5", "claude-opus-5-5", "gpt-oss-120b-medium"].map((id) => ({
  id, name: `Antigravity ${id}`, api: "google-generative-ai", provider: ID,
  baseUrl: API, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536,
}));

type AntigravityCredential = OAuthCredential & { project?: string };
let availableModels = catalog;
export function antigravityModel(model: string): Model<Api> | undefined {
  return availableModels.find((entry) => entry.id === model) ?? (/^[A-Za-z0-9._/-]{1,200}$/.test(model) ? {
    id: model, name: model, api: "google-generative-ai", provider: ID, baseUrl: API,
    input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: true, contextWindow: 1_000_000, maxTokens: 65_536,
  } : undefined);
}
function abortError(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Request cancelled");
}
async function tokenRequest(params: Record<string, string>, signal?: AbortSignal) {
  const response = await fetch(TOKEN, { method: "POST", signal,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params) });
  const body = await response.json() as Record<string, unknown>;
  if (!response.ok) throw new Error(`Google OAuth failed (${response.status})`);
  return body;
}
function oauthCredential(data: Record<string, unknown>, current?: AntigravityCredential): AntigravityCredential {
  if (typeof data.access_token !== "string") throw new Error("Google OAuth returned no access token");
  return {
    type: "oauth", access: data.access_token,
    refresh: typeof data.refresh_token === "string" ? data.refresh_token : current?.refresh ?? "",
    expires: Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000,
    ...(current?.project ? { project: current.project } : {}),
  };
}
async function post(path: string, credential: AntigravityCredential, body: unknown, signal?: AbortSignal) {
  const response = await fetch(`${API}${path}`, { method: "POST", signal,
    headers: { authorization: `Bearer ${credential.access}`, "content-type": "application/json", "user-agent": "yaws-antigravity/1.0 (unofficial integration)" },
    body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Antigravity request failed (${response.status})`);
  return response;
}
async function accountProject(credential: AntigravityCredential, signal?: AbortSignal) {
  if (credential.project) return credential.project;
  const response = await post(":loadCodeAssist", credential, { metadata: { ideType: "ANTIGRAVITY" } }, signal);
  const data = await response.json() as { cloudaicompanionProject?: string };
  if (!data.cloudaicompanionProject) throw new Error("Antigravity account has no active project");
  credential.project = data.cloudaicompanionProject;
  return credential.project;
}
const oauth = {
  name: "Google Antigravity",
  isSubscription: true,
  async login(interaction: { signal: AbortSignal; notify(event: any): void; prompt(prompt: any): Promise<string> }) {
    const clientId = oauthClient().clientId;
    const state = randomBytes(24).toString("hex");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const url = new URL(AUTHORIZE);
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT,
      response_type: "code", scope: SCOPES, state, access_type: "offline", prompt: "consent",
      code_challenge: challenge, code_challenge_method: "S256" }).toString();
    interaction.notify({ type: "auth_url", url: url.toString(), instructions: "完成 Google 授权后粘贴回调地址或授权码。" });
    const callback = await interaction.prompt({ type: "manual_code", message: "粘贴 Google OAuth 回调地址或授权码" });
    abortError(interaction.signal);
    let code = callback.trim();
    if (code.startsWith("http")) {
      const parsed = new URL(code);
      if (parsed.origin !== new URL(REDIRECT).origin || parsed.pathname !== new URL(REDIRECT).pathname || parsed.searchParams.get("state") !== state)
        throw new Error("Google OAuth callback did not match this login");
      code = parsed.searchParams.get("code") ?? "";
    }
    if (!code || /[\x00-\x1f]/.test(code)) throw new Error("Google OAuth authorization code is invalid");
    const { clientSecret } = oauthClient();
    const data = await tokenRequest({ grant_type: "authorization_code", client_id: clientId,
      client_secret: clientSecret, code, redirect_uri: REDIRECT, code_verifier: verifier }, interaction.signal);
    const credential = oauthCredential(data);
    await accountProject(credential, interaction.signal);
    return credential;
  },
  async refresh(credential: AntigravityCredential, signal: AbortSignal) {
    const { clientId, clientSecret } = oauthClient();
    const data = await tokenRequest({ grant_type: "refresh_token", client_id: clientId,
      client_secret: clientSecret, refresh_token: credential.refresh }, signal);
    return oauthCredential(data, credential);
  },
  async toAuth(credential: AntigravityCredential) {
    return { apiKey: credential.access, headers: { "x-yaws-antigravity-project": credential.project ?? "" } };
  },
};

function streamAntigravity(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) {
  const stream = createAssistantMessageEventStream();
  void (async () => {
    const message: any = { role: "assistant", content: [], api: model.api, provider: ID, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "pending", timestamp: Date.now() };
    try {
      const credential = options?.apiKey;
      if (!credential) throw new Error("Google Antigravity login required");
      const auth = { type: "oauth", access: credential, refresh: "", expires: Date.now() + 60_000,
        project: options?.headers?.["x-yaws-antigravity-project"] } as AntigravityCredential;
      const project = await accountProject(auth, options?.signal);
      const contents: any[] = [];
      let systemInstruction: any;
      for (const entry of context.messages as any[]) {
        if (entry.role === "system") { systemInstruction = { parts: [{ text: typeof entry.content === "string" ? entry.content : entry.content.map((part: any) => part.text ?? "").join("") }] }; continue; }
        const role = entry.role === "assistant" ? "model" : "user";
        const parts: any[] = [];
        if (entry.role === "toolResult") {
          parts.push({ functionResponse: { id: entry.toolCallId, name: entry.toolName,
            response: { content: entry.content?.map((part: any) => part.text ?? "").join("\\n") ?? "" } } });
        } else if (typeof entry.content === "string") parts.push({ text: entry.content });
        else if (entry.role !== "toolResult") for (const part of entry.content ?? []) {
          if (part.type === "text" || part.type === "thinking") parts.push({ text: part.text ?? part.thinking, ...(part.type === "thinking" ? { thought: true } : {}) });
          if (part.type === "image") parts.push({ inlineData: { mimeType: part.mimeType, data: part.data } });
          if (part.type === "toolCall") parts.push({ functionCall: { id: part.id, name: part.name, args: part.arguments }, ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}) });
          if (part.type === "toolResult") parts.push({ functionResponse: { name: part.toolName, response: { content: part.content?.map((item: any) => item.text ?? "").join("") ?? "" } } });
        }
        contents.push({ role, parts });
      }
      const tools = (context.messages as any[]).flatMap((entry) => entry.toolsAdded ?? []).flatMap((tool: any) => tool.type === "function" ? [tool.function] : []);
      const body = { project, model: model.id, userAgent: "antigravity", requestType: "agent", requestId: `agent/${randomUUID()}`,
        request: { contents, ...(systemInstruction ? { systemInstruction } : {}), ...(tools.length ? { tools: [{ functionDeclarations: tools }] } : {}),
          generationConfig: { maxOutputTokens: options?.maxTokens ?? model.maxTokens,
            ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
            ...(options?.reasoning ? { thinkingConfig: { includeThoughts: true, thinkingLevel: options.reasoning.toUpperCase() } } : {}) } } };
      const response = await post(":streamGenerateContent?alt=sse", auth, body, options?.signal);
      stream.push({ type: "start", partial: message });
      const reader = response.body?.getReader();
      if (!reader) throw new Error("Antigravity returned an empty stream");
      const decoder = new TextDecoder();
      let buffer = "";
      let index = 0;
      while (true) {
        abortError(options?.signal);
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? "";
        for (const event of events) for (const line of event.split(/\r?\n/)) {
          if (!line.startsWith("data:")) continue;
          const payload = JSON.parse(line.slice(5).trim());
          const result = payload.response ?? payload;
          const candidate = result.candidates?.[0];
          for (const part of candidate?.content?.parts ?? []) {
            if (typeof part.text === "string") {
              const thinking = part.thought === true;
              const block: any = thinking ? { type: "thinking", thinking: "" } : { type: "text", text: "" };
              message.content.push(block);
              stream.push({ type: thinking ? "thinking_start" : "text_start", contentIndex: index, partial: message } as any);
              if (thinking) { block.thinking = part.text; stream.push({ type: "thinking_delta", contentIndex: index, delta: part.text, partial: message }); }
              else { block.text = part.text; stream.push({ type: "text_delta", contentIndex: index, delta: part.text, partial: message }); }
              stream.push({ type: thinking ? "thinking_end" : "text_end", contentIndex: index, content: part.text, partial: message } as any); index++;
            }
            if (part.functionCall) {
              const call = { type: "toolCall" as const, id: part.functionCall.id ?? randomUUID(), name: part.functionCall.name, arguments: part.functionCall.args ?? {}, ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}) };
              message.content.push(call);
              stream.push({ type: "toolcall_start", contentIndex: index, partial: message });
              stream.push({ type: "toolcall_end", contentIndex: index, toolCall: call, partial: message }); index++;
            }
          }
          const usage = result.usageMetadata;
          if (usage) { message.usage.input = usage.promptTokenCount ?? 0; message.usage.output = usage.candidatesTokenCount ?? 0; message.usage.totalTokens = usage.totalTokenCount ?? message.usage.input + message.usage.output; }
          if (candidate?.finishReason) message.stopReason = candidate.finishReason === "MAX_TOKENS" ? "length" : message.content.some((part: any) => part.type === "toolCall") ? "toolUse" : "stop";
        }
        if (done) break;
      }
      if (buffer.trim()) for (const line of buffer.split(/\r?\n/)) if (line.startsWith("data:")) { const payload = JSON.parse(line.slice(5).trim()); const result = payload.response ?? payload; const candidate = result.candidates?.[0]; if (candidate?.finishReason) message.stopReason = candidate.finishReason === "MAX_TOKENS" ? "length" : "stop"; }
      if (message.stopReason === "pending") throw new Error("Antigravity stream ended without a finish reason");
      stream.push({ type: "done", reason: message.stopReason, message }); stream.end();
    } catch (error) {
      message.stopReason = options?.signal?.aborted ? "aborted" : "error";
      message.errorMessage = error instanceof Error ? error.message : "Antigravity request failed";
      stream.push({ type: "error", reason: message.stopReason, error: message }); stream.end(message);
    }
  })();
  return stream;
}

export async function discoverAntigravityModels(access: string, signal?: AbortSignal) {
  const credential = { type: "oauth", access, refresh: "", expires: Date.now() + 60_000 } as AntigravityCredential;
  const project = await accountProject(credential, signal);
  const response = await post(":fetchAvailableModels", credential, { project }, signal);
  const payload = await response.json() as { models?: Record<string, Record<string, unknown>>; agentModelSorts?: Array<{ groups?: Array<{ modelIds?: string[] }> }> };
  const ids = [...new Set((payload.agentModelSorts ?? []).flatMap((sort) => sort.groups ?? []).flatMap((group) => group.modelIds ?? []))];
  const discovered = ids.filter((id) => payload.models?.[id]?.disabled !== true).map((id) => ({
    id, name: String(payload.models?.[id]?.displayName ?? id), api: "google-generative-ai", provider: ID,
    baseUrl: API, input: payload.models?.[id]?.supportsImages === true ? ["text", "image"] as ("text" | "image")[] : ["text"] as ("text" | "image")[],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, reasoning: payload.models?.[id]?.supportsThinking === true,
    contextWindow: Number(payload.models?.[id]?.maxTokens) || 1_000_000,
    maxTokens: Number(payload.models?.[id]?.maxOutputTokens) || 65_536,
  } satisfies Model<Api>));
  if (discovered.length) availableModels = discovered;
  return availableModels.map(({ id, name }) => ({ id, name }));
}

export function createAntigravityProvider(): Provider {
  const provider = createProvider({ id: ID, name: "Google Antigravity", baseUrl: API,
    auth: { oauth }, models: catalog, api: { stream: streamAntigravity, streamSimple: streamAntigravity } });
  return { ...provider, getModels: () => availableModels };
}
