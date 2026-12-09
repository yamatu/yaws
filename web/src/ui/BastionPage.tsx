import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  Activity,
  ChevronRight,
  Folder,
  History,
  Network,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  TerminalSquare,
  Unplug,
  X,
} from "lucide-react";
import { apiFetch, type Machine } from "./api";
import { useDocumentTitle } from "./documentTitle";
import { sshTarget } from "./format";
import { parseSessions, SESSIONS_KEY } from "./sshSessions";
import { MAX_VIA_DEPTH, viaCandidates, viaChain, viaLabel } from "./sshVia";
import { workspaceError } from "./workspaceErrors";

type SshSession = {
  id: string;
  machineId: number;
  machineName: string;
  operator: string;
  destination: string;
  viaChain?: Array<{ id: number; name: string }>;
  startedAt: number;
  endedAt: number | null;
  status: string;
  reason: string | null;
};

type PreflightHop = {
  hopId: number;
  hopName: string;
  host: string;
  port: number;
  isRelay: boolean;
  trusted: boolean;
  status: "ok" | "untrusted" | "error";
  latencyMs: number;
  error?: string;
};

type FilterMode = "all" | "direct" | "internal" | "unconfigured";
type ViewMode = "topology" | "grid";

type HostDraft = {
  id?: number;
  name: string;
  groupName: string;
  sshHost: string;
  sshPort: number;
  sshUser: string;
  sshAuthType: "password" | "key";
  sshSecret: string;
  viaMachineId: number;
  hideFromPublic: boolean;
  hasExistingSecret?: boolean;
};

function isSshConfigured(m: Machine): boolean {
  return Boolean(
    m.sshHost &&
      m.sshUser &&
      (m.sshAuthType === "key" ? m.sshHasKey : m.sshHasPassword),
  );
}

function formatDuration(startMs: number, endMs: number | null): string {
  const sec = Math.max(0, Math.floor(((endMs ?? Date.now()) - startMs) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

export function BastionPage() {
  useDocumentTitle("堡垒机");
  const navigate = useNavigate();

  const [machines, setMachines] = useState<Machine[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [filterMode, setFilterMode] = useState<FilterMode>("all");
  const [groupKey, setGroupKey] = useState("__all__");
  const [viewMode, setViewMode] = useState<ViewMode>("topology");

  const [sessions, setSessions] = useState<SshSession[]>([]);
  const [sessionTab, setSessionTab] = useState<"active" | "history">("active");
  const [sessionBusy, setSessionBusy] = useState(false);

  const [draft, setDraft] = useState<HostDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [draftError, setDraftError] = useState("");

  const [testingId, setTestingId] = useState<number | null>(null);
  const [testResults, setTestResults] = useState<
    Record<number, { ok: boolean; hops?: PreflightHop[]; error?: string }>
  >({});
  const [notice, setNotice] = useState<string>("");

  const rememberedIds = useMemo(() => {
    try {
      return parseSessions(localStorage.getItem(SESSIONS_KEY));
    } catch {
      return [];
    }
  }, []);

  const loadMachines = useCallback(async () => {
    try {
      const r = await apiFetch<{ machines: Machine[] }>("/api/machines");
      setMachines(r.machines);
    } catch {
      // ignore transient error
    } finally {
      setLoading(false);
    }
  }, []);

  const loadSessions = useCallback(async () => {
    try {
      const url =
        sessionTab === "history"
          ? "/api/ssh/sessions?includeClosed=1"
          : "/api/ssh/sessions";
      const r = await apiFetch<{ sessions: SshSession[] }>(url);
      setSessions(
        sessionTab === "active"
          ? r.sessions.filter((s) => !["closed", "error"].includes(s.status))
          : r.sessions,
      );
    } catch {
      // ignore
    }
  }, [sessionTab]);

  useEffect(() => {
    void loadMachines();
  }, [loadMachines]);

  useEffect(() => {
    void loadSessions();
    const t = window.setInterval(() => {
      if (!document.hidden) void loadSessions();
    }, 5000);
    return () => window.clearInterval(t);
  }, [loadSessions]);

  const byId = useMemo(
    () => new Map(machines.map((m) => [m.id, m])),
    [machines],
  );

  const validRemembered = useMemo(
    () => rememberedIds.filter((id) => byId.has(id)),
    [rememberedIds, byId],
  );

  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const m of machines) {
      const g = (m.groupName ?? "").trim();
      if (g) set.add(g);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  }, [machines]);

  const counts = useMemo(() => {
    let direct = 0;
    let internal = 0;
    let unconfigured = 0;
    for (const m of machines) {
      if (!isSshConfigured(m)) unconfigured++;
      else if (m.viaMachineId) internal++;
      else direct++;
    }
    return { total: machines.length, direct, internal, unconfigured };
  }, [machines]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return machines.filter((m) => {
      const ready = isSshConfigured(m);
      if (filterMode === "direct" && (!ready || !!m.viaMachineId)) return false;
      if (filterMode === "internal" && !m.viaMachineId) return false;
      if (filterMode === "unconfigured" && ready) return false;
      if (groupKey !== "__all__" && (m.groupName ?? "").trim() !== groupKey)
        return false;
      if (!q) return true;
      const relay = viaLabel(machines, m.id);
      return `${m.id} ${m.name} ${m.groupName} ${m.sshHost} ${m.sshUser} ${relay}`
        .toLowerCase()
        .includes(q);
    });
  }, [machines, filterMode, groupKey, query]);

  // Topology grouping: root hosts (direct or relay not in current filtered set)
  // followed by their nested internal children.
  const topologyGroups = useMemo(() => {
    const inFiltered = new Set(filtered.map((m) => m.id));
    const childrenMap = new Map<number, Machine[]>();
    const roots: Machine[] = [];
    for (const m of filtered) {
      if (m.viaMachineId && inFiltered.has(m.viaMachineId)) {
        const list = childrenMap.get(m.viaMachineId);
        if (list) list.push(m);
        else childrenMap.set(m.viaMachineId, [m]);
      } else {
        roots.push(m);
      }
    }
    return { roots, childrenMap };
  }, [filtered]);

  function openNewHost(viaMachineId = 0) {
    setDraftError("");
    setDraft({
      name: "",
      groupName: viaMachineId ? byId.get(viaMachineId)?.groupName ?? "" : "",
      sshHost: "",
      sshPort: 22,
      sshUser: "root",
      sshAuthType: "password",
      sshSecret: "",
      viaMachineId,
      hideFromPublic: true,
    });
  }

  function openEditHost(m: Machine) {
    setDraftError("");
    const authType = m.sshAuthType === "key" ? "key" : "password";
    setDraft({
      id: m.id,
      name: m.name,
      groupName: m.groupName ?? "",
      sshHost: m.sshHost ?? "",
      sshPort: m.sshPort ?? 22,
      sshUser: m.sshUser || "root",
      sshAuthType: authType,
      sshSecret: "",
      viaMachineId: m.viaMachineId ?? 0,
      hideFromPublic: Boolean(m.hideFromPublic),
      hasExistingSecret: authType === "key" ? !!m.sshHasKey : !!m.sshHasPassword,
    });
  }

  async function saveDraft() {
    if (!draft) return;
    const isNew = !draft.id;
    if (!draft.name.trim() || !draft.sshHost.trim() || !draft.sshUser.trim()) {
      setDraftError("请完整填写名称、SSH 地址和用户名");
      return;
    }
    if (isNew && !draft.sshSecret.trim()) {
      setDraftError(draft.sshAuthType === "key" ? "请粘贴 SSH 私钥" : "请填写 SSH 密码");
      return;
    }
    setSaving(true);
    setDraftError("");
    try {
      const payload: Record<string, unknown> = {
        name: draft.name.trim(),
        groupName: draft.groupName.trim(),
        sshHost: draft.sshHost.trim(),
        sshPort: Number(draft.sshPort) || 22,
        sshUser: draft.sshUser.trim(),
        sshAuthType: draft.sshAuthType,
        viaMachineId: draft.viaMachineId || 0,
        hideFromPublic: draft.hideFromPublic,
      };
      if (draft.sshSecret.trim()) {
        if (draft.sshAuthType === "key") payload.sshPrivateKey = draft.sshSecret;
        else payload.sshPassword = draft.sshSecret;
      }
      if (isNew) {
        const created = await apiFetch<{ id: number; machine: Machine }>(
          "/api/machines",
          { method: "POST", body: JSON.stringify(payload) },
        );
        setNotice(`已新增主机「${created.machine.name}」`);
      } else {
        await apiFetch(`/api/machines/${draft.id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        setNotice(`已更新「${draft.name.trim()}」的 SSH / 中转配置`);
      }
      setDraft(null);
      await loadMachines();
    } catch (e) {
      setDraftError(workspaceError(e));
    } finally {
      setSaving(false);
    }
  }

  async function testHost(m: Machine) {
    setTestingId(m.id);
    try {
      const res = await apiFetch<{ ok: boolean; hops: PreflightHop[] }>(
        `/api/machines/${m.id}/workspace/ssh/test`,
        { method: "POST" },
      );
      setTestResults((prev) => ({ ...prev, [m.id]: res }));
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [m.id]: { ok: false, error: workspaceError(e) },
      }));
    } finally {
      setTestingId(null);
    }
  }

  async function disconnectAll() {
    const activeList = sessions.filter(
      (s) => !["closed", "error"].includes(s.status),
    );
    if (!activeList.length) return;
    setSessionBusy(true);
    try {
      await Promise.allSettled(
        activeList.map((s) =>
          apiFetch(`/api/ssh/sessions/${s.id}`, { method: "DELETE" }),
        ),
      );
      await loadSessions();
      await loadMachines();
    } finally {
      setSessionBusy(false);
    }
  }

  function renderHostCard(m: Machine, depth = 0) {
    const ready = isSshConfigured(m);
    const relayText = viaLabel(machines, m.id);
    const hopDepth = viaChain(machines, m.id).length - 1;
    const canAddChild = ready && hopDepth < MAX_VIA_DEPTH;
    const testRes = testResults[m.id];
    const isTesting = testingId === m.id;
    const addr = m.sshHost
      ? sshTarget(m.sshUser || "—", m.sshHost, m.sshPort ?? 22)
      : "未配置 SSH";

    return (
      <div
        key={m.id}
        className={`yaws-card p-4 ${depth > 0 ? "ml-5 border-l-2 border-l-sky-400/40" : ""}`}
      >
        <div className="flex flex-wrap items-start gap-3">
          <div className="mt-1 flex items-center gap-1.5">
            {depth > 0 ? (
              <ChevronRight size={14} className="text-sky-400/60" />
            ) : null}
            <span
              className={
                ready
                  ? m.sshTrusted
                    ? "yaws-dot-online"
                    : "inline-block h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.5)]"
                  : "yaws-dot-offline"
              }
              title={
                !ready
                  ? "未配置 SSH"
                  : m.sshTrusted
                    ? "SSH 已配置且指纹已信任"
                    : "SSH 已配置，首次连接需确认指纹"
              }
            />
          </div>

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Link
                to={`/app/machines/${m.id}`}
                className="truncate font-semibold hover:text-sky-300"
              >
                {m.name}
              </Link>
              {m.groupName ? (
                <span className="rounded-full border border-white/10 bg-white/[0.04] px-2 py-0.5 text-[11px] text-white/55">
                  {m.groupName}
                </span>
              ) : null}
              {relayText ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-sky-400/25 bg-sky-500/10 px-2 py-0.5 text-[11px] text-sky-300">
                  <Network size={11} />
                  内网 · {relayText}
                </span>
              ) : null}
              {(m.viaChildrenCount ?? 0) > 0 ? (
                <span className="rounded-full border border-violet-400/25 bg-violet-500/10 px-2 py-0.5 text-[11px] text-violet-300">
                  跳板 · {m.viaChildrenCount} 台内网
                </span>
              ) : null}
              {m.online ? (
                <span className="rounded-full border border-emerald-400/20 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-300/80">
                  探针在线
                </span>
              ) : null}
              {(m.activeSessions ?? 0) > 0 ? (
                <span className="rounded-full border border-cyan-400/25 bg-cyan-500/10 px-2 py-0.5 text-[11px] text-cyan-300">
                  {m.activeSessions} 个会话
                </span>
              ) : null}
              {ready && !m.sshTrusted ? (
                <span className="inline-flex items-center gap-1 rounded-full border border-amber-400/25 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-300">
                  <ShieldAlert size={11} />
                  待确认指纹
                </span>
              ) : null}
            </div>

            <div className="mt-1 truncate font-mono text-xs text-white/45">
              {addr}
              {m.hideFromPublic ? (
                <span className="ml-2 font-sans text-white/30">· 仅堡垒机</span>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {ready ? (
              <>
                <Link
                  className="yaws-btn-primary !px-3 !py-1.5 !text-xs"
                  to={`/app/machines/${m.id}/ssh`}
                >
                  进入终端
                </Link>
                <Link
                  className="yaws-btn !px-2.5 !py-1.5 !text-xs"
                  to={`/app/machines/${m.id}/ssh?tab=files`}
                  title="打开 SFTP 文件管理"
                >
                  <Folder size={13} className="inline mr-1" />
                  文件
                </Link>
                <Link
                  className="yaws-btn !px-2.5 !py-1.5 !text-xs"
                  to={`/app/machines/${m.id}/ssh?tab=ai`}
                  title="打开 AI 运维对话"
                >
                  <Sparkles size={13} className="inline mr-1" />
                  AI
                </Link>
                <button
                  type="button"
                  className="yaws-btn !px-2.5 !py-1.5 !text-xs"
                  disabled={isTesting}
                  title="测试整条中转与 SSH 链路"
                  onClick={() => void testHost(m)}
                >
                  <Activity size={13} className={`inline mr-1 ${isTesting ? "spin" : ""}`} />
                  {isTesting ? "测试中" : "测试"}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="yaws-btn-primary !px-3 !py-1.5 !text-xs"
                onClick={() => openEditHost(m)}
              >
                配置 SSH
              </button>
            )}
            {canAddChild ? (
              <button
                type="button"
                className="yaws-btn !px-2 !py-1.5 !text-xs"
                title={`新增经由「${m.name}」中转的内网主机`}
                onClick={() => openNewHost(m.id)}
              >
                <Plus size={13} className="inline mr-0.5" />
                内网
              </button>
            ) : null}
            <button
              type="button"
              className="yaws-btn !px-2 !py-1.5 !text-xs"
              title="编辑 SSH / 中转配置"
              aria-label={`编辑 ${m.name} 的 SSH 配置`}
              onClick={() => openEditHost(m)}
            >
              <Pencil size={13} />
            </button>
          </div>
        </div>

        {testRes ? (
          <div
            className={`mt-3 rounded-lg border px-3 py-2 text-xs ${
              testRes.ok
                ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-200"
                : "border-amber-400/25 bg-amber-500/10 text-amber-200"
            }`}
          >
            {testRes.error ? (
              <div>测试失败：{testRes.error}</div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {testRes.hops?.map((hop, idx) => (
                  <span key={hop.hopId} className="inline-flex items-center gap-1">
                    {idx > 0 ? <ChevronRight size={12} className="opacity-50" /> : null}
                    {hop.status === "ok" ? (
                      <ShieldCheck size={12} className="text-emerald-400" />
                    ) : (
                      <ShieldAlert size={12} className="text-amber-300" />
                    )}
                    <span>{hop.hopName}</span>
                    {hop.status === "ok" ? (
                      <span className="opacity-70">{hop.latencyMs}ms</span>
                    ) : (
                      <span className="text-rose-300">
                        （{workspaceError(new Error(hop.error ?? "ssh_connect_failed"))}）
                      </span>
                    )}
                  </span>
                ))}
              </div>
            )}
          </div>
        ) : null}
      </div>
    );
  }

  function renderSubtree(node: Machine, depth: number) {
    const kids = topologyGroups.childrenMap.get(node.id) ?? [];
    return (
      <div key={node.id} className="space-y-2">
        {renderHostCard(node, depth)}
        {kids.map((child) => renderSubtree(child, depth + 1))}
      </div>
    );
  }

  const candidateRelays = useMemo(
    () =>
      draft
        ? viaCandidates(machines, draft.id ?? 0, draft.viaMachineId).filter(
            (m) => isSshConfigured(m) || m.id === draft.viaMachineId,
          )
        : [],
    [draft, machines],
  );

  return (
    <div className="space-y-4">
      <div className="yaws-card p-5">
        <div className="flex flex-wrap items-start gap-3">
          <div className="flex-1 min-w-0">
            <div className="text-xl font-extrabold">堡垒机</div>
            <div className="mt-1 text-sm text-white/45">
              统一管理直连与内网中转主机，支持一键测试整条跳板链路、直达终端 / SFTP 文件 / AI 运维，凭据全程仅在服务端解密。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {validRemembered.length > 0 ? (
              <button
                type="button"
                className="yaws-btn !text-xs"
                onClick={() =>
                  navigate(`/app/machines/${validRemembered[0]}/ssh`)
                }
              >
                <TerminalSquare size={14} className="inline mr-1" />
                恢复上次终端（{validRemembered.length}）
              </button>
            ) : null}
            <button
              type="button"
              className="yaws-btn-primary !text-xs"
              onClick={() => openNewHost(0)}
            >
              <Plus size={14} className="inline mr-1" />
              新增 SSH 主机
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-col gap-3 md:flex-row md:items-center">
          <div className="relative flex-1">
            <Search
              size={15}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-white/35"
            />
            <input
              className="yaws-input !pl-9"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索主机名称、分组、地址或中转跳板"
              autoComplete="off"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ["all", `全部 (${counts.total})`],
                ["direct", `直连 (${counts.direct})`],
                ["internal", `内网中转 (${counts.internal})`],
                ["unconfigured", `待配置 (${counts.unconfigured})`],
              ] as const
            ).map(([key, text]) => (
              <button
                key={key}
                type="button"
                className={`yaws-tag ${filterMode === key ? "yaws-tag-active" : ""}`}
                onClick={() => setFilterMode(key)}
              >
                {text}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className={`yaws-tag ${viewMode === "topology" ? "yaws-tag-active" : ""}`}
              onClick={() => setViewMode("topology")}
            >
              拓扑视图
            </button>
            <button
              type="button"
              className={`yaws-tag ${viewMode === "grid" ? "yaws-tag-active" : ""}`}
              onClick={() => setViewMode("grid")}
            >
              卡片视图
            </button>
          </div>
        </div>

        {groups.length > 0 ? (
          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={`yaws-tag ${groupKey === "__all__" ? "yaws-tag-active" : ""}`}
              onClick={() => setGroupKey("__all__")}
            >
              全部分组
            </button>
            {groups.map((g) => (
              <button
                key={g}
                type="button"
                className={`yaws-tag ${groupKey === g ? "yaws-tag-active" : ""}`}
                onClick={() => setGroupKey(g)}
              >
                {g}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {notice ? (
        <div className="flex items-center justify-between rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-4 py-2.5 text-sm text-emerald-200">
          <span>{notice}</span>
          <button
            type="button"
            className="text-xs text-white/60 hover:text-white"
            onClick={() => setNotice("")}
          >
            关闭
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="yaws-card p-8 text-center text-white/40">加载主机列表…</div>
      ) : filtered.length === 0 ? (
        <div className="yaws-card p-8 text-center text-white/40">
          暂无匹配主机
          <div className="mt-3">
            <button
              type="button"
              className="yaws-btn-primary !text-xs"
              onClick={() => openNewHost(0)}
            >
              <Plus size={14} className="inline mr-1" />
              新增 SSH 主机
            </button>
          </div>
        </div>
      ) : viewMode === "topology" ? (
        <div className="space-y-3">
          {topologyGroups.roots.map((root) => renderSubtree(root, 0))}
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {filtered.map((m) => renderHostCard(m, 0))}
        </div>
      )}

      <div className="yaws-card p-4">
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className={`yaws-tag ${sessionTab === "active" ? "yaws-tag-active" : ""}`}
            onClick={() => setSessionTab("active")}
          >
            <Plug size={12} className="inline mr-1" />
            活动会话
          </button>
          <button
            type="button"
            className={`yaws-tag ${sessionTab === "history" ? "yaws-tag-active" : ""}`}
            onClick={() => setSessionTab("history")}
          >
            <History size={12} className="inline mr-1" />
            会话审计记录
          </button>
          <div className="flex-1" />
          <button
            type="button"
            className="yaws-btn !px-2.5 !py-1 !text-xs"
            onClick={() => void loadSessions()}
          >
            <RefreshCw size={12} className="inline mr-1" />
            刷新
          </button>
          {sessionTab === "active" && sessions.length > 0 ? (
            <button
              type="button"
              className="yaws-btn !px-2.5 !py-1 !text-xs text-rose-300"
              disabled={sessionBusy}
              onClick={() => void disconnectAll()}
            >
              <Unplug size={12} className="inline mr-1" />
              断开全部
            </button>
          ) : null}
        </div>

        {sessions.length ? (
          sessions.map((s) => {
            const relayText = s.viaChain?.length
              ? `经由 ${s.viaChain.map((h) => h.name).join(" → ")}`
              : viaLabel(machines, s.machineId);
            const isLive = !["closed", "error"].includes(s.status);
            return (
              <div
                key={s.id}
                className="flex flex-wrap items-center gap-3 border-t border-white/[.06] py-2.5 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{s.machineName}</span>
                    {relayText ? (
                      <span className="text-xs text-sky-300/80">
                        （{relayText}）
                      </span>
                    ) : null}
                    <span className="font-mono text-xs text-white/45">
                      {s.destination}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-[11px] ${
                        s.status === "connected"
                          ? "bg-emerald-500/15 text-emerald-300"
                          : s.status === "connecting"
                            ? "bg-amber-500/15 text-amber-300"
                            : s.status === "error"
                              ? "bg-rose-500/15 text-rose-300"
                              : "bg-white/10 text-white/50"
                      }`}
                    >
                      {s.status === "connected"
                        ? "已连接"
                        : s.status === "connecting"
                          ? "连接中"
                          : s.status === "error"
                            ? "异常断开"
                            : "已结束"}
                    </span>
                  </div>
                  <div className="mt-0.5 text-xs text-white/40">
                    {s.operator} · 开始于 {new Date(s.startedAt).toLocaleString()} ·
                    时长 {formatDuration(s.startedAt, s.endedAt)}
                    {s.reason ? ` · ${s.reason}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <Link
                    className="yaws-btn !px-2.5 !py-1 !text-xs"
                    to={`/app/machines/${s.machineId}/ssh`}
                  >
                    打开终端
                  </Link>
                  {isLive ? (
                    <button
                      type="button"
                      className="yaws-btn !px-2.5 !py-1 !text-xs text-rose-300"
                      onClick={async () => {
                        try {
                          await apiFetch(`/api/ssh/sessions/${s.id}`, {
                            method: "DELETE",
                          });
                          setSessions((v) => v.filter((x) => x.id !== s.id));
                        } catch (e) {
                          setNotice(`断开失败：${workspaceError(e)}`);
                        }
                      }}
                    >
                      断开
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })
        ) : (
          <div className="text-sm text-white/35">
            {sessionTab === "active" ? "当前没有活动会话" : "暂无历史会话记录"}
          </div>
        )}
      </div>

      {draft ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4"
          onClick={() => !saving && setDraft(null)}
        >
          <div
            className="yaws-card w-full max-w-lg border border-white/15 bg-[#0c1222] p-5 shadow-2xl"
            role="dialog"
            aria-label={draft.id ? "编辑 SSH 配置" : "新增 SSH 主机"}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-center gap-2">
              <div className="flex-1 text-base font-bold">
                {draft.id ? `编辑 SSH 配置 · ${draft.name}` : "新增 SSH 主机"}
              </div>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭弹窗"
                onClick={() => setDraft(null)}
              >
                <X size={16} />
              </button>
            </div>

            <form
              className="grid gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                void saveDraft();
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs text-white/50">主机名称 *</div>
                  <input
                    className="yaws-input"
                    required
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="如 香港网关 / 内网 DB-01"
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs text-white/50">分组（可选）</div>
                  <input
                    className="yaws-input"
                    value={draft.groupName}
                    onChange={(e) =>
                      setDraft({ ...draft, groupName: e.target.value })
                    }
                    placeholder="如 生产内网"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <div className="mb-1 text-xs text-white/50">SSH 地址 *</div>
                  <input
                    className="yaws-input"
                    required
                    autoComplete="off"
                    value={draft.sshHost}
                    onChange={(e) =>
                      setDraft({ ...draft, sshHost: e.target.value })
                    }
                    placeholder="公网 IP / 域名 / 内网 IP（支持 IPv6）"
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs text-white/50">端口</div>
                  <input
                    className="yaws-input"
                    type="number"
                    min={1}
                    max={65535}
                    value={draft.sshPort}
                    onChange={(e) =>
                      setDraft({ ...draft, sshPort: Number(e.target.value) })
                    }
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs text-white/50">SSH 用户名 *</div>
                  <input
                    className="yaws-input"
                    required
                    autoComplete="off"
                    value={draft.sshUser}
                    onChange={(e) =>
                      setDraft({ ...draft, sshUser: e.target.value })
                    }
                    placeholder="root"
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs text-white/50">中转跳板机</div>
                  <select
                    className="yaws-select w-full text-sm"
                    value={draft.viaMachineId}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        viaMachineId: Number(e.target.value),
                      })
                    }
                  >
                    <option value={0}>直连（不经过中转）</option>
                    {candidateRelays.map((host) => {
                      const prefix = viaLabel(machines, host.id);
                      return (
                        <option key={host.id} value={host.id}>
                          {host.name}
                          {prefix ? `（${prefix}）` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>

              <div>
                <div className="mb-1 text-xs text-white/50">认证方式</div>
                <select
                  className="yaws-select w-full text-sm"
                  value={draft.sshAuthType}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      sshAuthType: e.target.value === "key" ? "key" : "password",
                      sshSecret: "",
                    })
                  }
                >
                  <option value="password">密码</option>
                  <option value="key">私钥</option>
                </select>
              </div>

              {draft.sshAuthType === "password" ? (
                <div>
                  <div className="mb-1 text-xs text-white/50">
                    SSH 密码
                    {draft.id && draft.hasExistingSecret ? "（留空保持不变）" : " *"}
                  </div>
                  <input
                    className="yaws-input"
                    type="password"
                    autoComplete="new-password"
                    data-lpignore="true"
                    required={!draft.id}
                    value={draft.sshSecret}
                    onChange={(e) =>
                      setDraft({ ...draft, sshSecret: e.target.value })
                    }
                    placeholder={
                      draft.id && draft.hasExistingSecret
                        ? "已保存密码，如需修改请重新输入"
                        : "请输入 SSH 密码"
                    }
                  />
                </div>
              ) : (
                <div>
                  <div className="mb-1 text-xs text-white/50">
                    SSH 私钥（PEM / OpenSSH）
                    {draft.id && draft.hasExistingSecret ? "（留空保持不变）" : " *"}
                  </div>
                  <textarea
                    className="yaws-input font-mono text-xs"
                    rows={4}
                    autoComplete="off"
                    required={!draft.id}
                    value={draft.sshSecret}
                    onChange={(e) =>
                      setDraft({ ...draft, sshSecret: e.target.value })
                    }
                    placeholder={
                      draft.id && draft.hasExistingSecret
                        ? "已保存私钥，如需更换请粘贴新私钥"
                        : "-----BEGIN OPENSSH PRIVATE KEY-----"
                    }
                  />
                </div>
              )}

              <label className="flex cursor-pointer items-center gap-2 text-xs text-white/65">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-sky-500"
                  checked={draft.hideFromPublic}
                  onChange={(e) =>
                    setDraft({ ...draft, hideFromPublic: e.target.checked })
                  }
                />
                <span>仅在堡垒机 / 后台显示（不在公开状态页展示为离线）</span>
              </label>

              {draftError ? (
                <div className="yaws-alert-error text-xs">{draftError}</div>
              ) : null}

              <div className="mt-1 flex justify-end gap-2">
                <button
                  type="button"
                  className="yaws-btn"
                  disabled={saving}
                  onClick={() => setDraft(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="yaws-btn-primary"
                  disabled={saving}
                >
                  {saving ? "保存中…" : "保存"}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
