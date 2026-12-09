import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { apiFetch, type Machine, type Metric, type UptimeSummary } from "./api";
import { connectUiWs } from "./ws";
import { cycleLabel, daysLeft, fmtTime, formatBps, formatBytes, formatMoneyCents, pct, sshTarget } from "./format";
import { fractionLevel, meterValue } from "./serverStats";
import { UsageMeter } from "./UsageMeter";
import { useDocumentTitle } from "./documentTitle";
import { getToken } from "./auth";
import { AgentInstall } from "./AgentInstall";
import { viaCandidates, viaNames } from "./sshVia";

export function MachinePage() {
  const { id } = useParams();
  const machineId = Number(id);
  const nav = useNavigate();
  const loc = useLocation() as any;
  const createdMachine = loc?.state?.createdMachine as Machine | undefined;
  const initialMachine = createdMachine?.id === machineId ? createdMachine : null;
  const [machine, setMachine] = useState<Machine | null>(initialMachine);
  useDocumentTitle(machine?.name ?? "机器详情");
  const [machineLoading, setMachineLoading] = useState(!initialMachine);
  const [machineLoadError, setMachineLoadError] = useState<string | null>(null);
  const [metrics, setMetrics] = useState<Metric[]>([]);
  const [monthRows, setMonthRows] = useState<Array<{ month: string; rxBytes: number; txBytes: number; updatedAt: number }>>(
    []
  );
  const [setup, setSetup] = useState<{ wsUrl: string; agentKey: string | null; downloadConfigUrl: string } | null>(null);
  const [uptime, setUptime] = useState<UptimeSummary | null>(null);
  const [uptimeHours, setUptimeHours] = useState(24);
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState("");
  const [editGroupName, setEditGroupName] = useState("");
  const [editExpiresDate, setEditExpiresDate] = useState<string>("");
  const [editPurchaseAmount, setEditPurchaseAmount] = useState<number>(0);
  const [editBillingCycle, setEditBillingCycle] = useState<
    "month" | "quarter" | "half_year" | "year" | "two_year" | "three_year"
  >("month");
  const [editAutoRenew, setEditAutoRenew] = useState(false);
  const [editAgentWsUrl, setEditAgentWsUrl] = useState("");
  const [editSshHost, setEditSshHost] = useState("");
  const [editSshPort, setEditSshPort] = useState<number>(22);
  const [editSshUser, setEditSshUser] = useState("");
  const [editSshAuthType, setEditSshAuthType] = useState<"password" | "key">("password");
  const [editSshPassword, setEditSshPassword] = useState("");
  const [editSshPrivateKey, setEditSshPrivateKey] = useState("");
  const [clearSshPassword, setClearSshPassword] = useState(false);
  const [clearSshKey, setClearSshKey] = useState(false);
  const [editVia, setEditVia] = useState<number>(0);
  // Other machines, used to offer possible SSH relays for this one.
  const [allMachines, setAllMachines] = useState<Machine[]>([]);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    if (!Number.isInteger(machineId) || machineId <= 0) return;
    let alive = true;
    const ac = new AbortController();
    const seededMachine = createdMachine?.id === machineId ? createdMachine : null;
    setMachine(seededMachine);
    setMachineLoading(!seededMachine);
    setMachineLoadError(null);
    setMetrics([]);
    setMonthRows([]);
    setSetup(null);
    setUptime(null);

    void apiFetch<{ machine: Machine }>(`/api/machines/${machineId}`, { signal: ac.signal })
      .then((res) => {
        if (!alive) return;
        const m = res.machine;
        setMachine(m);
        setMachineLoading(false);
        setEditName(m.name);
        setEditGroupName(m.groupName ?? "");
        setEditAgentWsUrl(m.agentWsUrl ?? "");
        setEditBillingCycle(m.billingCycle);
        setEditAutoRenew(!!m.autoRenew);
        setEditPurchaseAmount((m.purchaseAmountCents ?? 0) / 100);
        setEditExpiresDate(m.expiresAt ? new Date(m.expiresAt).toISOString().slice(0, 10) : "");
        setEditSshHost((m.sshHost ?? "").trim());
        setEditSshPort(Number(m.sshPort ?? 22));
        setEditSshUser((m.sshUser ?? "").trim());
        setEditSshAuthType((m.sshAuthType ?? "password") as any);
        setEditVia(Number(m.viaMachineId ?? 0));
        setEditSshPassword("");
        setEditSshPrivateKey("");
        setClearSshPassword(false);
        setClearSshKey(false);
      })
      .catch((e: any) => {
        if (!alive || e?.name === "AbortError") return;
        setMachineLoading(false);
        setMachineLoadError(e?.message ?? "加载失败");
      });

    void apiFetch<{ metrics: Metric[] }>(`/api/machines/${machineId}/metrics?limit=300`, { signal: ac.signal })      .then((res) => {
        if (!alive) return;
        setMetrics((current) => {
          const byTime = new Map<number, Metric>();
          for (const metric of res.metrics) byTime.set(metric.at, metric);
          for (const metric of current) byTime.set(metric.at, metric);
          return Array.from(byTime.values()).sort((a, b) => a.at - b.at).slice(-300);
        });
      })
      .catch(() => {});

    void apiFetch<{ rows: Array<{ month: string; rxBytes: number; txBytes: number; updatedAt: number }> }>(
      `/api/machines/${machineId}/traffic-monthly?limit=12`,
      { signal: ac.signal }
    )
      .then((res) => {
        if (alive) setMonthRows(res.rows);
      })
      .catch(() => {});

    void apiFetch<{ machines: Machine[] }>("/api/machines", { signal: ac.signal })
      .then((res) => {
        if (alive) setAllMachines(res.machines);
      })
      .catch(() => {});

    void apiFetch<{
      machineId: number;
      wsUrl: string;
      agentKey: string | null;
      downloadConfigUrl: string;
    }>(`/api/machines/${machineId}/setup`, { signal: ac.signal })
      .then((res) => {
        if (alive) setSetup({ wsUrl: res.wsUrl, agentKey: res.agentKey, downloadConfigUrl: res.downloadConfigUrl });
      })
      .catch(() => {});

    try {
      wsRef.current?.close();
      const ws = connectUiWs({
        onEvent: (ev) => {
          if (ev.type === "machine_status" && ev.machineId === machineId) {
            setMachine((prev) =>
              prev ? { ...prev, online: ev.online ? 1 : 0, lastSeenAt: ev.lastSeenAt } : prev
            );
          }
          if (ev.type === "metrics" && ev.machineId === machineId) {
            if (ev.monthTraffic) {
              setMonthRows((prev) => {
                const i = prev.findIndex((r) => r.month === ev.monthTraffic!.month);
                const row = {
                  month: ev.monthTraffic!.month,
                  rxBytes: ev.monthTraffic!.rxBytes,
                  txBytes: ev.monthTraffic!.txBytes,
                  updatedAt: ev.monthTraffic!.updatedAt ?? Date.now(),
                };
                if (i >= 0) {
                  const next = prev.slice();
                  next[i] = row;
                  return next;
                }
                return [row, ...prev].slice(0, 12);
              });
            }
            const metric: Metric = {
              at: ev.metric.at,
              cpuUsage: ev.metric.cpu.usage,
              memUsed: ev.metric.mem.used,
              memTotal: ev.metric.mem.total,
              diskUsed: ev.metric.disk.used,
              diskTotal: ev.metric.disk.total,
              netRxBytes: ev.metric.net?.rxBytes ?? 0,
              netTxBytes: ev.metric.net?.txBytes ?? 0,
              tcpConn: ev.metric.conn?.tcp ?? 0,
              udpConn: ev.metric.conn?.udp ?? 0,
              load1: ev.metric.load?.l1 ?? 0,
              load5: ev.metric.load?.l5 ?? 0,
              load15: ev.metric.load?.l15 ?? 0,
            };
            setMetrics((prev) => [...prev.filter((item) => item.at !== metric.at).slice(-299), metric]);
            setMachine((prev) =>
              prev
                ? {
                    ...prev,
                    lastSeenAt: metric.at,
                    online: 1,
                    ...(ev.monthTraffic
                      ? {
                          monthTraffic: {
                            month: ev.monthTraffic.month,
                            rxBytes: ev.monthTraffic.rxBytes,
                            txBytes: ev.monthTraffic.txBytes,
                          },
                        }
                      : {}),
                  }
                : prev,
            );
          }
        },
        onClose: () => {},
      });
      wsRef.current = ws;
      ws.onopen = () => ws.send(JSON.stringify({ type: "subscribe", machineIds: [machineId] }));
    } catch {
      // ignore
    }

    return () => {
      alive = false;
      ac.abort();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [machineId]);

  useEffect(() => {
    if (!Number.isInteger(machineId) || machineId <= 0) return;
    let alive = true;
    let loading = false;
    const ac = new AbortController();
    const loadUptime = () => {
      if (loading) return;
      loading = true;
      void apiFetch<UptimeSummary>(`/api/machines/${machineId}/uptime?hours=${uptimeHours}&bucketMin=5`, {
        signal: ac.signal,
      })
        .then((res) => {
          if (alive) setUptime(res);
        })
        .catch(() => {})
        .finally(() => {
          loading = false;
        });
    };
    loadUptime();
    const timer = window.setInterval(() => {
      if (!document.hidden) loadUptime();
    }, 60_000);
    return () => {
      alive = false;
      ac.abort();
      window.clearInterval(timer);
    };
  }, [machineId, uptimeHours]);

  const uptimeBucketsEl = useMemo(() => {
    if (!uptime) return null;
    const fmt = new Intl.DateTimeFormat(undefined, {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    return uptime.buckets.map((b) => (
      <div
        key={b.at}
        title={`${fmt.format(b.at)} · ${b.state === "up" ? "在线" : b.state === "warn" ? "可能掉线" : "离线"}`}
        className={`h-3 rounded-sm border border-white/[0.06] ${
          b.state === "up" ? "bg-emerald-400" : b.state === "warn" ? "bg-amber-400" : "bg-rose-500"
        }`}
      />
    ));
  }, [uptime]);

  const last = metrics.length ? metrics[metrics.length - 1] : null;
  const prev = metrics.length >= 2 ? metrics[metrics.length - 2] : null;
  const cpu = last ? last.cpuUsage : null;
  const memP = last ? pct(last.memUsed, last.memTotal) : null;
  const diskP = last ? pct(last.diskUsed, last.diskTotal) : null;
  const cpuValue = meterValue(cpu);
  const memValue = meterValue(memP);
  const diskValue = meterValue(diskP);
  const cpuLevel = fractionLevel(cpu);
  const memLevel = fractionLevel(memP);
  const diskLevel = fractionLevel(diskP);
  const dt = last && prev ? (last.at - prev.at) / 1000 : 0;
  const rxBps = last && prev && dt > 0 ? Math.max(0, (last.netRxBytes - prev.netRxBytes) / dt) : 0;
  const txBps = last && prev && dt > 0 ? Math.max(0, (last.netTxBytes - prev.netTxBytes) / dt) : 0;

  const agentCmd = useMemo(() => {
    if (!setup?.wsUrl || !setup.agentKey) return `./yaws-agent -url ws://<主控IP>:3001/ws/agent -id ${machineId} -key <agentKey>`;
    return `./yaws-agent -url ${setup.wsUrl} -id ${machineId} -key ${setup.agentKey}`;
  }, [machineId, setup?.agentKey, setup?.wsUrl]);

  const configCmd = useMemo(() => {
    return `./yaws-agent -config yaws-agent-${machineId}.json`;
  }, [machineId]);

  const sysRows = useMemo(() => {
    if (!machine) return [];
    const os = (machine.osVersion ? `${machine.osName ?? ""} ${machine.osVersion}` : machine.osName ?? "").trim();
    return [
      ["主机名", (machine.hostname ?? "").trim() || "—"],
      ["系统", os || "—"],
      ["内核", (machine.kernelVersion ?? "").trim() || "—"],
      ["架构", (machine.arch ?? "").trim() || "—"],
      ["CPU 型号", (machine.cpuModel ?? "").trim() || "—"],
      ["核心数", machine.cpuCores ? String(machine.cpuCores) : "—"],
    ] as Array<[string, string]>;
  }, [machine]);

  if (!Number.isInteger(machineId) || machineId <= 0) {
    return <div className="yaws-card p-4">bad machine id</div>;
  }

  if (!machine) {
    return (
      <div className="yaws-card p-4">
        <div className="mb-2 font-extrabold">
          {machineLoading ? "正在加载机器..." : machineLoadError ? "加载机器失败" : "机器不存在"}
        </div>
        {machineLoadError ? <div className="mb-3 text-sm text-rose-300/80">{machineLoadError}</div> : null}
        <Link className="yaws-btn inline-flex" to="/app">
          返回
        </Link>
      </div>
    );
  }

  const left = daysLeft(machine.expiresAt);
  const sshOk = !!(
    (machine.sshHost ?? "").trim() &&
    (machine.sshUser ?? "").trim() &&
    ((machine.sshAuthType ?? "password") === "key" ? !!machine.sshHasKey : !!machine.sshHasPassword)
  );

  return (
    <div className="grid gap-3">
      <div className="yaws-card p-4">
        <div className="mb-2 flex items-start gap-3">
          <div className="flex-1">
            <div className="text-lg font-extrabold">{machine.name}</div>
            <div className="text-xs text-white/40">
              ID: {machine.id} · Last seen: {fmtTime(machine.lastSeenAt)}
            </div>
          </div>
          <span className="inline-flex items-center gap-2 rounded-full border border-white/[0.06] bg-white/5 px-2 py-1 text-xs text-white/50">
            <span className={machine.online ? "yaws-dot-online" : "yaws-dot-offline"} />
            {machine.online ? "在线" : "离线"}
          </span>
          <Link className="yaws-btn" to={`/app/ping?machineId=${machine.id}`}>出口监控</Link>
          {sshOk ? (
            <Link
              className="yaws-btn"
              to="ssh"
              title="WebSSH"
              aria-label="WebSSH"
            >
              <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="h-5 w-5">
                <path d="M4 6h16v12H4V6Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                <path d="M7 10l3 2-3 2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M12 14h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </Link>
          ) : (
            <button
              className="rounded-lg border border-white/[0.06] bg-white/[0.03] px-3 py-2 text-sm text-white/30"
              title="未配置 SSH"
              aria-label="SSH 未配置"
              disabled
            >
              <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg" className="h-5 w-5">
                <path d="M4 6h16v12H4V6Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                <path d="M7 10l3 2-3 2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                <path d="M12 14h5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </button>
          )}
          <button
            className="yaws-btn"
            disabled={deleteBusy}
            onClick={async () => {
              if (!confirm("确认删除该机器及其指标数据？")) return;
              setDeleteBusy(true);
              setDeleteError(null);
              try {
                await apiFetch(`/api/machines/${machine.id}`, { method: "DELETE" });
                nav("/app", { replace: true });
              } catch (e: any) {
                setDeleteError(e?.message ?? "删除失败");
                setDeleteBusy(false);
              }
            }}
          >
            {deleteBusy ? "删除中..." : "删除"}
          </button>
        </div>

        {deleteError ? <div className="mt-3 yaws-alert-error">{deleteError}</div> : null}

        <div className="flex flex-wrap gap-2 text-xs text-white/50">
          <span className="yaws-badge border-amber-400/20 bg-amber-500/8 text-amber-300/80">
            到期：{machine.expiresAt ? new Date(machine.expiresAt).toLocaleDateString() : "—"}
            {left != null ? (
              <span className={`ml-1 ${left <= 10 ? "text-rose-300" : "text-amber-100"}`}>（{left} 天）</span>
            ) : (
              ""
            )}
          </span>
          <span className="yaws-badge border-emerald-400/20 bg-emerald-500/8 text-emerald-300/80">
            {cycleLabel(machine.billingCycle)} · {formatMoneyCents(machine.purchaseAmountCents)}
            {machine.autoRenew ? " · 自动续费" : ""}
          </span>
          <span className="yaws-badge border-teal-400/20 bg-teal-500/8 text-teal-300/80">
            账期流量：RX {formatBytes(machine.monthTraffic?.rxBytes ?? 0)} · TX {formatBytes(machine.monthTraffic?.txBytes ?? 0)}
          </span>
          {viaNames(allMachines, machine.id).length ? (
            <span className="yaws-badge border-sky-400/20 bg-sky-500/8 text-sky-300/80">
              {`经由 ${viaNames(allMachines, machine.id).join(" → ")}`}
            </span>
          ) : null}
        </div>

        {machine.notes ? <div className="mt-3 whitespace-pre-wrap text-sm text-white/50">{machine.notes}</div> : null}

        <div className="mt-3 grid grid-cols-1 gap-2 text-sm md:grid-cols-2">
          {sysRows.map(([k, v]) => (
            <div
              key={k}
              className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-black/20 px-3 py-2"
            >
              <div className="text-white/40">{k}</div>
              <div className="ml-3 text-right text-white/90">{v}</div>
            </div>
          ))}
        </div>

        {uptime ? (
          <div className="yaws-panel mt-3">
            <div className="mb-2 flex items-center gap-2">
              <div className="flex-1 text-sm font-semibold">在线率（SLA）</div>
              <select
                className="yaws-select text-xs"
                value={uptimeHours}
                onChange={(e) => setUptimeHours(Number(e.target.value))}
              >
                <option value={6}>近 6 小时</option>
                <option value={12}>近 12 小时</option>
                <option value={24}>近 24 小时</option>
                <option value={72}>近 3 天</option>
                <option value={168}>近 7 天</option>
              </select>
              <div className="text-xs text-white/40">{Math.round(uptime.upPct * 10000) / 100}%</div>
            </div>

            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-white/40">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-3 rounded-sm bg-emerald-400" />
                在线
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-3 rounded-sm bg-amber-400" />
                可能掉线
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-3 rounded-sm bg-rose-500" />
                离线
              </span>
              <span className="ml-auto text-white/50">每格 {uptime.bucketMin} 分钟</span>
            </div>

            <div className="grid grid-cols-[repeat(auto-fit,minmax(10px,1fr))] gap-1">
              {uptimeBucketsEl}
            </div>

            <div className="mt-2 text-xs text-white/50">
              统计口径：按探针上报间隔推断；当某段时间内没有新 metrics，则视为离线（阈值 {uptime.offlineAfterMin} 分钟）。
            </div>
          </div>
        ) : null}

        {monthRows.length ? (
          <div className="yaws-panel mt-3">
            <div className="mb-2 text-sm font-semibold">账期流量（按到期日重置）</div>
            <div className="grid grid-cols-1 gap-2 text-sm md:grid-cols-2">
              {monthRows.map((r) => (
                <div
                  key={r.month}
                  className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-white/5 px-3 py-2"
                >
                  <div className="text-white/40">{r.month}</div>
                  <div className="ml-3 text-right text-white/90">
                    RX {formatBytes(r.rxBytes)} · TX {formatBytes(r.txBytes)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="yaws-card p-4">
          <div className="mb-1 text-xs text-white/40">CPU</div>
          <div className="mb-2 flex items-end gap-2">
            <div className={`text-3xl font-black yaws-meter-value level-${cpuLevel}`}>{cpuValue == null ? "—" : `${cpuValue}%`}</div>
            <div className="flex-1" />
            <div className="text-xs text-white/40">{last ? new Date(last.at).toLocaleTimeString() : "—"}</div>
          </div>
          <UsageMeter percent={cpuValue} level={cpuLevel} label="CPU 使用率" />
          <div className="mt-2 text-xs text-white/40">
            load: {last ? `${last.load1.toFixed(2)} / ${last.load5.toFixed(2)} / ${last.load15.toFixed(2)}` : "—"}
          </div>
        </div>

        <div className="yaws-card p-4">
          <div className="mb-1 text-xs text-white/40">内存</div>
          <div className="mb-2 flex items-end gap-2">
            <div className="text-lg font-black">
              {last ? `${formatBytes(last.memUsed)} / ${formatBytes(last.memTotal)}` : "—"}
            </div>
            <div className="flex-1" />
            <div className={`text-xs yaws-meter-value level-${memLevel}`}>{memValue == null ? "—" : `${memValue}%`}</div>
          </div>
          <UsageMeter percent={memValue} level={memLevel} label="内存使用率" />
        </div>

        <div className="yaws-card p-4">
          <div className="mb-1 text-xs text-white/40">磁盘（/）</div>
          <div className="mb-2 flex items-end gap-2">
            <div className="text-lg font-black">
              {last ? `${formatBytes(last.diskUsed)} / ${formatBytes(last.diskTotal)}` : "—"}
            </div>
            <div className="flex-1" />
            <div className={`text-xs yaws-meter-value level-${diskLevel}`}>{diskValue == null ? "—" : `${diskValue}%`}</div>
          </div>
          <UsageMeter percent={diskValue} level={diskLevel} label="磁盘使用率" />
        </div>

        <div className="yaws-card p-4">
          <div className="mb-1 text-xs text-white/40">流量（累计）</div>
          <div className="text-sm text-white/80">
            <span className="text-cyan-200/90">RX: {last ? formatBytes(last.netRxBytes) : "—"}</span> ·{" "}
            <span className="text-cyan-200/90">TX: {last ? formatBytes(last.netTxBytes) : "—"}</span>
          </div>
          <div className="mt-1 text-sm text-white/80">
            <span className="text-violet-200/90">速度：RX {formatBps(rxBps)} · TX {formatBps(txBps)}</span>
          </div>
          <div className="mt-2 text-xs text-white/50">来自 `/proc/net/dev` 汇总（排除 lo）。</div>
        </div>

        <div className="yaws-card p-4">
          <div className="mb-1 text-xs text-white/40">连接数</div>
          <div className="text-sm text-white/80">
            <span className="text-sky-200/90">TCP: {last ? String(last.tcpConn ?? 0) : "—"}</span> ·{" "}
            <span className="text-amber-200/90">UDP: {last ? String(last.udpConn ?? 0) : "—"}</span>
          </div>
          <div className="mt-2 text-xs text-white/50">来自 `/proc/net/tcp*` + `/proc/net/udp*` 的条目数量。</div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div className="yaws-card p-4">
          <div className="mb-2 flex items-center gap-2">
            <div className="flex-1 font-extrabold">探针配置</div>
            <button
              className="yaws-btn"
              onClick={async () => {
                if (!setup?.downloadConfigUrl) return;
                const token = getToken();
                if (!token) return;
                const res = await fetch(setup.downloadConfigUrl, { headers: { authorization: `Bearer ${token}` } });
                if (!res.ok) return;
                const blob = await res.blob();
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `yaws-agent-${machineId}.json`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                URL.revokeObjectURL(url);
              }}
            >
              下载 config
            </button>
            <button
              className="yaws-btn"
              onClick={async () => {
                if (!confirm("重置 agentKey 会导致旧探针断连，继续？")) return;
                const r = await apiFetch<{ ok: true; agentKey: string }>(`/api/machines/${machineId}/reset-key`, {
                  method: "POST",
                });
                setSetup((prev) => (prev ? { ...prev, agentKey: r.agentKey } : prev));
              }}
            >
              重置 key
            </button>
          </div>

          <div className="mb-2">
            <AgentInstall machineId={machineId} />
          </div>

          {setup?.agentKey ? (
            <div className="grid gap-2">
              <div className="text-xs text-white/40">推荐：下载配置文件后直接运行（无需复制 agentKey）</div>
              <pre className="overflow-auto rounded-lg border border-white/[0.06] bg-black/30 p-3 text-xs">
                <code>{configCmd}</code>
              </pre>
              <div className="text-xs text-white/40">或直接命令行（已自动填充 agentKey）</div>
              <pre className="overflow-auto rounded-lg border border-white/[0.06] bg-black/30 p-3 text-xs">
                <code>{agentCmd}</code>
              </pre>
            </div>
          ) : (
            <div className="text-sm text-white/50">
              当前机器没有可导出的 agentKey（可能是旧数据）。点击"重置 key"生成新的。
            </div>
          )}
        </div>

        <div className="yaws-card p-4">
          <div className="mb-2 flex items-center gap-2">
            <div className="flex-1 font-extrabold">到期/续费（站内展示）</div>
            <button
              className="yaws-btn"
              onClick={() => {
                setEditing((v) => !v);
                setSaveError(null);
              }}
            >
              {editing ? "关闭编辑" : "编辑"}
            </button>
            <button
              className="yaws-btn-primary"
              onClick={async () => {
                const r = await apiFetch<{ ok: true; expiresAt: number }>(`/api/machines/${machineId}/renew`, {
                  method: "POST",
                  body: JSON.stringify({ cycle: machine.billingCycle, count: 1 }),
                });
                setMachine((prev) => (prev ? { ...prev, expiresAt: r.expiresAt } : prev));
                setEditExpiresDate(new Date(r.expiresAt).toISOString().slice(0, 10));
              }}
            >
              按周期续费 1 次
            </button>
          </div>

          {saveError ? (
            <div className="yaws-alert-error mb-2">{saveError}</div>
          ) : null}

          {!editing ? (
            <div className="grid gap-2 text-sm text-white/80">
              <div>到期：{machine.expiresAt ? new Date(machine.expiresAt).toLocaleString() : "—"} {left != null ? `（${left} 天）` : ""}</div>
              <div>购买金额：{formatMoneyCents(machine.purchaseAmountCents)}</div>
              <div>计费周期：{cycleLabel(machine.billingCycle)}</div>
              <div>自动续费：{machine.autoRenew ? "开启" : "关闭"}</div>
              <div>
                SSH：
                {(machine.sshHost ?? "").trim() && (machine.sshUser ?? "").trim()
                  ? `${sshTarget(machine.sshUser ?? "", machine.sshHost ?? "", machine.sshPort ?? 22)} · ${(machine.sshAuthType ?? "password") === "key" ? "Key" : "Password"}`
                  : "未配置"}
                {sshOk ? (
                  <Link className="ml-2 text-sky-200/90 hover:underline" to="ssh">
                    打开 WebSSH
                  </Link>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="grid gap-3">
              <div>
                <div className="mb-1 text-xs text-white/40">名称</div>
                <input
                  className="yaws-input"
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-white/40">分组（可选）</div>
                <input
                  className="yaws-input"
                  value={editGroupName}
                  onChange={(e) => setEditGroupName(e.target.value)}
                  placeholder="例如：香港 / 东京 / AWS"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-white/40">探针连接地址</div>
                <input
                  className="yaws-input"
                  value={editAgentWsUrl}
                  onChange={(e) => setEditAgentWsUrl(e.target.value)}
                />
              </div>

              <div className="yaws-panel">
                <div className="mb-2 text-sm font-semibold">SSH（Web）</div>
                <input aria-hidden="true" tabIndex={-1} className="sr-only" autoComplete="username" name="ssh-autofill-username" data-lpignore="true" />
                <input aria-hidden="true" tabIndex={-1} className="sr-only" type="password" autoComplete="current-password" name="ssh-autofill-password" data-lpignore="true" />
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <div>
                    <div className="mb-1 text-xs text-white/40">Host</div>
                    <input
                      className="yaws-input"
                      value={editSshHost}
                      onChange={(e) => setEditSshHost(e.target.value)}
                      placeholder="例如：1.2.3.4 或 example.com"
                    />
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-white/40">Port</div>
                    <input
                      className="yaws-input"
                      type="number"
                      min={1}
                      max={65535}
                      value={editSshPort}
                      onChange={(e) => setEditSshPort(Number(e.target.value))}
                    />
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-white/40">用户名</div>
                    <input
                      className="yaws-input"
                      autoComplete="off"
                      name="ssh-user-id"
                      data-lpignore="true"
                      value={editSshUser}
                      onChange={(e) => setEditSshUser(e.target.value)}
                      placeholder="例如：root"
                    />
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-white/40">认证方式</div>
                    <select
                      className="yaws-select w-full text-sm"
                      value={editSshAuthType}
                      onChange={(e) => setEditSshAuthType(e.target.value as any)}
                    >
                      <option value="password">密码</option>
                      <option value="key">私钥</option>
                    </select>
                  </div>
                </div>

                {editSshAuthType === "password" ? (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center gap-2 text-xs text-white/40">
                      <div className="flex-1">密码（不会回显，留空表示不修改）</div>
                      <div className="text-white/50">{machine.sshHasPassword ? "已设置" : "未设置"}</div>
                    </div>
                    <input
                      className="yaws-input"
                      type="password"
                      autoComplete="new-password"
                      name="ssh-secret"
                      data-lpignore="true"
                      value={editSshPassword}
                      onChange={(e) => {
                        setEditSshPassword(e.target.value);
                        setClearSshPassword(false);
                      }}
                      placeholder={machine.sshHasPassword ? "********" : "请输入密码"}
                    />
                    <label className="mt-2 flex items-center gap-2 text-xs text-white/50">
                      <input
                        type="checkbox"
                        checked={clearSshPassword}
                        onChange={(e) => {
                          setClearSshPassword(e.target.checked);
                          if (e.target.checked) setEditSshPassword("");
                        }}
                      />
                      清空已保存的密码
                    </label>
                  </div>
                ) : (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center gap-2 text-xs text-white/40">
                      <div className="flex-1">私钥（PEM，留空表示不修改）</div>
                      <div className="text-white/50">{machine.sshHasKey ? "已设置" : "未设置"}</div>
                    </div>
                    <textarea
                      className="yaws-input font-mono text-xs"
                      autoComplete="off"
                      name="ssh-private-key"
                      data-lpignore="true"
                      style={{ minHeight: 120, resize: "vertical" }}
                      value={editSshPrivateKey}
                      onChange={(e) => {
                        setEditSshPrivateKey(e.target.value);
                        setClearSshKey(false);
                      }}
                      placeholder={machine.sshHasKey ? "(已保存，粘贴新私钥以更新)" : "粘贴私钥内容"}
                    />
                    <label className="mt-2 flex items-center gap-2 text-xs text-white/50">
                      <input
                        type="checkbox"
                        checked={clearSshKey}
                        onChange={(e) => {
                          setClearSshKey(e.target.checked);
                          if (e.target.checked) setEditSshPrivateKey("");
                        }}
                      />
                      清空已保存的私钥
                    </label>
                  </div>
                )}

                <div className="mt-2 text-xs text-white/50">提示：SSH 连接由主控发起，请确保主控能访问该 Host:Port。</div>
                <div className="mt-3">
                  <div className="mb-1 text-xs text-white/40">
                    中转主机（内网机器只能被某台服务器访问时选择）
                  </div>
                  <select
                    className="yaws-select w-full text-sm"
                    value={editVia}
                    onChange={(e) => setEditVia(Number(e.target.value))}
                  >
                    <option value={0}>直连（默认）</option>
                    {viaCandidates(allMachines, machineId, editVia).map((host) => (
                      <option key={host.id} value={host.id}>
                        {host.name} (#{host.id})
                      </option>
                    ))}
                  </select>
                  <div className="mt-1 text-xs text-white/35">
                    选择后，终端、文件、探针安装都会先 SSH 到中转主机再由它转发；两台主机的主机指纹都需要确认。
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs text-white/40">到期日期</div>
                  <input
                    className="yaws-input"
                    type="date"
                    value={editExpiresDate}
                    onChange={(e) => setEditExpiresDate(e.target.value)}
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs text-white/40">购买金额（元）</div>
                  <input
                    className="yaws-input"
                    type="number"
                    min={0}
                    step={0.01}
                    value={editPurchaseAmount}
                    onChange={(e) => setEditPurchaseAmount(Number(e.target.value))}
                  />
                </div>
                <div>
                  <div className="mb-1 text-xs text-white/40">计费周期</div>
                  <select
                    className="yaws-select w-full text-sm"
                    value={editBillingCycle}
                    onChange={(e) => setEditBillingCycle(e.target.value as any)}
                  >
                    <option value="month">月付</option>
                    <option value="quarter">季付</option>
                    <option value="half_year">半年付</option>
                    <option value="year">年付</option>
                    <option value="two_year">两年付</option>
                    <option value="three_year">三年付</option>
                  </select>
                </div>
                <div className="flex items-end">
                  <label className="flex items-center gap-2 text-sm text-white/80">
                    <input type="checkbox" checked={editAutoRenew} onChange={(e) => setEditAutoRenew(e.target.checked)} />
                    自动续费（仅站内展示）
                  </label>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <div className="flex-1" />
                <button
                  className="yaws-btn-primary"
                  onClick={async () => {
                    setSaveError(null);
                    try {
                      const expiresAt = editExpiresDate ? new Date(`${editExpiresDate}T00:00:00`).getTime() : null;
                      await apiFetch(`/api/machines/${machineId}`, {
                        method: "PUT",
                        body: JSON.stringify({
                          name: editName,
                          groupName: editGroupName,
                          agentWsUrl: editAgentWsUrl,
                          sshHost: editSshHost,
                          sshPort: editSshPort,
                          sshUser: editSshUser,
                          sshAuthType: editSshAuthType,
                          viaMachineId: editVia,
                          ...(clearSshPassword ? { sshPassword: "" } : editSshPassword ? { sshPassword: editSshPassword } : {}),
                          ...(clearSshKey ? { sshPrivateKey: "" } : editSshPrivateKey ? { sshPrivateKey: editSshPrivateKey } : {}),
                          expiresAt,
                          purchaseAmount: editPurchaseAmount,
                          billingCycle: editBillingCycle,
                          autoRenew: editAutoRenew,
                        }),
                      });
                      setMachine((prev) =>
                        prev
                          ? {
                              ...prev,
                              name: editName,
                              groupName: editGroupName,
                              agentWsUrl: editAgentWsUrl,
                              sshHost: editSshHost,
                              sshPort: editSshPort,
                              sshUser: editSshUser,
                              sshAuthType: editSshAuthType,
                              viaMachineId: editVia,
                              viaName:
                                allMachines.find((x) => x.id === editVia)?.name ?? "",
                              sshHasPassword: clearSshPassword ? false : editSshPassword ? true : !!prev.sshHasPassword,
                              sshHasKey: clearSshKey ? false : editSshPrivateKey ? true : !!prev.sshHasKey,
                              expiresAt,
                              purchaseAmountCents: Math.round(editPurchaseAmount * 100),
                              billingCycle: editBillingCycle,
                              autoRenew: editAutoRenew ? 1 : 0,
                            }
                          : prev
                      );
                      setEditSshPassword("");
                      setEditSshPrivateKey("");
                      setClearSshPassword(false);
                      setClearSshKey(false);
                      setEditing(false);
                    } catch (e: any) {
                      setSaveError(e?.message ?? "保存失败");
                    }
                  }}
                >
                  保存
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="yaws-card p-4">
        <div className="mb-2 flex items-end gap-2">
          <div className="flex-1">
            <div className="font-extrabold">最近指标</div>
            <div className="text-xs text-white/40">最近 {metrics.length} 条</div>
          </div>
        </div>
        <div className="overflow-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="text-white/40">
                <th className="px-2 py-2 text-left">时间</th>
                <th className="px-2 py-2 text-right">CPU</th>
                <th className="px-2 py-2 text-right">内存</th>
                <th className="px-2 py-2 text-right">磁盘</th>
                <th className="px-2 py-2 text-right">RX</th>
                <th className="px-2 py-2 text-right">TX</th>
                <th className="px-2 py-2 text-right">RX/s</th>
                <th className="px-2 py-2 text-right">TX/s</th>
                <th className="px-2 py-2 text-right">load(1m)</th>
              </tr>
            </thead>
            <tbody>
              {metrics
                .slice()
                .reverse()
                .slice(0, 80)
                .map((m, idx, arr) => {
                  const next = idx + 1 < arr.length ? arr[idx + 1] : null; // older sample
                  const dt = next ? (m.at - next.at) / 1000 : 0;
                  const rx = next && dt > 0 ? Math.max(0, (m.netRxBytes - next.netRxBytes) / dt) : 0;
                  const tx = next && dt > 0 ? Math.max(0, (m.netTxBytes - next.netTxBytes) / dt) : 0;
                  return (
                    <tr key={m.at} className="border-t border-white/[0.06]">
                    <td className="px-2 py-2">{new Date(m.at).toLocaleString()}</td>
                    <td className="px-2 py-2 text-right">{Math.round(m.cpuUsage * 100)}%</td>
                    <td className="px-2 py-2 text-right">
                      {formatBytes(m.memUsed)} / {formatBytes(m.memTotal)}
                    </td>
                    <td className="px-2 py-2 text-right">
                      {formatBytes(m.diskUsed)} / {formatBytes(m.diskTotal)}
                    </td>
                    <td className="px-2 py-2 text-right">{formatBytes(m.netRxBytes)}</td>
                    <td className="px-2 py-2 text-right">{formatBytes(m.netTxBytes)}</td>
                    <td className="px-2 py-2 text-right">{formatBps(rx)}</td>
                    <td className="px-2 py-2 text-right">{formatBps(tx)}</td>
                    <td className="px-2 py-2 text-right">{m.load1.toFixed(2)}</td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
        {loc?.state?.createdAgentKey ? (
          <div className="yaws-alert-success mt-3 text-white/80">
            已创建 agentKey：<code className="text-white">{String(loc.state.createdAgentKey)}</code>（建议立刻下载 config 保存）
          </div>
        ) : null}
      </div>
    </div>
  );
}
