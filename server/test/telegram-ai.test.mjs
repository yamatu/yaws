import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import { TelegramAi, splitTelegramText } from "../dist/telegram-ai.js";
import { signToken } from "../dist/auth.js";
import { streamModel } from "../dist/ai.js";
import { harness } from "./fixture.mjs";

const config = {
  enabled: true,
  allowedUserIds: ["12345", "67890"],
  root: "/srv/app",
  commands: [{ command: "health", label: "巡检", prompt: "[run] 检查磁盘" }],
};
function message(text, id = 12345, type = "private") {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      date: Math.floor(Date.now() / 1000),
      text,
      from: { id },
      chat: { id, type },
    },
  };
}
function click(data, id = 12345) {
  return {
    update_id: 1,
    callback_query: {
      id: "callback-test",
      from: { id },
      data,
      message: { message_id: 2, chat: { id, type: "private" } },
    },
  };
}
async function until(check) {
  for (let index = 0; index < 300; index++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Telegram action did not finish");
}
async function setup() {
  const f = await harness();
  const sent = [];
  const requests = [];
  const deps = {
    db: f.db,
    secret: f.secret,
    token: () => "local-test-token",
    request: (user, path, body) => {
      requests.push({ path, body });
      return fetch(`${f.url}/api/ai${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${signToken(user, f.secret)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
    },
    stream: streamModel,
    fetch: async (url, options) => {
      sent.push({
        method: String(url).split("/").at(-1),
        body: JSON.parse(options.body),
      });
      return Response.json({ ok: true, result: { message_id: sent.length } });
    },
  };
  const bot = new TelegramAi(deps);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = f.db
      .prepare(
        "SELECT id,username,role,auth_version as version FROM users WHERE role='admin' ORDER BY id LIMIT 1",
      )
      .get();
    next();
  });
  app.use(bot.router);
  app.use((err, _req, res, _next) =>
    res.status(err.status ?? 400).json({ error: err.message }),
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  async function save(body) {
    return fetch(`${url}/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  assert.equal((await save(config)).status, 200);
  const saved = await fetch(`${f.url}/api/ai/settings`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${f.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      baseUrl: f.modelUrl,
      model: "fixture-model",
      protocol: "chat",
      apiKey: "fixture-key",
      allowPrivate: true,
    }),
  });
  assert.equal(saved.status, 200);
  const headers = {
    authorization: `Bearer ${f.token}`,
    "content-type": "application/json",
  };
  const inspected = await fetch(
    `${f.url}/api/machines/1/workspace/host-key/inspect`,
    { method: "POST", headers },
  );
  assert.equal(inspected.status, 200);
  const trusted = await fetch(`${f.url}/api/machines/1/workspace/host-key`, {
    method: "PUT",
    headers,
    body: JSON.stringify(await inspected.json()),
  });
  assert.equal(trusted.status, 200);
  return {
    ...f,
    bot,
    sent,
    requests,
    deps,
    save,
    settingsUrl: url,
    async close() {
      await bot.stop();
      await new Promise((resolve) => server.close(resolve));
      await f.close();
    },
  };
}

test("Telegram allows configured private users, validates commands and keeps tokens out of settings", async () => {
  const f = await setup();
  try {
    await f.bot.handleUpdate(message("/start", 333));
    await f.bot.handleUpdate(message("/start", 12345, "group"));
    assert.equal(f.sent.length, 0);
    await f.bot.handleUpdate(message("/start"));
    const menu = f.sent.at(-1).body.reply_markup.inline_keyboard.flat();
    assert.ok(menu.some((item) => item.callback_data === "cmd:health"));
    assert.ok(menu.some((item) => item.callback_data === "servers"));
    const body = await (await fetch(`${f.settingsUrl}/settings`)).text();
    assert.ok(!body.includes("local-test-token"));
    assert.equal(
      (
        await f.save({
          ...config,
          commands: [{ command: "stop", label: "x", prompt: "x" }],
        })
      ).status,
      400,
    );
    assert.equal((await f.save({ ...config, allowedUserIds: [] })).status, 400);
    assert.equal(
      (
        await f.save({
          ...config,
          commands: [config.commands[0], config.commands[0]],
        })
      ).status,
      400,
    );
    assert.equal(
      (await f.save({ ...config, enabled: false, allowedUserIds: [] })).status,
      200,
    );
    const before = f.sent.length;
    await f.bot.handleUpdate(message("/start"));
    assert.equal(f.sent.length, before);
  } finally {
    await f.close();
  }
});

test("Telegram ordinary AI remembers encrypted history independently for each user", async () => {
  const f = await setup();
  const seen = [];
  f.deps.stream = async (_profile, body) => {
    seen.push(body);
    return {
      content: "你好，Telegram",
      toolCalls: [],
      output: [],
      usage: null,
    };
  };
  try {
    await f.bot.handleUpdate(message("第一条"));
    await until(() =>
      f.sent.some((item) => item.body.text === "你好，Telegram"),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    await f.bot.handleUpdate(message("第二条"));
    await until(() => seen.length === 2);
    assert.ok(seen[1].messages.some((item) => item.content === "第一条"));
    await f.bot.handleUpdate(message("另一个用户", 67890));
    await until(() => seen.length === 3);
    assert.ok(!seen[2].messages.some((item) => item.content === "第一条"));
    const rows = f.db
      .prepare(
        "SELECT value FROM settings WHERE key LIKE 'telegram_ai_session_%'",
      )
      .all();
    assert.ok(rows.length >= 2);
    assert.ok(rows.every((row) => !row.value.includes("第一条")));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await f.bot.handleUpdate(click("new"));
    await f.bot.handleUpdate(message("全新问题"));
    await until(() => seen.length === 4);
    assert.ok(!seen[3].messages.some((item) => item.content === "第一条"));
  } finally {
    await f.close();
  }
});

test("Telegram server shortcuts run through the existing chat API and persist web conversations", async () => {
  const f = await setup();
  try {
    await f.bot.handleUpdate(click("server:1"));
    await f.bot.handleUpdate(click("cmd:health"));
    await until(
      () =>
        f.db
          .prepare(
            "SELECT COUNT(*) as count FROM ai_runs WHERE status='completed'",
          )
          .get().count > 0,
    );
    await until(() =>
      f.sent.some(
        (item) =>
          item.body.reply_markup?.inline_keyboard
            .flat()
            .some((button) => button.callback_data === "cmd:health") &&
          !String(item.body.text).startsWith("已开始"),
      ),
    );
    assert.ok(
      f.requests.some(
        (item) =>
          item.path === "/machines/1/chat" && item.body.autoRun === "read",
      ),
    );
    assert.ok(
      f.commands.some((entry) =>
        (typeof entry === "string" ? entry : JSON.stringify(entry)).includes(
          "df -h",
        ),
      ),
    );
    const count = f.db
      .prepare("SELECT COUNT(*) as count FROM ai_conversations")
      .get().count;
    assert.equal(count, 1);
    assert.equal(
      f.db.prepare("SELECT COUNT(*) as count FROM ai_runs").get().count,
      1,
    );
  } finally {
    await f.close();
  }
});

test("Telegram approval requires a full review and delegates execution with ownership checks", async () => {
  const f = await setup();
  try {
    await f.bot.handleUpdate(click("server:1"));
    await f.bot.handleUpdate(message("[write] 重启 nginx"));
    await until(() =>
      f.sent.some((item) =>
        item.body.reply_markup?.inline_keyboard
          .flat()
          .some((button) => button.callback_data.startsWith("proposal:")),
      ),
    );
    const proposal = f.db
      .prepare("SELECT id FROM ai_proposals WHERE status='pending'")
      .get();
    await f.bot.handleUpdate(click(`apply:${proposal.id}`));
    assert.ok(!f.requests.some((request) => request.path.endsWith("/apply")));
    await f.bot.handleUpdate(click(`proposal:${proposal.id}`, 67890));
    assert.ok(!f.sent.at(-1).body.text.includes("systemctl restart nginx"));
    await f.bot.handleUpdate(click(`proposal:${proposal.id}`));
    assert.ok(f.sent.at(-1).body.text.includes("systemctl restart nginx"));
    await f.bot.handleUpdate(click(`apply:${proposal.id}`));
    assert.equal(
      f.db
        .prepare("SELECT status FROM ai_proposals WHERE id=?")
        .get(proposal.id).status,
      "applied",
    );
    assert.equal(
      f.requests.filter((request) => request.path.endsWith("/apply")).length,
      1,
    );
    await f.bot.handleUpdate(click(`apply:${proposal.id}`));
    assert.equal(
      f.requests.filter((request) => request.path.endsWith("/apply")).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("Telegram model callbacks fit within Telegram limits and ordinary Responses models receive input", async () => {
  const f = await setup();
  const seen = [];
  f.deps.stream = async (_profile, body) => {
    seen.push(body);
    return {
      content: "Responses 测试",
      toolCalls: [],
      output: [],
      usage: null,
    };
  };
  try {
    const longId = "a".repeat(64);
    const { writeProfiles } = await import("../dist/ai-profiles.js");
    writeProfiles(
      f.db,
      f.secret,
      [
        {
          id: longId,
          name: "Responses",
          baseUrl: f.modelUrl,
          model: "fixture-model",
          protocol: "responses",
          apiKey: "fixture-key",
          allowPrivate: true,
          officialProvider: "",
          reasoning: "high",
          speed: "flex",
          claudeCode: false,
        },
      ],
      longId,
    );
    await f.bot.handleUpdate(click("models"));
    const callback =
      f.sent.at(-1).body.reply_markup.inline_keyboard[0][0].callback_data;
    assert.ok(Buffer.byteLength(callback) <= 64);
    await f.bot.handleUpdate(click(callback));
    await f.bot.handleUpdate(message("测试 Responses"));
    await until(() => seen.length === 1);
    assert.equal(seen[0].input.at(-1).content, "测试 Responses");
    assert.equal(seen[0].reasoning.effort, "high");
    assert.equal(seen[0].service_tier, "flex");
    assert.equal(seen[0].messages, undefined);
  } finally {
    await f.close();
  }
});

test("Telegram password changes revoke access and stop requests honour cancellation", async () => {
  const f = await setup();
  let aborted = false;
  f.deps.stream = async (_profile, _body, signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          reject(signal.reason);
        },
        { once: true },
      );
    });
  try {
    await f.bot.handleUpdate(message("慢请求"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    await f.bot.handleUpdate(click("stop"));
    await until(() => aborted);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const before = f.sent.length;
    f.db
      .prepare(
        "UPDATE users SET auth_version=auth_version+1 WHERE role='admin'",
      )
      .run();
    await f.bot.handleUpdate(message("/start"));
    assert.equal(f.sent.length, before);
  } finally {
    await f.close();
  }
});

test("Telegram polling registers commands and durably advances its update offset", async () => {
  const f = await setup();
  const calls = [];
  let polls = 0;
  f.deps.fetch = async (url, options) => {
    const method = String(url).split("/").at(-1);
    const body = JSON.parse(options.body);
    calls.push({ method, body });
    if (method === "getMe")
      return Response.json({ ok: true, result: { username: "fixture_bot" } });
    if (method === "getUpdates") {
      polls++;
      if (polls === 1)
        return Response.json({
          ok: true,
          result: [{ ...message("/menu"), update_id: 42 }],
        });
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          "abort",
          () => reject(options.signal.reason),
          { once: true },
        );
      });
    }
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  try {
    f.bot.start();
    await until(() => polls >= 2);
    const menu = calls.find((call) => call.method === "setMyCommands");
    assert.ok(
      menu.body.commands.some((command) => command.command === "health"),
    );
    assert.ok(
      menu.body.commands.some((command) => command.command === "start"),
    );
    assert.equal(
      calls.filter((call) => call.method === "getUpdates")[1].body.offset,
      43,
    );
    assert.equal(
      f.db
        .prepare(
          "SELECT value FROM settings WHERE key LIKE 'telegram_ai_offset_%'",
        )
        .get().value,
      "43",
    );
    const status = await (await fetch(`${f.settingsUrl}/settings`)).json();
    assert.equal(status.botName, "fixture_bot");
  } finally {
    await f.close();
  }
});

test("Telegram splits long Unicode answers without losing characters", () => {
  const text = "x".repeat(3899) + "😀".repeat(6000);
  const chunks = splitTelegramText(text);
  assert.equal(chunks.join(""), text);
  assert.ok(chunks.every((chunk) => chunk.length <= 3900));
  assert.ok(chunks.every((chunk) => !/[\uD800-\uDBFF]$/.test(chunk)));
});
