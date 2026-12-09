import { Router } from "express";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Db } from "./db.js";
import type { JwtUser } from "./auth.js";
import type { AuthedRequest } from "./http.js";
import { encryptText, decryptText } from "./crypto.js";
import { route } from "./workspace.js";
import { WorkspaceError } from "./ssh.js";
import { activeProfileId, pickProfile, readProfiles } from "./ai-profiles.js";
import type { AIConfig } from "./ai-profiles.js";
import type { ModelDelta, ModelTurn } from "./ai.js";
import { aiRuns } from "./ai-runs.js";
import { runStreams } from "./ai-streams.js";
import {
  clipHeadTail,
  compactChatMessages,
  compactResponsesInput,
  estimateTokens,
  isContextOverflowError,
  resolveModelLimits,
} from "./ai-context.js";

const Command = z.object({
  command: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  label: z.string().trim().min(1).max(64),
  prompt: z.string().trim().min(1).max(12000),
});
const RESERVED = new Set([
  "start",
  "help",
  "menu",
  "chat",
  "servers",
  "models",
  "new",
  "compact",
  "stop",
  "status",
  "root",
]);
const Settings = z
  .object({
    enabled: z.boolean().default(false),
    allowedUserIds: z.array(z.string().regex(/^[1-9]\d{0,15}$/)).max(20),
    root: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .refine((value) => value.startsWith("/") && !/[\x00-\x1f]/.test(value)),
    commands: z
      .array(Command)
      .max(20)
      .refine(
        (commands) =>
          new Set(commands.map((item) => item.command)).size ===
            commands.length &&
          commands.every((item) => !RESERVED.has(item.command)),
        "duplicate_or_reserved_command",
      ),
  })
  .refine(
    (config) => !config.enabled || config.allowedUserIds.length > 0,
    "telegram_user_required",
  );
type SettingsInput = z.infer<typeof Settings>;
type Config = SettingsInput & {
  ownerId: number;
  version: number;
  activatedAt: number;
};
type Session = {
  machineId: number;
  profileId: string;
  root: string;
  conversationId: string;
  runId: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
};
type TelegramMessage = {
  message_id: number;
  date?: number;
  text?: string;
  from?: { id: number; is_bot?: boolean };
  chat: { id: number; type: string };
};
type Update = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id: string;
    data?: string;
    from: { id: number; is_bot?: boolean };
    message?: TelegramMessage;
  };
};
type Keyboard = {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
};
type Active = {
  controller: AbortController;
  user: JwtUser;
  session: Session;
  key: string;
  token: string;
};

export type TelegramAiDeps = {
  db: Db;
  secret: string;
  token: () => string;
  ready?: () => boolean;
  request: (
    user: JwtUser,
    path: string,
    body: unknown,
    signal?: AbortSignal,
  ) => Promise<Response>;
  stream: (
    config: AIConfig,
    body: Record<string, unknown>,
    signal: AbortSignal,
    onDelta: (delta: ModelDelta) => void,
  ) => Promise<ModelTurn>;
  fetch?: typeof fetch;
};
const BUILTINS = [
  ["start", "开始使用"],
  ["menu", "操作菜单"],
  ["chat", "普通 AI 对话"],
  ["servers", "选择服务器"],
  ["models", "选择 AI 模型"],
  ["new", "新建对话"],
  ["compact", "压缩历史上下文"],
  ["stop", "停止当前任务"],
  ["status", "当前会话"],
  ["root", "设置服务器工作目录"],
  ["help", "使用帮助"],
];
const DEFAULT_COMMANDS = [
  {
    command: "health",
    label: "服务器巡检",
    prompt: "检查服务器的 CPU、内存、磁盘和负载，说明发现的问题。",
  },
  {
    command: "disk",
    label: "磁盘检查",
    prompt: "检查磁盘空间和挂载点，分析空间不足的原因。",
  },
  {
    command: "services",
    label: "服务检查",
    prompt: "检查服务器失败的 systemd 服务，说明原因和建议。",
  },
];

export class TelegramAi {
  readonly router = Router();
  private active = new Map<string, Active>();
  private reviewed = new Map<string, Set<string>>();
  private tasks = new Set<Promise<void>>();
  private controller?: AbortController;
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = true;
  private registered = "";
  private error = "";
  private botName = "";
  private currentToken = "";

  constructor(private deps: TelegramAiDeps) {
    this.router.get("/settings", (_req, res) => {
      const config = this.config();
      res.json({
        ...config,
        ownerId: config?.ownerId,
        configured: !!deps.token(),
        running: this.running,
        botName: this.botName,
        error: this.error,
        defaults: { root: "/", commands: DEFAULT_COMMANDS },
      });
    });
    this.router.put(
      "/settings",
      route(async (req, res) => {
        const input = Settings.parse(req.body);
        const user = (req as AuthedRequest).user;
        const previous = this.config();
        if (input.enabled && !deps.token())
          throw new WorkspaceError(409, "telegram_not_configured");
        const config: Config = {
          ...input,
          ownerId: user.id,
          version: user.version ?? 0,
          activatedAt:
            previous?.enabled && previous.ownerId === user.id
              ? previous.activatedAt
              : Date.now(),
        };
        this.put("telegram_ai_config", JSON.stringify(config));
        this.controller?.abort();
        for (const [id, active] of this.active) {
          if (
            !config.enabled ||
            !config.allowedUserIds.includes(id) ||
            config.ownerId !== active.user.id ||
            config.version !== (active.user.version ?? 0)
          )
            void this.stopActive(id).catch(() => {
              this.error = "telegram_ai_stop_failed";
            });
        }
        this.reviewed.clear();
        this.registered = "";
        res.json({ ok: true });
      }),
    );
  }

  private get(key: string) {
    return (
      this.deps.db
        .prepare("SELECT value FROM settings WHERE key=?")
        .get(key) as { value: string } | undefined
    )?.value;
  }
  private put(key: string, value: string) {
    this.deps.db
      .prepare(
        "INSERT INTO settings(key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
      )
      .run(key, value, Date.now());
  }
  private config(): Config | undefined {
    const value = this.get("telegram_ai_config");
    return value ? JSON.parse(value) : undefined;
  }
  private owner(config: Config): JwtUser | undefined {
    const user = this.deps.db
      .prepare(
        "SELECT id,username,role,auth_version as version FROM users WHERE id=?",
      )
      .get(config.ownerId) as JwtUser | undefined;
    return user?.role === "admin" && user.version === config.version
      ? user
      : undefined;
  }
  private sessionKey(id: string) {
    const config = this.config();
    const bot = createHash("sha256")
      .update(this.deps.token())
      .digest("hex")
      .slice(0, 16);
    return `telegram_ai_session_${bot}_${config?.ownerId}_${config?.version}_${id}`;
  }
  private session(id: string, config: Config): Session {
    const value = this.get(this.sessionKey(id));
    return value
      ? JSON.parse(decryptText(value, this.deps.secret))
      : {
          machineId: 0,
          profileId: "",
          root: config.root,
          conversationId: "",
          runId: "",
          messages: [],
        };
  }
  private save(id: string, session: Session, key = this.sessionKey(id)) {
    this.put(key, encryptText(JSON.stringify(session), this.deps.secret));
  }
  private admitted(id: string, active: Active) {
    const config = this.config();
    return (
      this.deps.ready?.() !== false &&
      !!config?.enabled &&
      config.allowedUserIds.includes(id) &&
      config.ownerId === active.user.id &&
      config.version === (active.user.version ?? 0) &&
      !!this.owner(config) &&
      active.token === this.deps.token()
    );
  }
  private async api(
    method: string,
    body: unknown,
    signal?: AbortSignal,
    token = this.deps.token(),
    retried = false,
  ): Promise<any> {
    const response = await (this.deps.fetch ?? fetch)(
      `https://api.telegram.org/bot${token}/${method}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.any([
          AbortSignal.timeout(45_000),
          ...(signal ? [signal] : []),
        ]),
      },
    );
    const result = (await response.json()) as {
      ok: boolean;
      result: unknown;
      error_code?: number;
      parameters?: { retry_after?: number };
    };
    if (result.error_code === 429 && !retried) {
      const seconds = result.parameters?.retry_after;
      if (typeof seconds === "number" && seconds >= 0 && seconds <= 60) {
        await delay(seconds * 1000, undefined, { signal });
        return this.api(method, body, signal, token, true);
      }
    }
    if (!response.ok || !result.ok)
      throw new Error(`telegram_http_${result.error_code ?? response.status}`);
    return result.result;
  }
  private async send(id: string, text: string, keyboard?: Keyboard) {
    const token = this.deps.token();
    // Telegram's 4096-character limit counts UTF-16 code units. Preserve surrogate pairs.
    const chunks = splitTelegramText(text || "（无文本输出）");
    for (let index = 0; index < chunks.length; index++) {
      const config = this.config();
      if (
        !config?.enabled ||
        !config.allowedUserIds.includes(id) ||
        !this.owner(config) ||
        token !== this.deps.token()
      )
        throw new WorkspaceError(403, "telegram_access_revoked");
      await this.api(
        "sendMessage",
        {
          chat_id: id,
          text: chunks[index],
          link_preview_options: { is_disabled: true },
          ...(index === chunks.length - 1 && keyboard
            ? { reply_markup: keyboard }
            : {}),
        },
        undefined,
        token,
      );
    }
  }
  private menu(config: Config): Keyboard {
    return {
      inline_keyboard: [
        [
          { text: "普通 AI 对话", callback_data: "chat" },
          { text: "选择服务器", callback_data: "servers" },
        ],
        [
          { text: "选择模型", callback_data: "models" },
          { text: "当前会话", callback_data: "status" },
        ],
        [
          { text: "新建对话", callback_data: "new" },
          { text: "停止", callback_data: "stop" },
        ],
        ...config.commands.map((command) => [
          { text: command.label, callback_data: `cmd:${command.command}` },
        ]),
      ],
    };
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.tick();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.controller?.abort();
    await Promise.all([...this.active.keys()].map((id) => this.stopActive(id)));
    await Promise.allSettled(this.tasks);
  }
  private async tick() {
    let delay = 1000;
    this.running = false;
    try {
      if (this.deps.ready?.() === false) {
        delay = 5000;
        return;
      }
      const config = this.config();
      const token = this.deps.token();
      if (
        !config?.enabled ||
        !token ||
        !this.owner(config) ||
        this.deps.ready?.() === false
      ) {
        await Promise.all(
          [...this.active.keys()].map((id) => this.stopActive(id)),
        );
        delay = 5000;
        return;
      }
      for (const [id, active] of this.active) {
        if (!this.admitted(id, active)) await this.stopActive(id);
      }
      this.running = true;
      if (this.currentToken && this.currentToken !== token) {
        await Promise.all(
          [...this.active.keys()].map((id) => this.stopActive(id)),
        );
        this.registered = "";
      }
      this.currentToken = token;
      this.controller = new AbortController();
      const signature = createHash("sha256")
        .update(token + JSON.stringify(config.commands))
        .digest("hex");
      if (this.registered !== signature) {
        const bot = await this.api("getMe", {}, this.controller.signal);
        this.botName = String(bot.username ?? "");
        await this.api(
          "setMyCommands",
          {
            scope: { type: "all_private_chats" },
            commands: [
              ...BUILTINS.map(([command, description]) => ({
                command,
                description,
              })),
              ...config.commands.map(({ command, label }) => ({
                command,
                description: label,
              })),
            ],
          },
          this.controller.signal,
        );
        this.registered = signature;
      }
      const offsetKey = `telegram_ai_offset_${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
      const updates = (await this.api(
        "getUpdates",
        {
          offset: Number(this.get(offsetKey) ?? 0),
          timeout: 25,
          allowed_updates: ["message", "callback_query"],
        },
        this.controller.signal,
        token,
      )) as Update[];
      for (const update of updates) {
        if (this.controller.signal.aborted || this.stopped) break;
        // Claim before dispatch. A restart must not replay a server operation.
        this.put(offsetKey, String(update.update_id + 1));
        await this.handleUpdate(update);
      }
      this.error = "";
      delay = 0;
    } catch {
      this.running = false;
      if (!this.controller?.signal.aborted)
        this.error =
          "Telegram 连接失败，请检查 Bot Token、网络和是否有其它程序轮询同一 Bot。";
      delay = 5000;
    } finally {
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.tick(), delay);
        this.timer.unref();
      }
    }
  }

  async handleUpdate(update: Update) {
    if (this.deps.ready?.() === false) return;
    const config = this.config();
    if (!config?.enabled) return;
    const user = this.owner(config);
    if (!user) return;
    const callback = update.callback_query;
    const message = callback?.message ?? update.message;
    const sender = callback?.from ?? message?.from;
    if (
      !message ||
      message.chat.type !== "private" ||
      !sender ||
      sender.is_bot ||
      sender.id !== message.chat.id
    )
      return;
    const id = String(sender.id);
    if (!config.allowedUserIds.includes(id)) return;
    if (
      !callback &&
      message.date &&
      message.date * 1000 < config.activatedAt - 1000
    )
      return;
    if (callback) {
      // A delayed callback acknowledgement may expire while the action remains valid.
      await this.api("answerCallbackQuery", {
        callback_query_id: callback.id,
      }).catch(() => {});
    }
    const session = this.session(id, config);
    const text = message.text?.trim() ?? "";
    if (!callback && !text) return;
    const command =
      callback?.data ??
      (text.startsWith("/")
        ? text.split(/\s/)[0].slice(1).split("@")[0].toLowerCase()
        : "");
    const args = text.slice(text.indexOf(" ") + 1).trim();
    try {
      if (["start", "menu", "help"].includes(command)) {
        await this.send(
          id,
          "选择普通 AI 对话或服务器后直接发消息。/models 切换模型，/new 新建对话，/stop 停止任务。服务器操作沿用 yaws 的执行审批。/root /绝对路径 可设置工作目录。",
          this.menu(config),
        );
      } else if (command === "stop") {
        if (this.active.has(id)) await this.stopActive(id);
        else if (session.runId && session.conversationId)
          await this.deps.request(
            user,
            `/conversations/${session.conversationId}/runs/${session.runId}/stop`,
            {},
          );
        await this.send(id, "已请求停止当前任务。", this.menu(config));
      } else if (command === "compact") {
        if (this.active.has(id))
          throw new Error("请先停止当前任务后再压缩上下文。");
        if (session.machineId && session.conversationId) {
          const response = await this.deps.request(
            user,
            `/conversations/${session.conversationId}/compact`,
            {},
          );
          if (!response.ok) {
            const err = (await response.json().catch(() => ({}))) as {
              error?: string;
            };
            throw new WorkspaceError(
              response.status,
              err.error ?? "compact_failed",
            );
          }
          const data = (await response.json()) as {
            compacted?: boolean;
            turnsCompacted?: number;
          };
          await this.send(
            id,
            data.compacted
              ? `已压缩较早的 ${data.turnsCompacted ?? 0} 轮对话摘要，上下文空间已释放。`
              : "当前对话轮次较少，暂无需压缩。",
            this.menu(config),
          );
        } else if (session.messages.length > 4) {
          const dropped = session.messages.length - 4;
          session.messages = session.messages.slice(-4);
          this.save(id, session);
          await this.send(
            id,
            `已压缩普通对话历史（清理了较早的 ${dropped} 条消息，保留最近 2 轮）。`,
            this.menu(config),
          );
        } else {
          await this.send(id, "当前对话历史较短，暂无需压缩。", this.menu(config));
        }
      } else if (command === "status") {
        await this.send(
          id,
          `会话模式 ${session.machineId ? `服务器 #${session.machineId}` : "普通 AI"}\n模型 ${session.profileId || "使用当前默认配置"}\n工作目录 ${session.root}\n状态 ${this.active.has(id) ? "正在处理" : "空闲"}`,
          this.menu(config),
        );
      } else if (command === "servers" || /^servers:\d+$/.test(command)) {
        const page = command === "servers" ? 0 : Number(command.slice(8));
        const rows = this.deps.db
          .prepare(
            "SELECT id,name FROM machines WHERE deleted_at IS NULL ORDER BY sort_order,id LIMIT 21 OFFSET ?",
          )
          .all(Math.min(page, 1_000_000) * 20) as Array<{
          id: number;
          name: string;
        }>;
        const buttons = rows.slice(0, 20).map((machine) => [
          {
            text: `${machine.name} (#${machine.id})`.slice(0, 64),
            callback_data: `server:${machine.id}`,
          },
        ]);
        if (page > 0)
          buttons.push([
            { text: "上一页", callback_data: `servers:${page - 1}` },
          ]);
        if (rows.length > 20)
          buttons.push([
            { text: "下一页", callback_data: `servers:${page + 1}` },
          ]);
        await this.send(
          id,
          rows.length
            ? "选择要对话的服务器"
            : "还没有服务器，请先在 yaws 添加。",
          buttons.length ? { inline_keyboard: buttons } : undefined,
        );
      } else if (command === "models") {
        const profiles = readProfiles(this.deps.db, this.deps.secret);
        await this.send(
          id,
          profiles.length
            ? "选择模型配置"
            : "请先在 yaws 的 AI 设置中保存模型配置。",
          profiles.length
            ? {
                inline_keyboard: profiles.map((profile) => [
                  {
                    text: profile.name,
                    callback_data: `model:${createHash("sha256").update(profile.id).digest("hex").slice(0, 24)}`,
                  },
                ]),
              }
            : undefined,
        );
      } else if (
        command.startsWith("proposal:") ||
        command.startsWith("apply:") ||
        command.startsWith("reject:")
      ) {
        await this.proposal(id, command, user);
      } else if (
        command === "chat" ||
        command === "new" ||
        command === "root" ||
        command.startsWith("server:") ||
        command.startsWith("model:")
      ) {
        if (this.active.has(id))
          throw new Error("请先点击停止，等待当前任务结束后切换。 ");
        if (command === "root") {
          if (
            args === text ||
            !args.startsWith("/") ||
            /[\x00-\x1f]/.test(args)
          )
            throw new Error("用法 /root /srv/app");
          session.root = args;
        } else if (command === "chat") session.machineId = 0;
        else if (command.startsWith("server:")) {
          const machineId = Number(command.slice(7));
          const machine = this.deps.db
            .prepare(
              "SELECT id FROM machines WHERE id=? AND deleted_at IS NULL",
            )
            .get(machineId);
          if (!machine) throw new Error("服务器已删除，请重新选择。");
          session.machineId = machineId;
        } else if (command.startsWith("model:")) {
          const profile = readProfiles(this.deps.db, this.deps.secret).find(
            (entry) =>
              createHash("sha256")
                .update(entry.id)
                .digest("hex")
                .slice(0, 24) === command.slice(6),
          );
          if (!profile) throw new Error("模型配置已删除，请重新选择。");
          session.profileId = profile.id;
        }
        session.messages = [];
        session.conversationId = "";
        session.runId = "";
        this.save(id, session);
        await this.send(
          id,
          `已开始新对话。${session.machineId ? `当前服务器 #${session.machineId}，目录 ${session.root}` : "当前为普通 AI 对话"}。直接发送消息即可。`,
          this.menu(config),
        );
      } else {
        const name = command.startsWith("cmd:") ? command.slice(4) : command;
        const shortcut = config.commands.find(
          (entry) => entry.command === name,
        );
        if (command && !shortcut) throw new Error("未知指令，请点击 /menu。");
        const prompt = shortcut?.prompt ?? text;
        if (prompt.length > 12000) throw new Error("消息最多 12000 字符。");
        if (this.active.has(id))
          throw new Error("正在处理上一条消息。可点击 /stop 停止。");
        const active = {
          controller: new AbortController(),
          user,
          session,
          key: this.sessionKey(id),
          token: this.deps.token(),
        };
        this.active.set(id, active);
        try {
          await this.send(id, "正在处理…", {
            inline_keyboard: [[{ text: "停止", callback_data: "stop" }]],
          });
        } catch (error) {
          this.active.delete(id);
          throw error;
        }
        const task = this.ask(id, prompt, active)
          .catch(() => {
            this.error = "telegram_ai_delivery_failed";
          })
          .finally(() => {
            if (this.active.get(id) === active) this.active.delete(id);
            this.tasks.delete(task);
          });
        this.tasks.add(task);
      }
    } catch (error) {
      await this.send(
        id,
        error instanceof WorkspaceError
          ? `操作失败 ${error.message}`
          : error instanceof Error
            ? error.message
            : "操作失败，请重试。",
      );
    }
  }

  private async stopActive(id: string) {
    const active = this.active.get(id);
    if (!active) return;
    active.controller.abort();
    const run = runStreams.get(active.session.runId);
    if (
      run &&
      run.userId === active.user.id &&
      run.conversationId === active.session.conversationId
    )
      runStreams.abort(run.runId);
  }
  private async ask(id: string, prompt: string, active: Active) {
    const { session, user, controller } = active;
    try {
      if (controller.signal.aborted || !this.admitted(id, active)) return;
      if (session.machineId) {
        const response = await this.deps.request(
          user,
          `/machines/${session.machineId}/chat`,
          {
            message: prompt,
            root: session.root,
            profileId: session.profileId,
            conversationId: session.conversationId,
            autoRun: "read",
          },
          controller.signal,
        );
        if (!response.ok) {
          const error = (await response.json()) as { error?: string };
          throw new WorkspaceError(response.status, error.error ?? "ai_failed");
        }
        if (!response.body) throw new Error("ai_empty_response");
        let answer = "";
        let failure = "";
        let buffer = "";
        const decoder = new TextDecoder();
        const reader = response.body.getReader();
        const proposals: Array<{ id: string; summary?: string; path: string }> =
          [];
        const consume = async (line: string) => {
          if (!line.trim()) return;
          const event = JSON.parse(line);
          if (event.type === "start") {
            session.runId = event.runId;
            session.conversationId = event.conversationId;
            this.save(id, session, active.key);
            if (controller.signal.aborted || !this.admitted(id, active))
              await this.stopActive(id);
          }
          if (event.type === "answer") answer = event.text;
          if (event.type === "error") failure = event.error;
          if (event.type === "done")
            proposals.push(
              ...(event.proposals ?? []).filter(
                (proposal: { status: string }) => proposal.status === "pending",
              ),
            );
        };
        while (true) {
          const { done, value } = await reader.read();
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) await consume(line);
          if (done) break;
        }
        await consume(buffer);
        session.runId = "";
        this.save(id, session, active.key);
        if (!this.admitted(id, active)) return;
        await this.send(
          id,
          failure
            ? `任务结束 ${failure}${answer ? `\n${answer}` : ""}`
            : answer || "已完成。",
          this.menu(this.config()!),
        );
        for (const proposal of proposals)
          await this.send(
            id,
            `待确认操作\n${proposal.summary ?? proposal.path}`,
            {
              inline_keyboard: [
                [
                  {
                    text: "查看操作并确认",
                    callback_data: `proposal:${proposal.id}`,
                  },
                  { text: "拒绝", callback_data: `reject:${proposal.id}` },
                ],
              ],
            },
          );
      } else {
        const profile = pickProfile(
          readProfiles(this.deps.db, this.deps.secret),
          activeProfileId(this.deps.db),
          session.profileId,
        );
        if (!profile) throw new WorkspaceError(409, "ai_not_configured");
        const limits = resolveModelLimits(profile);
        const system =
          "你是 yaws 的 AI 助手。使用用户的语言回答。当前是普通聊天模式，用户可从菜单选择服务器进行运维对话。";
        const rawMessages: Array<{ role: "user" | "assistant"; content: string }> = [
          ...session.messages,
          { role: "user" as const, content: prompt },
        ];
        const acquired = aiRuns.acquire(
          `telegram:${user.id}:${id}`,
          String(user.id),
        );
        if (!acquired.ok) throw new WorkspaceError(429, "ai_busy");
        let turn: ModelTurn;
        try {
          const runSignal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(10 * 60_000),
          ]);
          const ratios = [0.85, 0.62, 0.42];
          let lastErr: unknown;
          for (let attempt = 0; attempt < ratios.length; attempt++) {
            const ratio = ratios[attempt];
            let body: Record<string, unknown>;
            if (profile.protocol === "responses") {
              const items: Array<Record<string, unknown>> = rawMessages.map((m) => ({
                role: m.role,
                content: m.content,
              }));
              compactResponsesInput(items, {
                systemPrompt: system,
                inputBudget: limits.inputBudget,
                fixedOverheadTokens: 0,
                targetRatio: ratio,
              });
              body = {
                model: profile.model,
                instructions: system,
                input: items,
                tools: [],
                store: false,
                ...(profile.reasoning
                  ? { reasoning: { effort: profile.reasoning } }
                  : {}),
                ...(profile.speed ? { service_tier: profile.speed } : {}),
              };
            } else {
              const chatMsgs: Array<Record<string, unknown>> = [
                { role: "system", content: system },
                ...rawMessages.map((m) => ({ role: m.role, content: m.content })),
              ];
              compactChatMessages(chatMsgs, {
                inputBudget: limits.inputBudget,
                fixedOverheadTokens: 0,
                targetRatio: ratio,
              });
              body = {
                model: profile.model,
                messages: chatMsgs,
                tools: [],
                ...(profile.reasoning
                  ? { reasoning_effort: profile.reasoning }
                  : {}),
                ...(profile.speed ? { service_tier: profile.speed } : {}),
              };
            }
            try {
              turn = await this.deps.stream(profile, body, runSignal, () => {});
              lastErr = undefined;
              break;
            } catch (err) {
              lastErr = err;
              const overflow =
                (err instanceof WorkspaceError &&
                  (err.message === "ai_context_overflow" ||
                    err.message === "ai_context_limit")) ||
                isContextOverflowError(
                  err instanceof WorkspaceError ? err.status : 0,
                  err instanceof Error ? err.message : String(err),
                );
              if (!overflow || attempt >= ratios.length - 1) throw err;
            }
          }
          if (lastErr) throw lastErr;
        } finally {
          acquired.slot.release();
        }
        if (controller.signal.aborted || !this.admitted(id, active)) return;
        const maxStoredTokens = Math.min(24_000, Math.floor(limits.inputBudget * 0.5));
        const storedReply = clipHeadTail(turn!.content, 16_000, 0.65);
        session.messages = [
          ...rawMessages.map((m) => ({
            role: m.role,
            content: clipHeadTail(m.content, 12_000, 0.65),
          })),
          { role: "assistant" as const, content: storedReply },
        ].slice(-20);
        while (
          session.messages.length > 2 &&
          session.messages.reduce(
            (size, message) => size + estimateTokens(message.content),
            0,
          ) > maxStoredTokens
        ) {
          session.messages.splice(0, 2);
        }
        this.save(id, session, active.key);
        await this.send(id, turn!.content, this.menu(this.config()!));
      }
    } catch (error) {
      if (!this.admitted(id, active)) return;
      const code = controller.signal.aborted
        ? "任务已停止。"
        : error instanceof WorkspaceError
          ? error.message
          : "AI 请求失败，请检查 yaws 模型配置与网络。";
      await this.send(id, code);
    }
  }
  private async proposal(id: string, command: string, user: JwtUser) {
    const [action, proposalId] = command.split(":");
    if (!/^[a-f0-9-]{36}$/.test(proposalId)) throw new Error("操作无效。");
    const session = this.session(id, this.config()!);
    const proposal = this.deps.db
      .prepare(
        `SELECT p.*,r.machine_id as primary_machine,m.name as host_name FROM ai_proposals p JOIN ai_runs r ON r.id=p.run_id
      LEFT JOIN machines m ON m.id=CASE WHEN p.machine_id>0 THEN p.machine_id ELSE r.machine_id END
      WHERE p.id=? AND r.user_id=? AND r.conversation_id=?`,
      )
      .get(proposalId, user.id, session.conversationId) as
      | {
          id: string;
          kind: string;
          path: string;
          before_text: string;
          after_text: string;
          status: string;
          primary_machine: number;
          host_name: string | null;
        }
      | undefined;
    if (!proposal || proposal.status !== "pending")
      throw new Error("操作已处理或不存在。");
    if (action === "proposal") {
      const before = decryptText(proposal.before_text, this.deps.secret);
      const after = decryptText(proposal.after_text, this.deps.secret);
      const detail =
        proposal.kind === "command"
          ? `执行命令\n目录 ${proposal.path}\n${after}`
          : `修改文件 ${proposal.path}\n修改前\n${before}\n修改后\n${after}`;
      if (detail.length > 12000) {
        await this.send(
          id,
          "操作内容较长，请在 yaws 网页对话中查看完整内容并审批。",
        );
        return;
      }
      await this.send(
        id,
        `服务器 ${proposal.host_name ?? `#${proposal.primary_machine}`}\n${detail}`,
        {
          inline_keyboard: [
            [
              { text: "确认执行", callback_data: `apply:${proposalId}` },
              { text: "拒绝", callback_data: `reject:${proposalId}` },
            ],
          ],
        },
      );
      const seen = this.reviewed.get(id) ?? new Set<string>();
      if (seen.size >= 100) seen.delete(seen.values().next().value!);
      seen.add(proposalId);
      this.reviewed.set(id, seen);
      return;
    }
    if (action === "apply" && !this.reviewed.get(id)?.has(proposalId))
      throw new Error("请先查看完整操作内容，再点击确认。");
    const response = await this.deps.request(
      user,
      `/machines/${proposal.primary_machine}/proposals/${proposalId}/${action}`,
      { confirm: true },
    );
    const result = (await response.json()) as {
      error?: string;
      result?: unknown;
    };
    if (!response.ok)
      throw new WorkspaceError(
        response.status,
        result.error ?? "proposal_failed",
      );
    this.reviewed.get(id)?.delete(proposalId);
    await this.send(
      id,
      action === "apply"
        ? `已执行\n${JSON.stringify(result.result ?? {})}`
        : "已拒绝该操作。",
    );
  }
}

export function splitTelegramText(text: string): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 3900) {
    let end = 3900;
    const code = remaining.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
    chunks.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  chunks.push(remaining);
  return chunks;
}
