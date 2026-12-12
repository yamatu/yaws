import test from "node:test";
import assert from "node:assert/strict";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { harness } from "./fixture.mjs";
import { hashPassword, signToken } from "../dist/auth.js";
import {
  OfficialModels, OfficialCredentials, officialCatalog, officialServiceTier,
  toContext,
} from "../dist/ai-official.js";
import {
  ANTIGRAVITY_API_BASE,
  createAntigravityProvider,
  discoverAntigravityModels,
  discoverAntigravityProject,
  parseAntigravityCallbackInput,
} from "../dist/ai-antigravity.js";

const original = builtinProviders().find((item) => item.id === "openai-codex");
const catalog = officialCatalog().find((item) => item.id === "openai-codex");
const modelId = catalog.models[0].id;
function fakeProvider(seen = [], callTool = false) {
  return {
    ...original,
    auth: {
      oauth: {
        name: "Fake local authorization",
        async login(interaction) {
          interaction.notify({ type: "auth_url", url: "https://auth.openai.com/authorize" });
          const value = await interaction.prompt({
            type: "manual_code", message: "Paste authorization code",
          });
          if (value !== "code-ok") throw new Error(`do not leak ${value}`);
          return { type: "oauth", access: "local-secret-access",
            refresh: "local-secret-refresh", expires: Date.now() + 3600_000 };
        },
        async refresh(credential) { return credential; },
        async toAuth(credential) { return { apiKey: credential.access }; },
      },
    },
    streamSimple(model, context) {
      seen.push(context);
      const stream = createAssistantMessageEventStream();
      const needsTool = callTool && !context.messages.some(
        (entry) => entry.role === "toolResult",
      );
      const message = {
        role: "assistant", api: model.api, provider: model.provider,
        model: model.id, timestamp: Date.now(),
        stopReason: needsTool ? "toolUse" : "stop",
        content: needsTool ? [
          { type: "thinking", thinking: "private reasoning",
            thinkingSignature: "signed-replay" },
          { type: "toolCall", id: "native_tool_1",
            name: "run_command", arguments: { command: "df -h /" } },
        ] : [{ type: "text", text: "来自官方模型的测试回答" }],
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0,
          totalTokens: 15, cost: { input: 0, output: 0,
            cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        if (needsTool) stream.push({ type: "toolcall_start", contentIndex: 1,
          partial: message });
        else stream.push({ type: "text_delta", delta: "来自官方模型的测试回答",
          contentIndex: 0, partial: message });
        stream.push({ type: "done", reason: message.stopReason, message });
        stream.end();
      });
      return stream;
    },
  };
}

const auth = (token) => ({
  authorization: `Bearer ${token}`, "content-type": "application/json",
});
const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("pi official login and native model work through authenticated routes", async () => {
  const seen = [];
  let service;
  const f = await harness(0, (db, secret) => {
    service = new OfficialModels(db, secret, [fakeProvider(seen, true)]);
    return service;
  });
  try {
    const options = await fetch(`${f.url}/api/ai/official/providers`,
      { headers: auth(f.token) });
    const providers = (await options.json()).providers;
    assert.ok(providers.some((item) => item.id === "openai-codex"));
    assert.equal(providers.find((item) => item.id === "openai-codex").connected, false);
    const antigravity = providers.find((item) => item.id === "antigravity");
    assert.equal(antigravity.name, "Google Antigravity");
    assert.equal(antigravity.connected, false);
    assert.ok(antigravity.models.some((model) => model.id === "gemini-4-hydrogen"));
    assert.equal((await fetch(`${f.url}/api/ai/official/providers`,
      { headers: auth(f.viewerToken) })).status, 403);

    const start = await fetch(`${f.url}/api/ai/official/login`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ provider: "openai-codex" }),
    });
    assert.equal(start.status, 200);
    const { loginId } = await start.json();
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}`,
      { headers: auth(f.viewerToken) })).status, 403);
    f.db.prepare(`INSERT INTO users(id,username,password_hash,role,created_at)
      VALUES (4,'other-admin',?,'admin',0)`)
      .run(await hashPassword("other-admin-test-only"));
    const other = signToken({ id: 4, username: "other-admin",
      role: "admin", version: 0 }, f.secret);
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}`,
      { headers: auth(other) })).status, 404);
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}/answer`, {
      method: "POST", headers: auth(other),
      body: JSON.stringify({ value: "code-ok" }),
    })).status, 404);
    assert.equal((await fetch(`${f.url}/api/ai/official/login`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ provider: "openai-codex" }),
    })).status, 409);
    let status;
    for (let i = 0; i < 30; i++) {
      status = await (await fetch(`${f.url}/api/ai/official/login/${loginId}`,
        { headers: auth(f.token) })).json();
      if (status.event?.type === "prompt") break;
      await wait();
    }
    assert.equal(status.event?.type, "prompt");
    assert.equal(status.authEvent.url, "https://auth.openai.com/authorize");
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}/answer`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ value: "code-ok" }),
    })).status, 200);
    for (let i = 0; i < 30; i++) {
      status = await (await fetch(`${f.url}/api/ai/official/login/${loginId}`,
        { headers: auth(f.token) })).json();
      if (status.status === "done") break;
      await wait();
    }
    assert.equal(status.status, "done");
    assert.equal(status.authEvent, null);
    const body = await (await fetch(`${f.url}/api/ai/official/providers`,
      { headers: auth(f.token) })).text();
    assert.ok(body.includes('"connected":true'));
    assert.ok(!body.includes("local-secret"));
    const stored = f.db.prepare("SELECT value FROM settings WHERE key='ai_official_auth_openai-codex'").get();
    assert.ok(stored);
    assert.ok(!stored.value.includes("local-secret"));

    const profile = {
      id: "native", name: "官方 Codex", officialProvider: "openai-codex",
      baseUrl: catalog.baseUrl, model: modelId, protocol: "chat",
      reasoning: "", apiKey: "", allowPrivate: false,
    };
    const saved = await fetch(`${f.url}/api/ai/profiles`, {
      method: "PUT", headers: auth(f.token),
      body: JSON.stringify({ activeId: "native", profiles: [profile] }),
    });
    assert.equal(saved.status, 200, await saved.text());
    const publicList = await (await fetch(`${f.url}/api/ai/profiles`,
      { headers: auth(f.token) })).text();
    assert.ok(!publicList.includes("local-secret"));
    const chat = await fetch(`${f.url}/api/ai/machines/1/chat`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ root: "/srv/app", message: "你好", profileId: "native" }),
    });
    const reply = await chat.text();
    assert.equal(chat.status, 200, reply);
    assert.match(reply, /来自官方模型的测试回答/);
    assert.equal(seen.length, 2);
    assert.equal(seen[0].messages.at(-1).content, "你好");
    // pi >=0.86 normalizes Context into a transcript: the prompt and tools
    // arrive as a leading system message instead of `systemPrompt`/`tools`.
    assert.equal(seen[0].messages[0].role, "system");
    assert.ok(seen[0].messages[0].content.length > 0);
    assert.ok(seen[0].messages[0].toolsAdded.length > 0);
    assert.equal(seen[1].messages.at(-1).role, "toolResult");
    assert.equal(seen[1].messages.at(-1).toolName, "run_command");
    assert.equal(seen[1].messages.at(-2).content[0].thinkingSignature,
      "signed-replay");
    assert.match(reply, /df -h/);

    const logout = await fetch(`${f.url}/api/ai/official/providers/openai-codex`, {
      method: "DELETE", headers: auth(f.token),
    });
    assert.equal(logout.status, 200, await logout.text());
    assert.equal(await service.credentials.read("openai-codex"), undefined);
    const afterLogout = await fetch(`${f.url}/api/ai/machines/1/chat`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ root: "/srv/app", message: "再试一次",
        profileId: "native" }),
    });
    assert.match(await afterLogout.text(), /official_not_logged_in/);
    assert.equal(seen.length, 2, "no native request without login");
  } finally { await f.close(); }
});

test("official endpoints/models cannot be substituted or leaked", async () => {
  const f = await harness();
  try {
    const profile = {
      id: "bad", name: "伪装", officialProvider: "openai-codex",
      baseUrl: "https://attacker.example/v1", model: modelId,
      protocol: "chat", reasoning: "", apiKey: "", allowPrivate: false,
    };
    for (const changes of [{}, { baseUrl: catalog.baseUrl,
      apiKey: "please-send-this-to-the-provider" },
    { baseUrl: catalog.baseUrl, apiKey: "", model: "hallucinated" },
    { baseUrl: catalog.baseUrl, model: modelId, allowPrivate: true }]) {
      const response = await fetch(`${f.url}/api/ai/profiles`, {
        method: "PUT", headers: auth(f.token),
        body: JSON.stringify({ activeId: "bad", profiles: [{ ...profile, ...changes }] }),
      });
      assert.equal(response.status, 400, JSON.stringify(changes));
    }
    assert.equal((await fetch(`${f.url}/api/ai/official/login`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ provider: "arbitrary" }),
    })).status, 400);
  } finally { await f.close(); }
});

test("cancelled authorization cannot save credentials", async () => {
  let service;
  const f = await harness(0, (db, secret) => {
    service = new OfficialModels(db, secret, [fakeProvider()]);
    return service;
  });
  try {
    const start = await fetch(`${f.url}/api/ai/official/login`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ provider: "openai-codex" }),
    });
    const { loginId } = await start.json();
    const cancelled = await fetch(`${f.url}/api/ai/official/login/${loginId}`, {
      method: "DELETE", headers: auth(f.token),
    });
    assert.equal(cancelled.status, 200);
    await wait(50);
    assert.equal((await service.credentials.read("openai-codex")), undefined);
    const status = await (await fetch(`${f.url}/api/ai/official/login/${loginId}`,
      { headers: auth(f.token) })).json();
    assert.equal(status.status, "cancelled");
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}/answer`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ value: "code-ok" }),
    })).status, 409);
  } finally { await f.close(); }
});

test("a provider cannot make the UI display a lookalike login host", async () => {
  const f = await harness();
  try {
    const base = fakeProvider();
    const provider = { ...base, auth: { oauth: { ...base.auth.oauth,
      async login(interaction) {
        interaction.notify({ type: "auth_url",
          url: "https://auth.openai.com.attacker.test/login" });
        return { type: "oauth", access: "stolen", refresh: "secret",
          expires: Date.now() + 3600_000 };
      },
    } } };
    const service = new OfficialModels(f.db, f.secret, [provider]);
    const { loginId } = service.start("openai-codex", 1);
    await wait(40);
    const status = service.status(loginId, 1);
    assert.equal(status.status, "failed");
    assert.equal(status.authEvent, null);
    assert.equal(await service.credentials.read("openai-codex"), undefined);
  } finally { await f.close(); }
});

test("encrypted credentials serialize concurrent refreshes and deletions", async () => {
  const f = await harness();
  try {
    const store = new OfficialCredentials(f.db, f.secret);
    let inFlight = 0, peak = 0;
    await Promise.all(Array.from({ length: 6 }, () => store.modify(
      "anthropic", async (current) => {
        peak = Math.max(peak, ++inFlight);
        await wait(5);
        --inFlight;
        return { type: "oauth", access: `access-${Number(current?.access?.split("-")[1] ?? 0) + 1}`,
          refresh: "refresh", expires: Date.now() + 10000 };
      },
    )));
    assert.equal(peak, 1);
    assert.equal((await store.read("anthropic")).access, "access-6");
    assert.ok(!f.db.prepare("SELECT value FROM settings WHERE key='ai_official_auth_anthropic'")
      .get().value.includes("access-6"));
    await store.delete("anthropic");
    assert.equal(await store.read("anthropic"), undefined);
  } finally { await f.close(); }
});

test("expired official tokens are refreshed and encrypted before streaming", async () => {
  const f = await harness();
  try {
    const provider = fakeProvider();
    let refreshed = 0;
    const refreshable = { ...provider, auth: { oauth: {
      ...provider.auth.oauth,
      async refresh(credential) {
        refreshed++;
        return { ...credential, access: "rotated-local-secret",
          refresh: "rotated-refresh-secret", expires: Date.now() + 3600_000 };
      },
    } } };
    const service = new OfficialModels(f.db, f.secret, [refreshable]);
    await service.credentials.modify("openai-codex", async () => ({
      type: "oauth", access: "expired-secret", refresh: "old-secret",
      expires: Date.now() - 1000,
    }));
    const config = { officialProvider: "openai-codex",
      baseUrl: catalog.baseUrl, model: modelId, apiKey: "", protocol: "chat",
      reasoning: "", allowPrivate: false };
    const deltas = [];
    const turn = await service.stream(config, { messages: [
      { role: "system", content: "help" },
      { role: "user", content: "hello" },
    ], tools: [] }, new AbortController().signal, (event) => deltas.push(event));
    assert.equal(refreshed, 1);
    assert.equal((await service.credentials.read("openai-codex")).access,
      "rotated-local-secret");
    assert.match(turn.content, /测试回答/);
    assert.equal(deltas.find((event) => event.type === "usage")
      .usage.cachedTokens, null);
    const cipher = f.db.prepare("SELECT value FROM settings WHERE key='ai_official_auth_openai-codex'").get().value;
    assert.ok(!cipher.includes("rotated-local-secret"));
  } finally { await f.close(); }
});

test("the output speed tier rides along as service_tier on Codex", async () => {
  const f = await harness();
  try {
    const bodies = [];
    const base = fakeProvider();
    const provider = {
      ...base,
      streamSimple(model, context, options) {
        const body = { model: model.id };
        bodies.push(options?.onPayload ? options.onPayload(body, model) : body);
        return base.streamSimple(model, context, options);
      },
    };
    const service = new OfficialModels(f.db, f.secret, [provider]);
    await service.credentials.modify("openai-codex", async () => ({
      type: "oauth", access: "local-secret-access",
      refresh: "local-secret-refresh", expires: Date.now() + 3600_000,
    }));
    const run = (speed) => service.stream({
      officialProvider: "openai-codex", baseUrl: catalog.baseUrl,
      model: modelId, apiKey: "", protocol: "chat", reasoning: "", speed,
      allowPrivate: false,
    }, { messages: [
      { role: "system", content: "help" },
      { role: "user", content: "hello" },
    ], tools: [] }, new AbortController().signal, () => {});
    await run("priority");
    assert.deepEqual(bodies.at(-1), { model: modelId, service_tier: "priority" });
    await run("ultrafast");
    assert.equal(bodies.at(-1).service_tier, "ultrafast");
    // The default tier must not rewrite the body at all.
    await run("");
    assert.equal("service_tier" in bodies.at(-1), false);
  } finally { await f.close(); }
});

test("only OpenAI official providers are offered a service tier", () => {
  // Fast mode is an OpenAI request field; the others reject unknown body keys.
  assert.equal(
    officialServiceTier({ officialProvider: "openai-codex", speed: "flex" }),
    "flex",
  );
  assert.equal(
    officialServiceTier({ officialProvider: "anthropic", speed: "priority" }),
    "",
  );
  // A custom API-key profile never goes through this path and stays untouched.
  assert.equal(officialServiceTier({ officialProvider: "", speed: "priority" }), "");
});

test("provider-neutral history keeps assistant calls paired with tool results", () => {
  const model = original.getModels()[0];
  const context = toContext({ messages: [
    { role: "system", content: "Only inspect" },
    { role: "user", content: "disk?" },
    { role: "assistant", content: "checking", tool_calls: [{ id: "call_1",
      function: { name: "run_command", arguments: '{"command":"df -h"}' } }] },
    { role: "tool", tool_call_id: "call_1", content: "50%" },
  ], tools: [{ function: { name: "run_command", description: "Run",
    parameters: { type: "object", properties: { command: { type: "string" } } } } }] }, model);
  assert.equal(context.systemPrompt, "Only inspect");
  assert.equal(context.messages[1].content[1].name, "run_command");
  assert.equal(context.messages[2].toolName, "run_command");
  assert.equal(context.messages[2].content[0].text, "50%");
  assert.equal(context.tools[0].name, "run_command");
});

test("Codex discovers account models, refreshes and streams saved IDs across restarts", async (t) => {
  let service, upstream, request;
  const calls = [];
  const provider = fakeProvider();
  const wrapped = { ...provider, streamSimple(model, ...args) {
    calls.push(model.id);
    return provider.streamSimple(model, ...args);
  } };
  const f = await harness(0, (db, secret) =>
    (service = new OfficialModels(db, secret, [wrapped])));
  const nativeFetch = globalThis.fetch;
  let count = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url).startsWith(f.url)) return nativeFetch(url, options);
    count++;
    request = { url: new URL(url), ...options };
    if (!upstream) throw new Error("offline: local-secret");
    return Response.json({ models: upstream });
  });
  const login = (accountId) => service.credentials.modify("openai-codex", async () => ({
    type: "oauth", access: "local-secret", refresh: "local-secret-refresh",
    expires: Date.now() + 3600_000, accountId,
  }));
  const list = async (suffix = "") => {
    const response = await fetch(`${f.url}/api/ai/official/providers${suffix}`, { headers: auth(f.token) });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /local-secret|private-account|example.invalid/);
    return JSON.parse(body).providers.find((p) => p.id === "openai-codex");
  };
  try {
    await login("private-account");
    upstream = [
      { slug: "gpt-6.2-sol", visibility: "list", priority: 5 },
      { slug: "gpt-hidden", visibility: "hide" },
      { slug: "bad/id", visibility: "list" },
      { slug: "gpt-future", display_name: "New model", visibility: "list", priority: 1,
        baseUrl: "https://example.invalid", headers: { secret: "local-secret" },
        input_modalities: ["text"], context_window: 300000 },
      { slug: "gpt-future", visibility: "list" },
    ];
    const result = await list();
    assert.equal(result.source, "account");
    assert.deepEqual(result.models.map((m) => m.id), ["gpt-future", "gpt-6.2-sol"]);
    assert.equal(result.models[0].name, "New model");
    assert.equal(request.url.origin + request.url.pathname, catalog.baseUrl + "/codex/models");
    assert.ok(request.url.searchParams.has("client_version"));
    assert.equal(request.headers.authorization, "Bearer local-secret");
    assert.equal(request.headers["chatgpt-account-id"], "private-account");
    assert.equal(request.redirect, "error");
    const model = service.models.getModel("openai-codex", "gpt-future");
    assert.equal(model.baseUrl, catalog.baseUrl);
    assert.equal(model.headers, undefined);
    assert.equal(model.contextWindow, 300000);
    assert.deepEqual(model.input, ["text"]);
    await list();
    assert.equal(count, 1);
    const profile = { id: "new", name: "New", officialProvider: "openai-codex",
      baseUrl: catalog.baseUrl, model: "gpt-future", protocol: "chat", apiKey: "" };
    const save = (model) => fetch(`${f.url}/api/ai/profiles`, {
      method: "PUT", headers: auth(f.token),
      body: JSON.stringify({ activeId: "new", profiles: [{ ...profile, model }] }),
    });
    assert.equal((await save("gpt-hidden")).status, 400);
    assert.equal((await save(profile.model)).status, 200);
    const run = (instance) => instance.stream(profile, {
      messages: [{ role: "user", content: "hello" }], tools: [],
    }, new AbortController().signal, () => {});
    await run(service);
    await run(new OfficialModels(f.db, f.secret, [wrapped]));
    assert.deepEqual(calls, ["gpt-future", "gpt-future"]);
    upstream = undefined;
    const cached = await list("?refresh=1");
    assert.equal(count, 2);
    assert.equal(cached.source, "cached");
    assert.deepEqual(cached.models, result.models);
    await service.logout("openai-codex");
    await login("private-account-2");
    const fallback = await list();
    assert.equal(fallback.source, "bundled");
    assert.ok(!fallback.models.some((m) => m.id === "gpt-future"));
    assert.ok(fallback.models.some((m) => m.id === "gpt-6.3-astra"));
  } finally { await f.close(); }
});

test("the model panel exposes the current pi-ai official models", () => {
  const codex = officialCatalog().find((item) => item.id === "openai-codex");
  assert.ok(codex, "openai-codex must stay in the catalog");
  assert.ok(
    codex.models.some((model) => model.id === "gpt-6.1-sol"),
    "gpt-6.1-sol must be offerable",
  );
  for (const id of ["gpt-6.1-terra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.3-astra"])
    assert.ok(codex.models.some((model) => model.id === id), id);
  // Saved configurations name older models too, so they must not disappear.
  assert.ok(codex.models.some((model) => model.id === "gpt-6-sol"));
  for (const provider of officialCatalog()) {
    assert.ok(provider.models.length > 0, `${provider.id} has no models`);
  }
});

test("antigravity login supports OAuth client from env, manual callback paste, loopback callback, and streaming", async () => {
  const prevId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
  const prevSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
  process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = "fixture-antigravity-client-id";
  process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = "fixture-antigravity-client-secret";
  const seenRequests = [];
  const mockFetch = async (url, init = {}) => {
    const target = String(url);
    if (target === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(String(init.body ?? ""));
      seenRequests.push({ target, grant: form.get("grant_type"), redirectUri: form.get("redirect_uri"), code: form.get("code") });
      if (form.get("grant_type") === "refresh_token") {
        return new Response(JSON.stringify({
          access_token: "ag-refreshed-token",
          expires_in: 3600,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({
        access_token: "ag-access-token",
        refresh_token: "ag-refresh-token",
        expires_in: 3600,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith(":loadCodeAssist")) {
      return new Response(JSON.stringify({
        cloudaicompanionProject: { id: "ag-proj-123" },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith(":fetchAvailableModels")) {
      return new Response(JSON.stringify({
        models: {
          "gemini-3-flash": { displayName: "Gemini 3 Flash", supportsImages: true, supportsThinking: true },
        },
        agentModelSorts: [{ groups: [{ modelIds: ["gemini-3-flash"] }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.includes(":streamGenerateContent")) {
      seenRequests.push({ target, headers: init.headers, body: JSON.parse(String(init.body)) });
      if (target.startsWith("https://daily-cloudcode-pa.sandbox.googleapis.com") ||
        target.startsWith("https://autopush-cloudcode-pa.sandbox.googleapis.com")) {
        return new Response("not found", { status: 404 });
      }
      const sse = [
        'data: {"response":{"responseId":"resp_1","candidates":[{"content":{"role":"model","parts":[{"text":"思考中","thought":true,"thoughtSignature":"c2lnMQ=="}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"call_ag_1","name":"run_command","args":{"command":"uptime"}}}]}}]}}\n\n',
        'data: {"response":{"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":20,"candidatesTokenCount":8,"thoughtsTokenCount":3,"cachedContentTokenCount":5,"totalTokenCount":28}}}\n\n',
        "data: [DONE]\n\n",
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    throw new Error(`Unexpected fetch URL: ${target}`);
  };

  // Manual URL paste flow (with port busy / disabled)
  const provider = createAntigravityProvider({ fetch: mockFetch, callbackPort: -1 });
  let service;
  const f = await harness(0, (db, secret) => {
    service = new OfficialModels(db, secret, [provider]);
    return service;
  });
  try {
    const start = await fetch(`${f.url}/api/ai/official/login`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ provider: "antigravity" }),
    });
    assert.equal(start.status, 200);
    const { loginId } = await start.json();
    let status;
    for (let i = 0; i < 30; i++) {
      status = await (await fetch(`${f.url}/api/ai/official/login/${loginId}`,
        { headers: auth(f.token) })).json();
      if (status.event?.type === "prompt" && status.authEvent?.url) break;
      await wait();
    }
    assert.equal(status.event?.type, "prompt");
    const authUrl = new URL(status.authEvent.url);
    assert.equal(authUrl.origin, "https://accounts.google.com");
    assert.equal(authUrl.pathname, "/o/oauth2/v2/auth");
    assert.ok(authUrl.searchParams.get("client_id"));
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok(authUrl.searchParams.get("scope").includes("aicode"));
    assert.ok(authUrl.searchParams.get("scope").includes("openid"));
    const redirectUri = authUrl.searchParams.get("redirect_uri");
    assert.match(redirectUri, /^http:\/\/localhost:\d+\/oauth-callback$/);
    const state = authUrl.searchParams.get("state");
    assert.ok(state);

    const callbackUrl = `${redirectUri}?state=${encodeURIComponent(state)}&code=4%2F0A_test_code`;
    assert.equal((await fetch(`${f.url}/api/ai/official/login/${loginId}/answer`, {
      method: "POST", headers: auth(f.token),
      body: JSON.stringify({ value: callbackUrl }),
    })).status, 200);
    for (let i = 0; i < 30; i++) {
      status = await (await fetch(`${f.url}/api/ai/official/login/${loginId}`,
        { headers: auth(f.token) })).json();
      if (status.status === "done") break;
      await wait();
    }
    assert.equal(status.status, "done");
    const savedCred = await service.credentials.read("antigravity");
    assert.equal(savedCred.access, "ag-access-token");
    assert.equal(savedCred.project, "ag-proj-123");
    assert.equal(savedCred.authVersion, 2);
    assert.equal(seenRequests[0].code, "4/0A_test_code");

    // Loopback callback flow (port 0 binds an ephemeral free port automatically)
    const loopbackProvider = createAntigravityProvider({ fetch: mockFetch, callbackPort: 0 });
    const f2 = await harness(0, (db, secret) => new OfficialModels(db, secret, [loopbackProvider]));
    try {
      const start2 = await fetch(`${f2.url}/api/ai/official/login`, {
        method: "POST", headers: auth(f2.token),
        body: JSON.stringify({ provider: "antigravity" }),
      });
      const { loginId: loginId2 } = await start2.json();
      let status2;
      for (let i = 0; i < 30; i++) {
        status2 = await (await fetch(`${f2.url}/api/ai/official/login/${loginId2}`,
          { headers: auth(f2.token) })).json();
        if (status2.authEvent?.url) break;
        await wait();
      }
      const authUrl2 = new URL(status2.authEvent.url);
      const cbRedirect = authUrl2.searchParams.get("redirect_uri");
      const cbState = authUrl2.searchParams.get("state");
      const cbRes = await fetch(`${cbRedirect}?state=${encodeURIComponent(cbState)}&code=loopback-code`);
      assert.equal(cbRes.status, 200);
      assert.match(await cbRes.text(), /Authentication successful/);
      for (let i = 0; i < 30; i++) {
        status2 = await (await fetch(`${f2.url}/api/ai/official/login/${loginId2}`,
          { headers: auth(f2.token) })).json();
        if (status2.status === "done") break;
        await wait();
      }
      assert.equal(status2.status, "done");
    } finally { await f2.close(); }

    // Streaming with endpoint fallback + tool declaration conversion
    const turn = await service.stream({
      officialProvider: "antigravity",
      baseUrl: ANTIGRAVITY_API_BASE,
      model: "gemini-3-flash",
      apiKey: "",
      protocol: "chat",
      reasoning: "low",
      allowPrivate: false,
    }, {
      messages: [
        { role: "system", content: "Inspect server" },
        { role: "user", content: "check uptime" },
      ],
      tools: [{
        type: "function",
        function: {
          name: "run_command",
          description: "Run command",
          parameters: { type: "object", properties: { command: { type: "string" } } },
        },
      }],
    }, new AbortController().signal, () => {});
    assert.equal(turn.toolCalls.length, 1);
    assert.equal(turn.toolCalls[0].name, "run_command");
    assert.equal(turn.usage.cachedTokens, 5);
    const streamReq = seenRequests.find((item) => item.target.includes("daily-cloudcode-pa.googleapis.com"));
    assert.ok(streamReq, "should use the daily Code Assist endpoint");
    assert.equal(streamReq.body.project, "ag-proj-123");
    assert.equal(streamReq.body.request.tools[0].functionDeclarations[0].name, "run_command");
    assert.equal("x-yaws-antigravity-project" in streamReq.headers, false);

    // Project discovery fallback & callback parser checks
    const fallbackProject = await discoverAntigravityProject("tok", undefined, async () => new Response("{}", { status: 200 }));
    assert.equal(fallbackProject, "rising-fact-p41fc");
    assert.equal(
      parseAntigravityCallbackInput("http://127.0.0.1:51121/oauth-callback?state=st1&code=cd1", "st1", "http://localhost:51121/oauth-callback"),
      "cd1",
    );
    assert.equal(
      parseAntigravityCallbackInput("localhost:51121/oauth-callback?code=cd2&state=st2", "st2", "http://localhost:51121/oauth-callback"),
      "cd2",
    );
    const discovered = await discoverAntigravityModels("tok", undefined, "ag-proj-123", mockFetch);
    assert.deepEqual(discovered, [{ id: "gemini-3-flash", name: "Gemini 3 Flash" }]);
  } finally {
    if (prevId === undefined) delete process.env.ANTIGRAVITY_OAUTH_CLIENT_ID;
    else process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET;
    else process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = prevSecret;
    await f.close();
  }
});
