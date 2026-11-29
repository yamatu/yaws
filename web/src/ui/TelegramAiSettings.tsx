import { useEffect, useState } from "react";
import { apiFetch } from "./api";
import { workspaceError } from "./workspaceErrors";

type Command = { command: string; label: string; prompt: string };
type Settings = {
  enabled?: boolean;
  allowedUserIds?: string[];
  root?: string;
  commands?: Command[];
  configured: boolean;
  running: boolean;
  botName: string;
  error: string;
  defaults: { root: string; commands: Command[] };
};

export function TelegramAiSettings() {
  const [enabled, setEnabled] = useState(false);
  const [users, setUsers] = useState("");
  const [root, setRoot] = useState("/");
  const [commands, setCommands] = useState<Command[]>([]);
  const [status, setStatus] = useState<Settings>();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let alive = true;
    void apiFetch<Settings>("/api/admin/telegram/ai/settings")
      .then((data) => {
        if (!alive) return;
        setStatus(data);
        setEnabled(data.enabled ?? false);
        setUsers(data.allowedUserIds?.join("\n") ?? "");
        setRoot(data.root ?? data.defaults.root);
        setCommands(data.commands ?? data.defaults.commands);
      })
      .catch((error) => {
        if (alive) setError(workspaceError(error));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  async function refresh() {
    setError("");
    try {
      setStatus(await apiFetch<Settings>("/api/admin/telegram/ai/settings"));
    } catch (error) {
      setError(workspaceError(error));
    }
  }

  async function save() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await apiFetch("/api/admin/telegram/ai/settings", {
        method: "PUT",
        body: JSON.stringify({
          enabled,
          allowedUserIds: users.split(/[\s,，]+/).filter(Boolean),
          root,
          commands,
        }),
      });
      const data = await apiFetch<Settings>("/api/admin/telegram/ai/settings");
      setStatus(data);
      setNotice(
        enabled
          ? "已保存。Bot 会自动连接 Telegram，发送 /start 打开菜单。"
          : "已关闭 Telegram AI。",
      );
    } catch (error) {
      setError(workspaceError(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="yaws-card p-5">
      <h2 className="mb-2 text-lg font-extrabold tracking-wide">
        Telegram AI 对话
      </h2>
      <p className="mb-4 text-sm text-white/50">
        使用上方保存的 Bot Token。允许的 Telegram
        用户可在私聊中选择服务器、模型并与 AI
        对话，点击菜单执行快捷指令。服务器操作使用保存本配置的 yaws
        管理员身份，对话记录可在网页端继续查看。
      </p>
      <p className="mb-4 text-xs text-white/40">
        服务通过长轮询接收消息，主控需要能访问 api.telegram.org。同一个 Bot
        交给当前 yaws 实例接收消息。通知开关和通知 Chat ID 独立于 AI 对话设置。
      </p>
      <div className="mb-3 flex items-center gap-3 text-sm">
        <span>
          {status?.botName ? `Bot @${status.botName}` : "Bot"} ·{" "}
          {status?.running ? "正在轮询" : "等待连接"}
        </span>
        <button
          type="button"
          className="yaws-btn"
          onClick={() => void refresh()}
        >
          刷新连接状态
        </button>
      </div>
      {status?.error && <p className="mb-3 yaws-alert-error">{status.error}</p>}
      {error && (
        <p role="alert" className="mb-3 yaws-alert-error">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mb-3 yaws-alert-success">
          {notice}
        </p>
      )}
      <fieldset disabled={loading || saving} className="grid gap-4">
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          启用 Telegram AI 对话
        </label>
        <label className="grid gap-1.5 text-sm">
          允许的 Telegram 用户 ID
          <textarea
            className="yaws-input"
            rows={3}
            value={users}
            onChange={(event) => setUsers(event.target.value)}
            placeholder="每行一个数字用户 ID，例如 123456789"
          />
          <span className="text-xs text-white/40">
            填写 Telegram 数字用户 ID，可通过 @userinfobot
            查询。每个用户拥有独立会话。修改 yaws 管理员密码后需重新保存此设置。
          </span>
        </label>
        <label className="grid gap-1.5 text-sm">
          服务器默认工作目录
          <input
            className="yaws-input"
            value={root}
            onChange={(event) => setRoot(event.target.value)}
            placeholder="/srv/app"
          />
          <span className="text-xs text-white/40">
            Bot 中可用 /root /srv/app
            更改当前目录。只读命令自动执行，其它服务器变更在查看操作内容后点击确认。
          </span>
        </label>
        <div className="grid gap-3">
          <h3 className="font-semibold">快捷指令</h3>
          {commands.map((command, index) => (
            <div key={index} className="yaws-panel grid gap-2 p-3">
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="grid gap-1 text-xs">
                  指令名
                  <input
                    className="yaws-input"
                    value={command.command}
                    placeholder="health"
                    onChange={(event) =>
                      setCommands((items) =>
                        items.map((item, position) =>
                          position === index
                            ? { ...item, command: event.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>
                <label className="grid gap-1 text-xs">
                  按钮文字
                  <input
                    className="yaws-input"
                    value={command.label}
                    placeholder="服务器巡检"
                    onChange={(event) =>
                      setCommands((items) =>
                        items.map((item, position) =>
                          position === index
                            ? { ...item, label: event.target.value }
                            : item,
                        ),
                      )
                    }
                  />
                </label>
              </div>
              <label className="grid gap-1 text-xs">
                发送给 AI 的指令
                <textarea
                  className="yaws-input"
                  rows={2}
                  value={command.prompt}
                  onChange={(event) =>
                    setCommands((items) =>
                      items.map((item, position) =>
                        position === index
                          ? { ...item, prompt: event.target.value }
                          : item,
                      ),
                    )
                  }
                />
              </label>
              <button
                type="button"
                className="yaws-btn justify-self-end"
                onClick={() =>
                  setCommands((items) =>
                    items.filter((_, position) => position !== index),
                  )
                }
              >
                删除指令
              </button>
            </div>
          ))}
          <p className="text-xs text-white/40">
            最多 20
            条，指令名使用小写英文字母、数字和下划线，以字母开头。保存后同步
            Telegram 的 / 指令菜单和聊天按钮。
          </p>
          <button
            type="button"
            className="yaws-btn justify-self-start"
            disabled={commands.length >= 20}
            onClick={() =>
              setCommands((items) => [
                ...items,
                { command: "", label: "", prompt: "" },
              ])
            }
          >
            添加快捷指令
          </button>
        </div>
        <button
          type="button"
          className="yaws-btn-primary justify-self-end"
          onClick={() => void save()}
        >
          {saving ? "保存中…" : "保存 Telegram AI 设置"}
        </button>
      </fieldset>
    </section>
  );
}
