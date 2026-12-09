import { useEffect, useState } from "react";
import {
  Plus,
  Play,
  Pencil,
  Trash2,
  CornerDownLeft,
  Save,
  ChevronDown,
  ChevronRight,
  Globe,
} from "lucide-react";
import { apiFetch, type Machine } from "./api";
import { workspaceError } from "./workspaceErrors";
import { ServerStatsPanel } from "./ServerStatsPanel";
import { InternalHosts } from "./InternalHosts";
type Shortcut = { id: number; name: string; command: string; global?: boolean };

const OPEN_KEY = "yaws.shortcuts.open";

/** Remember the collapsed state so a deliberate choice survives a reload. */
function storedOpen(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function SshShortcuts({
  machineId,
  connected,
  trusted,
  statsActive = true,
  machines,
  onMachinesChanged,
  send,
  onOpen,
}: {
  machineId: number;
  connected: boolean;
  trusted: boolean;
  /** Pauses 15s SSH stats polling when this tab or sidebar is not visible. */
  statsActive?: boolean;
  machines?: Machine[];
  onMachinesChanged?: () => void;
  send: (command: string) => void;
  /** Opens another machine's terminal (used by the internal-host list). */
  onOpen?: (machineId: number) => void;
}) {
  const base = `/api/machines/${machineId}/workspace/shortcuts`;
  const [items, setItems] = useState<Shortcut[]>([]),
    [globalItems, setGlobalItems] = useState<Shortcut[]>([]),
    [edit, setEdit] = useState<(Partial<Shortcut> & { isGlobal?: boolean }) | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    // Collapsed by default: the sidebar is narrow and the resource panel below it
    // deserves the space until the user asks for the command list.
    [open, setOpen] = useState(storedOpen);
  const listId = `shortcut-list-${machineId}`;
  const toggle = (next: boolean) => {
    setOpen(next);
    try {
      window.localStorage.setItem(OPEN_KEY, next ? "1" : "0");
    } catch {
      /* private mode: the choice is simply not remembered */
    }
  };
  useEffect(() => {
    const ac = new AbortController();
    void apiFetch<{ shortcuts: Shortcut[] }>(base, { signal: ac.signal })
      .then((r) => setItems(r.shortcuts))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setError(workspaceError(e));
      });
    void apiFetch<{ shortcuts: Shortcut[] }>("/api/bastion/shortcuts", { signal: ac.signal })
      .then((r) => setGlobalItems(r.shortcuts.map((s) => ({ ...s, global: true }))))
      .catch(() => {});
    return () => ac.abort();
  }, [base]);
  async function save() {
    if (!edit) return;
    setBusy(true);
    setError("");
    try {
      if (edit.isGlobal) {
        await apiFetch("/api/bastion/shortcuts", {
          method: "POST",
          body: JSON.stringify({ name: edit.name, command: edit.command }),
        });
        const r = await apiFetch<{ shortcuts: Shortcut[] }>("/api/bastion/shortcuts");
        setGlobalItems(r.shortcuts.map((s) => ({ ...s, global: true })));
      } else {
        await apiFetch(edit.id ? `${base}/${edit.id}` : base, {
          method: edit.id ? "PUT" : "POST",
          body: JSON.stringify({ name: edit.name, command: edit.command }),
        });
        const r = await apiFetch<{ shortcuts: Shortcut[] }>(base);
        setItems(r.shortcuts);
      }
      setEdit(null);
      toggle(true);
    } catch (e) {
      setError(workspaceError(e));
    } finally {
      setBusy(false);
    }
  }
  async function remove(item: Shortcut) {
    setError("");
    try {
      if (item.global) {
        await apiFetch(`/api/bastion/shortcuts/${item.id}`, { method: "DELETE" });
        setGlobalItems((v) => v.filter((i) => i.id !== item.id));
      } else {
        await apiFetch(`${base}/${item.id}`, { method: "DELETE" });
        setItems((v) => v.filter((i) => i.id !== item.id));
      }
    } catch (e) {
      setError(workspaceError(e));
    }
  }
  const allItems = [...items, ...globalItems];
  return (
    <aside className="shortcut-panel">
      <div className="workspace-toolbar">
        <button
          type="button"
          className="shortcut-toggle"
          aria-expanded={open}
          aria-controls={listId}
          title={open ? "收起快捷指令" : "展开快捷指令"}
          onClick={() => toggle(!open)}
        >
          {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span className="flex-1 text-sm font-semibold">快捷指令</span>
          {allItems.length > 0 && (
            <span className="shortcut-count" title={`已保存 ${allItems.length} 条`}>
              {allItems.length}
            </span>
          )}
        </button>
        <button
          className="icon-btn"
          title="添加指令"
          aria-label="添加指令"
          onClick={() => {
            toggle(true);
            setEdit({ name: "", command: "", isGlobal: false });
          }}
        >
          <Plus size={17} />
        </button>
      </div>
      {error && (
        <div role="alert" className="yaws-alert-error">
          {error}
        </div>
      )}
      <div id={listId} hidden={!open} className="shortcut-body">
        {open && edit && (
          <form
            className="shortcut-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <input
              className="yaws-input"
              aria-label="指令名称"
              placeholder="名称"
              required
              value={edit.name ?? ""}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            />
            <textarea
              className="yaws-input font-mono"
              aria-label="指令内容"
              placeholder="命令"
              rows={5}
              required
              value={edit.command ?? ""}
              onChange={(e) => setEdit({ ...edit, command: e.target.value })}
            />
            {!edit.id ? (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-white/60">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-sky-500"
                  checked={!!edit.isGlobal}
                  onChange={(e) => setEdit({ ...edit, isGlobal: e.target.checked })}
                />
                <span>保存为所有主机通用的全局指令</span>
              </label>
            ) : null}
            <div className="flex gap-2">
              <button className="yaws-btn-primary tool-text" disabled={busy}>
                <Save size={15} />
                保存
              </button>
              <button
                type="button"
                className="yaws-btn"
                onClick={() => setEdit(null)}
              >
                取消
              </button>
            </div>
          </form>
        )}
        {open && allItems.length === 0 && !edit && (
          <p className="shortcut-empty">
            还没有快捷指令，点右上角 + 添加一条，之后可一键插入或执行。
          </p>
        )}
        {open &&
          allItems.map((item) => (
            <div className="shortcut-item" key={`${item.global ? "g" : "m"}-${item.id}`}>
              <div className="flex items-center gap-1.5">
                <strong>{item.name}</strong>
                {item.global ? (
                  <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">
                    <Globe size={10} />
                    全局
                  </span>
                ) : null}
              </div>
              <pre>{item.command}</pre>
              <div className="flex gap-1">
                <button
                  className="icon-btn"
                  title="插入终端"
                  aria-label={`插入 ${item.name}`}
                  disabled={!connected}
                  onClick={() => send(item.command)}
                >
                  <CornerDownLeft size={15} />
                </button>
                <button
                  className="icon-btn"
                  title="执行指令"
                  aria-label={`执行 ${item.name}`}
                  disabled={!connected}
                  onClick={() => {
                    if (window.confirm(`在当前机器执行？\n${item.command}`))
                      send(item.command + "\r");
                  }}
                >
                  <Play size={15} />
                </button>
                {!item.global ? (
                  <button
                    className="icon-btn"
                    title="编辑指令"
                    aria-label={`编辑 ${item.name}`}
                    onClick={() => setEdit(item)}
                  >
                    <Pencil size={15} />
                  </button>
                ) : null}
                <button
                  className="icon-btn"
                  title="删除指令"
                  aria-label={`删除 ${item.name}`}
                  onClick={() => void remove(item)}
                >
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
      </div>
      <InternalHosts
        machineId={machineId}
        machines={machines}
        onMachinesChanged={onMachinesChanged}
        onOpen={(target) => onOpen?.(target)}
      />
      <ServerStatsPanel machineId={machineId} enabled={trusted && statsActive} />
    </aside>
  );
}
