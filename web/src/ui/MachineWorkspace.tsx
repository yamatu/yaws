import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { apiFetch, type Machine } from "./api";
import { getToken } from "./auth";
import { sshTarget } from "./format";
import { viaChain, viaLabel } from "./sshVia";
import {
  ArrowLeft,
  RotateCw,
  Unplug,
  TerminalSquare,
  Folder,
  Sparkles,
  ShieldCheck,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Keyboard,
} from "lucide-react";
import { SshShortcuts } from "./SshShortcuts";
import { MobileKeyBar } from "./MobileKeyBar";
import {
  applyMods,
  defaultKeyBarVisible,
  modsActive,
  NO_MODS,
  sendKey,
  type KeyButton,
  type Mods,
} from "./terminalKeys";
import { SplitHandle } from "./SplitHandle";
import { SPLIT_DEFAULT, storedSplit } from "./splitter";
import { workspaceError } from "./workspaceErrors";
import { storedTab, tabKey, type WorkspaceTab } from "./workspaceMemory";
import {
  connectTimeoutMs,
  decideSocketClose,
  detachAndClose,
  remainingConnectMs,
} from "./sshSocket";
const Files = lazy(() =>
  import("./FileWorkspace").then((m) => ({ default: m.FileWorkspace })),
);
const AI = lazy(() => import("./AiChat").then((m) => ({ default: m.AiChat })));
const AiDock = lazy(() =>
  import("./AiChatDock").then((m) => ({ default: m.AiChatDock })),
);

export const SPLIT_STORAGE = "yaws.workspace.split";
const KEY_BAR_STORAGE = "yaws.terminal.keys";

export type SshStatus = "idle" | "connecting" | "connected" | "closed";

/** Which tab of the SSH workspace was last open on this machine. */
function storedTabFor(machineId: number): WorkspaceTab {
  try {
    return storedTab(localStorage.getItem(tabKey(machineId)));
  } catch {
    return "terminal";
  }
}

function rememberTab(machineId: number, tab: WorkspaceTab) {
  try {
    localStorage.setItem(tabKey(machineId), tab);
  } catch {
    // private mode
  }
}

function storedSplitMain(): number {
  try {
    return storedSplit(localStorage.getItem(SPLIT_STORAGE), SPLIT_DEFAULT);
  } catch {
    return SPLIT_DEFAULT;
  }
}

function storedKeyBar(): boolean {
  try {
    return defaultKeyBarVisible(
      window.matchMedia?.("(pointer: coarse)").matches ?? false,
      window.innerWidth,
      window.localStorage.getItem(KEY_BAR_STORAGE),
    );
  } catch {
    return window.innerWidth <= 760;
  }
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function safeCols(cols: number): number {
  return Number.isFinite(cols) ? Math.max(2, Math.min(500, Math.floor(cols))) : 80;
}

function safeRows(rows: number): number {
  return Number.isFinite(rows) ? Math.max(2, Math.min(200, Math.floor(rows))) : 24;
}

/**
 * One machine, one full workspace: terminal, files and assistant. Several of
 * these live side by side inside the multi-terminal page, so every pane keeps
 * its own state and stays connected while another pane is on screen.
 */
export function MachineWorkspace({
  machineId,
  machine,
  machines,
  onMachinesChanged,
  label,
  active,
  shouldConnect = true,
  hidden,
  onStatus,
}: {
  machineId: number;
  machine?: Machine;
  machines?: Machine[];
  onMachinesChanged?: () => void;
  label: string;
  /** Only the active pane is visible and may take the keyboard focus. */
  active: boolean;
  /** Remembered background tabs wait until first activated before connecting. */
  shouldConnect?: boolean;
  /** Background panes stay mounted and connected, but are not rendered. */
  hidden?: boolean;
  onStatus?: (machineId: number, status: SshStatus) => void;
}) {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const requestedTab = active
    ? (searchParams.get("tab") as WorkspaceTab | null)
    : null;
  const initialTab: WorkspaceTab =
    requestedTab === "files" || requestedTab === "ai" || requestedTab === "terminal"
      ? requestedTab
      : storedTabFor(machineId);
  const [error, setError] = useState<string | null>(null);
  const [failedHop, setFailedHop] = useState<{
    hopId: number;
    hopName: string;
    untrusted: boolean;
  } | null>(null);
  const [status, setStatus] = useState<SshStatus>("idle");
  const [termReady, setTermReady] = useState(false);
  const [connectNonce, setConnectNonce] = useState(0);
  const [tab, setTab] = useState<WorkspaceTab>(initialTab);
  const [visited, setVisited] = useState(() => ({
    files: initialTab === "files",
    ai: initialTab === "ai",
  }));
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // While browsing or editing files the SSH session stays visible in a side panel, so
  // commands can be run next to the file that is being worked on.
  const [dockTerminal, setDockTerminal] = useState(true);
  const [split, setSplitState] = useState(storedSplitMain);
  const setSplit = useCallback((percent: number) => {
    setSplitState(percent);
    try {
      localStorage.setItem(SPLIT_STORAGE, String(percent));
    } catch {
      // private mode
    }
  }, []);
  const [root, setRoot] = useState("/");
  // Escape/Tab/arrows do not exist on a touch keyboard, so the terminal can show a key bar.
  const [keyBar, setKeyBar] = useState(storedKeyBar);
  // The assistant is an add-on: it can float over the terminal or the file editor.
  const [chatDock, setChatDock] = useState(false);
  const [mods, setMods] = useState<Mods>(NO_MODS);
  // The terminal data handler lives inside an effect, so it reads the modifiers from a ref.
  const modsRef = useRef<Mods>(NO_MODS);
  const [notice, setNotice] = useState("");
  const [trusted, setTrusted] = useState(false);
  // Until the host key has been checked, the machine is not *known* to be
  // untrusted: rendering the trust prompt before that check made it flash on
  // every open of an already trusted server (and the disappearing button ate
  // real clicks).
  const [keyChecked, setKeyChecked] = useState(false);
  const [hostKey, setHostKey] = useState<{
    targetId: number;
    targetName: string;
    address: string;
    fingerprint: string;
  } | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const abortSocketRef = useRef<(() => void) | null>(null);

  const docked = dockTerminal && trusted && tab !== "terminal";
  const hopCount = useMemo(
    () => (machines ? Math.max(0, viaChain(machines, machineId).length - 1) : machine?.viaMachineId ? 1 : 0),
    [machines, machineId, machine?.viaMachineId],
  );
  const hopCountRef = useRef(hopCount);
  hopCountRef.current = hopCount;
  const relayLabel = useMemo(
    () => (machines ? viaLabel(machines, machineId) : machine?.viaName ? `经由 ${machine.viaName}` : ""),
    [machines, machineId, machine?.viaName],
  );

  const disconnectTerminal = useCallback(() => {
    abortSocketRef.current?.();
    abortSocketRef.current = null;
    setStatus("closed");
  }, []);

  const reconnectTerminal = useCallback(() => {
    abortSocketRef.current?.();
    abortSocketRef.current = null;
    setError(null);
    setFailedHop(null);
    setConnectNonce((n) => n + 1);
  }, []);

  // Sync deep-link ?tab=files / ?tab=ai when navigating from BastionPage.
  useEffect(() => {
    if (!active) return;
    const qp = searchParams.get("tab");
    if (qp === "files" || qp === "ai" || qp === "terminal") {
      setTab(qp);
      rememberTab(machineId, qp);
      if (qp !== "terminal") setVisited((v) => ({ ...v, [qp]: true }));
    }
  }, [active, machineId, searchParams]);

  // The session bar shows at a glance which servers are connected.
  useEffect(() => {
    onStatus?.(machineId, status);
  }, [machineId, onStatus, status]);

  useEffect(() => {
    const ac = new AbortController();
    setTrusted(false);
    setKeyChecked(false);
    void apiFetch<{ address: string; fingerprint: string }>(
      `/api/machines/${machineId}/workspace/host-key`,
      { signal: ac.signal },
    )
      .then((r) => setTrusted(!!r.fingerprint))
      .catch((e: unknown) => {
        if (!ac.signal.aborted) setError(workspaceError(e));
      })
      .finally(() => {
        if (!ac.signal.aborted) setKeyChecked(true);
      });
    return () => ac.abort();
  }, [machineId]);
  async function inspect(targetId = machineId, targetName = label) {
    setTrustBusy(true);
    setError(null);
    setFailedHop(null);
    try {
      const res = await apiFetch<{ address: string; fingerprint: string }>(
        `/api/machines/${targetId}/workspace/host-key/inspect`,
        { method: "POST" },
      );
      setHostKey({
        targetId,
        targetName,
        address: res.address,
        fingerprint: res.fingerprint,
      });
    } catch (e: any) {
      const code = e instanceof Error ? e.message : "";
      if (e?.hopId) {
        setFailedHop({
          hopId: Number(e.hopId),
          hopName: String(e.hopName ?? `#${e.hopId}`),
          untrusted: code === "via_untrusted",
        });
      }
      setError(workspaceError(e));
    } finally {
      setTrustBusy(false);
    }
  }
  async function trust() {
    if (!hostKey) return;
    setTrustBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/machines/${hostKey.targetId}/workspace/host-key`, {
        method: "PUT",
        body: JSON.stringify({
          address: hostKey.address,
          fingerprint: hostKey.fingerprint,
        }),
      });
      const wasRelay = hostKey.targetId !== machineId;
      setHostKey(null);
      setFailedHop(null);
      onMachinesChanged?.();
      if (wasRelay) {
        // Relay is now trusted: if the target itself isn't trusted yet, read its
        // fingerprint right away; otherwise reconnect immediately.
        if (!trusted) {
          void inspect(machineId, label);
        } else {
          setConnectNonce((v) => v + 1);
        }
      } else {
        setTrusted(true);
        setConnectNonce((v) => v + 1);
      }
    } catch (e) {
      setError(workspaceError(e));
    } finally {
      setTrustBusy(false);
    }
  }

  /** Fitting a hidden pane would push bogus window sizes into the remote pty. */
  const fitSafely = () => {
    const el = containerRef.current;
    if (!el || el.clientWidth < 40 || el.clientHeight < 30) return false;
    try {
      fitRef.current?.fit();
      return true;
    } catch {
      return false;
    }
  };

  const sendRaw = (data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        type: "input",
        dataB64: bytesToBase64(new TextEncoder().encode(data)),
      }),
    );
  };
  const clearMods = () => {
    modsRef.current = NO_MODS;
    setMods(NO_MODS);
  };
  const toggleKeyBar = (next: boolean) => {
    setKeyBar(next);
    try {
      window.localStorage.setItem(KEY_BAR_STORAGE, next ? "1" : "0");
    } catch {
      /* private mode: the choice is simply not remembered */
    }
    // The terminal keeps its size until the bar is (un)mounted, so ask xterm to re-fit.
    window.setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
  };
  const pressKey = (key: KeyButton) => {
    sendRaw(sendKey(key, modsRef.current));
    if (modsActive(modsRef.current)) clearMods();
    termRef.current?.focus();
  };
  const pasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) sendRaw(text);
    } catch {
      setNotice("浏览器不允许读取剪贴板，可长按终端手动粘贴");
    }
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    if (termRef.current) return;

    let alive = true;
    (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (!alive) return;

      const fit = new FitAddon();
      const term = new Terminal({
        cursorBlink: true,
        scrollback: 3000,
        fontSize: 14,
        fontFamily:
          'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
        theme: {
          background: "#060810",
          foreground: "#d0dae8",
          cursor: "#d0dae8",
          selectionBackground: "rgba(56, 189, 248, 0.25)",
        },
      });
      term.loadAddon(fit);
      term.open(el);
      fit.fit();

      term.writeln("YAWS WebSSH");

      termRef.current = term;
      fitRef.current = fit;
      setTermReady(true);
    })().catch(() => {
      setError(workspaceError(new Error("terminal_init_failed")));
    });

    return () => {
      alive = false;
      setTermReady(false);
      try {
        termRef.current?.dispose();
      } catch {
        // ignore
      }
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // A terminal that finished connecting in the background must not steal the
  // keyboard from the pane the operator is looking at.
  useEffect(() => {
    if (active && status === "connected") termRef.current?.focus();
  }, [active, status]);

  useEffect(() => {
    if (!trusted || !shouldConnect) return;
    const token = getToken();
    if (!token) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!termReady || !term || !fit) return;

    setError(null);
    setFailedHop(null);
    setStatus("connecting");

    let alive = true;
    let tornDown = false;
    let timeout: number | undefined;
    let retryTimer: number | undefined;

    const clearTimers = () => {
      if (timeout !== undefined) {
        window.clearTimeout(timeout);
        timeout = undefined;
      }
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const sendResize = () => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      ws.send(
        JSON.stringify({
          type: "resize",
          cols: safeCols(term.cols),
          rows: safeRows(term.rows),
        }),
      );
    };

    let resizeRaf = 0;
    const onWindowResize = () => {
      if (resizeRaf) return;
      resizeRaf = window.requestAnimationFrame(() => {
        resizeRaf = 0;
        if (fitSafely()) sendResize();
      });
    };
    const resizeObserver = new ResizeObserver(onWindowResize);
    if (containerRef.current) resizeObserver.observe(containerRef.current);

    const onTermResize = term.onResize(() => sendResize());
    const onTermData = term.onData((s) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      // Sticky Ctrl/Alt from the key bar also apply to the soft keyboard.
      const pending = modsRef.current;
      const data = modsActive(pending) ? applyMods(s, pending) : s;
      if (modsActive(pending)) {
        modsRef.current = NO_MODS;
        setMods(NO_MODS);
      }
      const bytes = new TextEncoder().encode(data);
      ws.send(JSON.stringify({ type: "input", dataB64: bytesToBase64(bytes) }));
    });

    const teardown = () => {
      if (tornDown) return;
      tornDown = true;
      alive = false;
      clearTimers();
      if (resizeRaf) {
        window.cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
      }
      resizeObserver.disconnect();
      try {
        onTermResize.dispose();
        onTermData.dispose();
      } catch {
        // ignore
      }
      const current = wsRef.current;
      wsRef.current = null;
      detachAndClose(current);
    };

    abortSocketRef.current = teardown;

    const openSocket = (retryCount: number) => {
      if (!alive) return;
      clearTimers();
      const url = new URL("/ws/ssh", window.location.origin);
      const ws = new WebSocket(url.toString().replace(/^http/, "ws"), [
        "yaws",
        `bearer.${token}`,
      ]);
      wsRef.current = ws;

      let wasConnected = false;
      let serverErrorReceived = false;
      let exitReceived = false;
      let sawWsError = false;
      let outputBytes = 0;
      const startedAt = Date.now();

      const armConnectTimeout = (delayMs: number) => {
        if (timeout !== undefined) window.clearTimeout(timeout);
        timeout = window.setTimeout(() => {
          timeout = undefined;
          if (!alive || wsRef.current !== ws || wasConnected) return;
          const remaining = remainingConnectMs(
            startedAt,
            Date.now(),
            hopCountRef.current,
          );
          if (remaining > 0) {
            armConnectTimeout(remaining);
            return;
          }
          alive = false;
          wsRef.current = null;
          detachAndClose(ws);
          setError("连接超时");
          setStatus("closed");
        }, delayMs);
      };
      armConnectTimeout(connectTimeoutMs(hopCountRef.current));

      ws.onopen = () => {
        if (!alive || wsRef.current !== ws) return;
        fitSafely();
        ws.send(
          JSON.stringify({
            type: "connect",
            machineId,
            cols: safeCols(term.cols),
            rows: safeRows(term.rows),
          }),
        );
      };

      ws.onmessage = (e) => {
        if (!alive || wsRef.current !== ws) return;
        try {
          const msg = JSON.parse(String(e.data ?? "{}"));
          if (msg.type === "ready") {
            clearTimers();
            wasConnected = true;
            setError(null);
            setFailedHop(null);
            setStatus("connected");
            return;
          }
          if (msg.type === "output" && typeof msg.dataB64 === "string") {
            const bytes = base64ToBytes(msg.dataB64);
            outputBytes += bytes.length;
            if (outputBytes > 1024 * 1024) {
              serverErrorReceived = true;
              clearTimers();
              wsRef.current = null;
              detachAndClose(ws);
              setError("终端输出过快，连接已关闭");
              setStatus("closed");
              return;
            }
            term.write(bytes, () => {
              outputBytes -= bytes.length;
            });
            return;
          }
          if (msg.type === "exit") {
            exitReceived = true;
            clearTimers();
            setStatus("closed");
            if (wasConnected) {
              term.writeln("\r\n\x1b[33m[连接已断开，可点击「重新连接」恢复会话]\x1b[0m");
            }
            return;
          }
          if (msg.type === "error") {
            serverErrorReceived = true;
            clearTimers();
            const code = String(msg.error ?? "ssh_error");
            if (msg.hopId != null) {
              setFailedHop({
                hopId: Number(msg.hopId),
                hopName: String(msg.hopName ?? `#${msg.hopId}`),
                untrusted: code === "via_untrusted",
              });
            }
            setError(workspaceError(new Error(code)));
            setStatus("closed");
            if (wasConnected) {
              term.writeln(`\r\n\x1b[31m[终端断开：${workspaceError(new Error(code))}]\x1b[0m`);
            }
            return;
          }
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        if (!alive || wsRef.current !== ws) return;
        // Record the transport error and let `onclose` decide whether to retry
        // silently or surface `ws_error`, so a closing/superseded socket or a
        // server-reported SSH error never flashes a bogus error banner.
        sawWsError = true;
      };

      ws.onclose = (ev) => {
        const active = alive && wsRef.current === ws;
        if (active) {
          clearTimers();
          wsRef.current = null;
        }
        const decision = decideSocketClose({
          active,
          wasConnected,
          serverErrorReceived,
          exitReceived,
          sawWsError,
          code: ev.code,
          retryCount,
        });
        if (decision.action === "ignore") return;
        if (decision.action === "retry") {
          setStatus("connecting");
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined;
            openSocket(retryCount + 1);
          }, decision.delayMs);
          return;
        }
        if (decision.action === "error") {
          const msg = workspaceError(new Error(decision.code));
          setError(msg);
          setStatus("closed");
          if (wasConnected) {
            term.writeln(`\r\n\x1b[31m[终端断开：${msg}]\x1b[0m`);
          }
          return;
        }
        setStatus("closed");
        if (wasConnected && !exitReceived && !serverErrorReceived) {
          term.writeln("\r\n\x1b[33m[连接已断开，可点击「重新连接」恢复会话]\x1b[0m");
        }
      };
    };

    openSocket(0);

    return () => {
      if (abortSocketRef.current === teardown) {
        abortSocketRef.current = null;
      }
      teardown();
    };
  }, [machineId, termReady, connectNonce, trusted, shouldConnect]);

  const tabs = useMemo(
    () =>
      [
        ["terminal", "终端", TerminalSquare],
        ["files", "文件", Folder],
        ["ai", "AI", Sparkles],
      ] as const,
    [],
  );

  return (
    <div className="remote-workspace" hidden={hidden}>
      <div className="workspace-toolbar workspace-header">
        <Link
          className="icon-btn"
          title="返回堡垒机"
          aria-label="返回堡垒机"
          to="/app/bastion"
        >
          <ArrowLeft size={18} />
        </Link>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 font-bold tracking-wide">
            <span className="truncate">SSH · {label}</span>
            {machine?.sshHost ? (
              <span className="hidden font-mono text-xs font-normal text-white/40 sm:inline">
                {sshTarget(machine.sshUser || "—", machine.sshHost, machine.sshPort ?? 22)}
              </span>
            ) : null}
            {relayLabel ? (
              <span className="rounded-full border border-sky-400/25 bg-sky-500/10 px-2 py-0.5 text-[11px] font-normal text-sky-300">
                {relayLabel}
              </span>
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 text-xs text-white/40">
            <span
              className={`inline-block h-1.5 w-1.5 rounded-full ${
                status === "connected"
                  ? "bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.5)]"
                  : status === "connecting"
                    ? "bg-amber-400 shadow-[0_0_6px_rgba(251,191,36,0.5)]"
                    : "bg-white/20"
              }`}
            />
            {status === "connected"
              ? "已连接"
              : status === "connecting"
                ? "连接中..."
                : status === "closed"
                  ? "已断开"
                  : !shouldConnect
                    ? "待连接"
                    : ""}
          </div>
        </div>
        {tab === "terminal" && !docked ? (
          <button
            className="icon-btn"
            title={sidebarOpen ? "收起左侧边栏" : "展开左侧边栏"}
            aria-label={sidebarOpen ? "收起左侧边栏" : "展开左侧边栏"}
            onClick={() => {
              setSidebarOpen((v) => !v);
              window.setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
            }}
          >
            {sidebarOpen ? <PanelLeftClose size={18} /> : <PanelLeftOpen size={18} />}
          </button>
        ) : null}
        <button
          className="icon-btn"
          title="主机指纹"
          aria-label="主机指纹"
          disabled={trustBusy}
          onClick={() => void inspect()}
        >
          <ShieldCheck size={18} />
        </button>
        <button
          className="icon-btn"
          title="重新连接"
          aria-label="重新连接"
          disabled={!trusted || status === "connecting"}
          onClick={reconnectTerminal}
        >
          <RotateCw size={18} />
        </button>
        <button
          className="icon-btn"
          title="断开"
          aria-label="断开"
          disabled={status === "closed" || status === "idle"}
          onClick={disconnectTerminal}
        >
          <Unplug size={18} />
        </button>
      </div>

      {error ? (
        <div className="mx-4 mt-3 flex flex-wrap items-center gap-2 yaws-alert-error">
          <span className="flex-1">
            {failedHop
              ? `中转主机「${failedHop.hopName}」连接失败：${error}`
              : `连接失败：${error}`}
          </span>
          {failedHop?.untrusted ? (
            <button
              type="button"
              className="yaws-btn-primary !px-2.5 !py-1 !text-xs"
              disabled={trustBusy}
              onClick={() => void inspect(failedHop.hopId, failedHop.hopName)}
            >
              读取并信任「{failedHop.hopName}」指纹
            </button>
          ) : null}
          {failedHop ? (
            <button
              type="button"
              className="yaws-btn !px-2.5 !py-1 !text-xs"
              onClick={() =>
                navigate(`/app/machines/${failedHop.hopId}/ssh`, { replace: true })
              }
            >
              切换到「{failedHop.hopName}」
            </button>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <div className="mx-4 mt-3 workspace-notice" role="status">
          {notice}
        </div>
      ) : null}

      {((!trusted && keyChecked) || hostKey) && (
        <div className="host-key-prompt">
          <strong>
            {hostKey && hostKey.targetId !== machineId
              ? `中转主机指纹 · ${hostKey.targetName}`
              : "SSH 主机身份"}
          </strong>
          {hostKey ? (
            <>
              <code>
                {hostKey.address}
                <br />
                {hostKey.fingerprint}
              </code>
              <span>请与服务器的 SSH 主机指纹核对后保存。</span>
              <button
                className="yaws-btn-primary"
                disabled={trustBusy}
                onClick={() => void trust()}
              >
                确认并信任此指纹
              </button>
            </>
          ) : (
            <button
              className="yaws-btn-primary"
              disabled={trustBusy}
              onClick={() => void inspect()}
            >
              {trustBusy ? "读取中…" : "读取主机指纹"}
            </button>
          )}
        </div>
      )}
      <div className="workspace-tabs" role="tablist">
        {tabs.map(([key, tabLabel, Icon]) => (
          <button
            role="tab"
            aria-selected={tab === key}
            key={key}
            onClick={() => {
              setTab(key);
              rememberTab(machineId, key);
              if (key !== "terminal")
                setVisited((v) => ({ ...v, [key]: true }));
            }}
          >
            <Icon size={16} />
            {tabLabel}
          </button>
        ))}
        <div className="flex-1" />
        {tab !== "terminal" ? (
          <button
            className="icon-btn workspace-dock-toggle"
            title={dockTerminal ? "隐藏终端面板" : "在文件编辑时显示终端"}
            aria-label={dockTerminal ? "隐藏终端面板" : "在文件编辑时显示终端"}
            aria-pressed={dockTerminal}
            onClick={() => {
              setDockTerminal((v) => !v);
              // The terminal was collapsed while hidden, so let xterm re-measure itself.
              window.setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
            }}
          >
            {dockTerminal ? (
              <PanelRightClose size={17} />
            ) : (
              <PanelRightOpen size={17} />
            )}
          </button>
        ) : null}
        {tab === "terminal" || docked ? (
          <button
            className="icon-btn workspace-dock-toggle"
            title={keyBar ? "隐藏按键栏" : "显示 Esc/Tab/Ctrl 按键栏"}
            aria-label={keyBar ? "隐藏按键栏" : "显示按键栏"}
            aria-pressed={keyBar}
            onClick={() => toggleKeyBar(!keyBar)}
          >
            <Keyboard size={17} />
          </button>
        ) : null}
      </div>
      <div
        className={`workspace-body${docked ? " docked" : ""}`}
        style={{ ["--split-main" as string]: `${split}%` }}
      >
        <div
          className={`terminal-workspace${docked || !sidebarOpen ? " docked-mini" : ""}`}
          style={{ display: tab === "terminal" || docked ? "grid" : "none" }}
        >
          <SshShortcuts
            machineId={machineId}
            connected={status === "connected"}
            trusted={trusted}
            statsActive={active && tab === "terminal" && !docked && sidebarOpen}
            machines={machines}
            onMachinesChanged={onMachinesChanged}
            onOpen={(target) =>
              navigate(`/app/machines/${target}/ssh`, { replace: true })
            }
            send={(command) => {
              if (command.endsWith("\r")) {
                sendRaw(command);
              } else termRef.current?.paste(command);
              termRef.current?.focus();
            }}
          />
          <div className="terminal-pane relative">
            <div ref={containerRef} className="terminal-host" />
            {trusted && status === "closed" ? (
              <div className="absolute bottom-3 right-3 z-10 flex items-center gap-2 rounded-xl border border-amber-400/30 bg-[#0d1424]/95 px-3 py-2 text-xs text-amber-200 shadow-xl">
                <span>终端连接已断开</span>
                <button
                  type="button"
                  className="yaws-btn-primary !px-2.5 !py-1 !text-xs"
                  onClick={reconnectTerminal}
                >
                  重新连接
                </button>
              </div>
            ) : null}
            {keyBar ? (
              <MobileKeyBar
                mods={mods}
                onMod={(next) => {
                  modsRef.current = next;
                  setMods(next);
                  termRef.current?.focus();
                }}
                onSend={pressKey}
                onPaste={() => void pasteClipboard()}
                onHide={() => toggleKeyBar(false)}
                disabled={status !== "connected"}
              />
            ) : null}
          </div>
        </div>
        {docked ? (
          <SplitHandle
            value={split}
            onChange={setSplit}
            label="调整终端面板比例"
          />
        ) : null}
        {visited.files && (
          <div className="workspace-tab-body" hidden={tab !== "files"}>
            {trusted ? (
              <Suspense fallback={<div className="p-4">加载文件…</div>}>
                <Files machineId={machineId} onRoot={setRoot} />
              </Suspense>
            ) : (
              <div className="p-6 text-sm text-white/55">
                请先在上方确认 SSH 主机指纹后使用 SFTP 文件管理。
              </div>
            )}
          </div>
        )}
        {visited.ai && (
          <div className="workspace-tab-body" hidden={tab !== "ai"}>
            {trusted ? (
              <Suspense fallback={<div className="p-4">加载 AI…</div>}>
                <AI machineId={machineId} initialRoot={root} />
              </Suspense>
            ) : (
              <div className="p-6 text-sm text-white/55">
                请先在上方确认 SSH 主机指纹后使用 AI 运维助手。
              </div>
            )}
          </div>
        )}
      </div>
      {trusted && tab !== "ai" ? (
        <Suspense fallback={null}>
          <AiDock
            machineId={machineId}
            initialRoot={root}
            open={chatDock}
            onToggle={setChatDock}
            lifted={keyBar && (tab === "terminal" || docked)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
