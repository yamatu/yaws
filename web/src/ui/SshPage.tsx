import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Plus, Search, TerminalSquare, X } from "lucide-react";
import { apiFetch, type Machine } from "./api";
import { useDocumentTitle } from "./documentTitle";
import { sshTarget } from "./format";
import { MachineWorkspace, type SshStatus } from "./MachineWorkspace";
import {
  MAX_SESSIONS,
  SESSIONS_KEY,
  addSession,
  closeSession,
  ensureSession,
  nextActiveSession,
  parseSessions,
  sessionRoom,
} from "./sshSessions";
import { viaLabel } from "./sshVia";

function storedSessions(): number[] {
  try {
    return parseSessions(localStorage.getItem(SESSIONS_KEY));
  } catch {
    return [];
  }
}

function rememberSessions(ids: number[]) {
  try {
    localStorage.setItem(SESSIONS_KEY, JSON.stringify(ids));
  } catch {
    // private mode: the open terminals are simply not remembered
  }
}

/** A machine can host a terminal once the SSH credentials are saved. */
function sshReady(machine: Machine): boolean {
  return (
    !!machine.sshHost &&
    !!machine.sshUser &&
    (machine.sshAuthType === "key" ? !!machine.sshHasKey : !!machine.sshHasPassword)
  );
}

function statusDot(status: SshStatus | undefined) {
  return status === "connected"
    ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.5)]"
    : status === "connecting"
      ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.5)]"
      : "bg-white/20";
}

/**
 * The SSH workspace drives several servers at once: every open terminal is a
 * session of its own, the strip above the workspace switches between them and
 * the open set is remembered per browser. Remembered background tabs stay lazy
 * until selected so reopening a workspace never fires a simultaneous multi-hop
 * SSH storm against bastion hosts.
 */
export function SshPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const machineId = Number(id);
  const isBadId = !Number.isInteger(machineId) || machineId <= 0;

  const [ids, setIds] = useState<number[]>(storedSessions);
  const [activated, setActivated] = useState<Set<number>>(() =>
    !isBadId ? new Set([machineId]) : new Set(),
  );
  const [machines, setMachines] = useState<Machine[]>([]);
  const [statuses, setStatuses] = useState<Record<number, SshStatus>>({});
  const [picker, setPicker] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");

  const machineMap = useMemo(
    () => new Map(machines.map((m) => [m.id, m])),
    [machines],
  );

  const labelFor = useCallback(
    (value: number) =>
      machineMap.get(value)?.name ?? (machines.length ? `#${value}` : "SSH"),
    [machineMap, machines.length],
  );

  // The browser tab names the server that is connected.
  useDocumentTitle(isBadId ? "SSH" : labelFor(machineId));

  const activeMachineIdRef = useRef(machineId);
  activeMachineIdRef.current = machineId;

  const reloadMachines = useCallback(() => {
    void apiFetch<{ machines: Machine[] }>("/api/machines")
      .then((r) => {
        setMachines(r.machines);
        const existing = new Set(r.machines.map((m) => m.id));
        const activeId = activeMachineIdRef.current;
        // Prune deleted zombie tabs while preserving the active URL machineId.
        setIds((old) => {
          const pruned = old.filter((v) => v === activeId || existing.has(v));
          return pruned.length === old.length ? old : pruned;
        });
      })
      .catch(() => {
        // The workspace still works from the remembered session list.
      });
  }, []);

  useEffect(() => {
    reloadMachines();
  }, [reloadMachines]);

  useEffect(() => {
    rememberSessions(ids);
  }, [ids]);

  // The machine in the address bar is always open and activated immediately.
  useEffect(() => {
    if (isBadId) return;
    setIds((old) => {
      const next = ensureSession(old, machineId);
      return next.length === old.length ? old : next;
    });
    setActivated((prev) => {
      if (prev.has(machineId)) return prev;
      const next = new Set(prev);
      next.add(machineId);
      return next;
    });
  }, [isBadId, machineId]);

  // Ctrl+K / Cmd+K quick host switcher inside the SSH workspace.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setQuery("");
        setPicker((v) => !v);
      } else if (e.key === "Escape" && picker) {
        setPicker(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [picker]);

  const open = useCallback(
    (value: number, activate = true) => {
      const next = addSession(ids, value);
      if (next.length === ids.length && !ids.includes(value)) {
        setError(`最多同时打开 ${MAX_SESSIONS} 个终端，请先关闭不用的终端`);
        return false;
      }
      setError("");
      if (next.length !== ids.length) setIds(next);
      setActivated((prev) => {
        if (prev.has(value)) return prev;
        const copy = new Set(prev);
        copy.add(value);
        return copy;
      });
      if (activate) navigate(`/app/machines/${value}/ssh`, { replace: true });
      return true;
    },
    [ids, navigate],
  );

  const close = (value: number) => {
    const next = closeSession(ids, value);
    setIds(next);
    if (value !== machineId) return;
    const target = nextActiveSession(ids, value, machineId);
    if (target) navigate(`/app/machines/${target}/ssh`, { replace: true });
    else navigate("/app/bastion", { replace: true });
  };

  const closeOthers = () => {
    setIds([machineId]);
    setActivated(new Set([machineId]));
  };

  const room = sessionRoom(ids);
  const filtered = useMemo(() => {
    const text = query.trim().toLowerCase();
    return machines.filter((m) =>
      text
        ? `${m.id} ${m.name} ${m.groupName} ${m.sshHost} ${viaLabel(machines, m.id)}`
            .toLowerCase()
            .includes(text)
        : true,
    );
  }, [machines, query]);
  const closed = filtered.filter((m) => sshReady(m) && !ids.includes(m.id));
  const onStatus = useCallback((value: number, status: SshStatus) => {
    setStatuses((old) =>
      old[value] === status ? old : { ...old, [value]: status },
    );
  }, []);

  function openAll() {
    let next = ids;
    let added = 0;
    const newlyOpened: number[] = [];
    for (const machine of closed) {
      const grown = addSession(next, machine.id);
      if (grown.length === next.length) break;
      next = grown;
      newlyOpened.push(machine.id);
      added += 1;
    }
    if (!added) {
      setError(`最多同时打开 ${MAX_SESSIONS} 个终端，请先关闭不用的终端`);
      return;
    }
    setIds(next);
    setActivated((prev) => {
      const copy = new Set(prev);
      for (const openedId of newlyOpened) copy.add(openedId);
      return copy;
    });
    setPicker(false);
    const skipped = closed.length - added;
    setError(
      skipped
        ? `已打开 ${added} 台，还有 ${skipped} 台没打开：最多同时打开 ${MAX_SESSIONS} 个终端，请先关闭不用的终端`
        : "",
    );
    const first = next[ids.length];
    if (first) navigate(`/app/machines/${first}/ssh`, { replace: true });
  }

  if (isBadId) {
    return <div className="yaws-card p-4">bad machine id</div>;
  }

  return (
    <div className="ssh-multi">
      <div className="ssh-session-bar">
        <div className="ssh-session-list" role="tablist" aria-label="终端会话">
          {ids.map((value) => {
            const relay = viaLabel(machines, value);
            return (
              <div
                key={value}
                className={`ssh-session${value === machineId ? " active" : ""}`}
              >
                <button
                  role="tab"
                  aria-selected={value === machineId}
                  className="ssh-session-name"
                  title={
                    relay
                      ? `切换到 ${labelFor(value)}（${relay}）`
                      : `切换到 ${labelFor(value)}`
                  }
                  onClick={() => {
                    if (value !== machineId)
                      navigate(`/app/machines/${value}/ssh`, { replace: true });
                  }}
                >
                  <span
                    className={`inline-block h-1.5 w-1.5 flex-none rounded-full ${statusDot(
                      statuses[value],
                    )}`}
                  />
                  <span className="truncate">{labelFor(value)}</span>
                  {relay ? (
                    <span className="ml-1 flex-none rounded bg-sky-500/15 px-1 text-[10px] text-sky-300">
                      中转
                    </span>
                  ) : null}
                </button>
                <button
                  className="ssh-session-close"
                  aria-label={`关闭 ${labelFor(value)} 的终端`}
                  title="关闭这个终端"
                  onClick={() => close(value)}
                >
                  <X size={13} />
                </button>
              </div>
            );
          })}
          <button
            className="ssh-session-add"
            aria-label="打开其他服务器的终端"
            title="打开或切换服务器（Ctrl+K）"
            aria-haspopup="dialog"
            onClick={() => {
              setQuery("");
              setPicker(true);
            }}
          >
            <Plus size={15} />
          </button>
        </div>
        {ids.length > 1 ? (
          <button
            type="button"
            className="mr-2 text-xs text-white/45 hover:text-white/80"
            title="仅保留当前终端标签"
            onClick={closeOthers}
          >
            关闭其他
          </button>
        ) : null}
        <span className="ssh-session-count">
          {ids.length}/{MAX_SESSIONS} 个终端
        </span>
      </div>

      {error ? (
        <div className="mx-4 mt-3 yaws-alert-error" role="alert">
          {error}
        </div>
      ) : null}

      {picker ? (
        <>
          <div
            className="ssh-picker-backdrop"
            aria-hidden="true"
            onClick={() => setPicker(false)}
          />
          <div className="ssh-picker" role="dialog" aria-label="选择服务器">
            <div className="workspace-toolbar">
              <TerminalSquare size={16} />
              <strong className="flex-1 min-w-0 truncate text-sm">
                打开或切换终端
              </strong>
              <span className="text-xs text-white/40">
                还能打开 {Math.max(0, room)} 个
              </span>
              <button
                className="icon-btn"
                aria-label="关闭选择面板"
                onClick={() => setPicker(false)}
              >
                <X size={17} />
              </button>
            </div>
            <label className="ssh-picker-search">
              <Search size={15} />
              <input
                className="yaws-input"
                autoFocus
                aria-label="搜索服务器"
                placeholder="搜索主机名称、分组、地址或中转（Ctrl+K）"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <div className="ssh-picker-list">
              {filtered.map((machine) => {
                const already = ids.includes(machine.id);
                const ready = sshReady(machine);
                const relay = viaLabel(machines, machine.id);
                return (
                  <button
                    key={machine.id}
                    className="ssh-picker-item"
                    disabled={!already && (!ready || room <= 0)}
                    onClick={() => {
                      if (already) {
                        navigate(`/app/machines/${machine.id}/ssh`, {
                          replace: true,
                        });
                        setPicker(false);
                      } else if (open(machine.id)) {
                        setPicker(false);
                      }
                    }}
                  >
                    <span
                      className={`inline-block h-1.5 w-1.5 flex-none rounded-full ${
                        ready
                          ? machine.sshTrusted
                            ? "bg-emerald-400"
                            : "bg-amber-400"
                          : "bg-white/20"
                      }`}
                    />
                    <span className="min-w-0 flex-1 truncate">
                      {machine.name}
                      {relay ? (
                        <span className="ml-1.5 text-[11px] text-sky-300/80">
                          ({relay})
                        </span>
                      ) : null}
                    </span>
                    <span className="ssh-picker-host">
                      {machine.sshHost
                        ? sshTarget(
                            machine.sshUser || "—",
                            machine.sshHost,
                            machine.sshPort ?? 22,
                          )
                        : "未配置"}
                    </span>
                    <span className="ssh-picker-tag">
                      {already
                        ? "已打开"
                        : !ready
                          ? "未配置 SSH"
                          : room <= 0
                            ? "已达上限"
                            : "打开"}
                    </span>
                  </button>
                );
              })}
              {!filtered.length ? (
                <div className="ssh-picker-empty">没有匹配的服务器</div>
              ) : null}
            </div>
            <div className="ssh-picker-foot">
              <button
                className="yaws-btn tool-text"
                disabled={!closed.length || room <= 0}
                onClick={openAll}
              >
                <Plus size={15} />
                打开全部可连接的服务器（{closed.length}）
              </button>
              {room <= 0 ? (
                <span className="text-xs text-amber-300">
                  已达上限，请先关闭不用的终端
                </span>
              ) : null}
            </div>
          </div>
        </>
      ) : null}

      <div className="ssh-multi-body">
        {ids.map((value) => (
          <MachineWorkspace
            key={value}
            machineId={value}
            machine={machineMap.get(value)}
            machines={machines}
            onMachinesChanged={reloadMachines}
            label={labelFor(value)}
            active={value === machineId}
            shouldConnect={activated.has(value)}
            onStatus={onStatus}
            hidden={value !== machineId}
          />
        ))}
      </div>
    </div>
  );
}
