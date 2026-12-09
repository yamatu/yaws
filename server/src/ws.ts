import type { IncomingMessage } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import { memo, type Db } from "./db.js";
import { verifyAgentKey, type JwtUser } from "./auth.js";
import { currentUser } from "./http.js";
import { terminalSocket, type TerminalSession } from "./ssh-terminal.js";
import { randomUUID } from "node:crypto";
import type { PingResult } from "./ping.js";
import { billingMonthBoundsUtc } from "./billing.js";

type UiClient = {
  ws: WebSocket;
  userId: number;
  subscribedMachineIds: Set<number> | null;
};

type AgentClient = {
  ws: WebSocket;
  machineId: number;
  capabilities: string[];
};

type PendingMetricWrite = {
  machineId: number;
  at: number;
  cpuUsage: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRx: number;
  netTx: number;
  tcpConn: number;
  udpConn: number;
  l1: number;
  l5: number;
  l15: number;
  hasNet: boolean;
};

type AuthedUpgradeRequest = IncomingMessage & {
  __yawsUser?: JwtUser;
  __yawsToken?: string;
};

function browserToken(req: IncomingMessage) {
  const protocol = req.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim()).find((p) => p.startsWith("bearer."));
  return protocol?.slice(7) ?? "";
}

function remoteIp(req: IncomingMessage): string {
  return req.socket?.remoteAddress ?? "unknown";
}

function isOriginAllowed(req: IncomingMessage, corsOrigin?: string): boolean {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) return false;
  if (corsOrigin && origin === corsOrigin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.host !== host) return false;
    // Match scheme when forwarded/encrypted info is present to prevent
    // http:// downgrade origins on an https:// deployment.
    const xfProto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
    const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    if (xfProto === "https" || encrypted) {
      return parsed.protocol === "https:";
    }
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function attachWebSockets(opts: {
  server: import("node:http").Server;
  db: Db;
  jwtSecret: string;
  agentKeySecret: string;
  previousAgentKeySecret?: string;
  corsOrigin?: string;
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, handleProtocols: (protocols) => protocols.has("yaws") ? "yaws" : false });
  const uiClients = new Set<UiClient>();
  const agents = new Map<number, AgentClient>();
  const sshSessions = new Map<string, TerminalSession>();
  const browserUsers = new Map<WebSocket, { id: number; version: number }>();
  const browserTokens = new Map<WebSocket, string>();
  let pendingAgentHandshakes = 0;
  const MAX_PENDING_AGENT_HANDSHAKES = 200;
  const MAX_TOTAL_CLIENTS = 1000;
  const agentAuthFailures = new Map<string, { count: number; resetAt: number }>();

  function isAgentIpBlocked(ip: string, now: number): boolean {
    const rec = agentAuthFailures.get(ip);
    if (!rec) return false;
    if (now >= rec.resetAt) {
      agentAuthFailures.delete(ip);
      return false;
    }
    return rec.count >= 30;
  }

  function recordAgentAuthFailure(ip: string, now: number) {
    if (agentAuthFailures.size > 2000) agentAuthFailures.clear();
    const rec = agentAuthFailures.get(ip);
    if (!rec || now >= rec.resetAt) {
      agentAuthFailures.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
    } else {
      rec.count += 1;
    }
  }

  opts.db.prepare("UPDATE ssh_sessions SET ended_at = ?, status = 'closed', reason = 'server_restarted' WHERE ended_at IS NULL").run(Date.now());
  const pendingPings = new Map<string, { ws: WebSocket; finish: (result: PingResult) => void }>();

  // Batch incoming agent metrics into a single SQLite transaction every 1s
  // instead of 4 autocommit transactions per sample (~20x lower WAL write rate).
  const metricQueue: PendingMetricWrite[] = [];
  const lastTouchWrite = new Map<number, number>();
  let flushTimer: NodeJS.Timeout | null = null;

  const flushBatchTx = opts.db.transaction((batch: PendingMetricWrite[]) => {
    const touchStmt = memo(
      opts.db,
      "UPDATE machines SET last_seen_at = ?, online = 1 WHERE id = ? AND deleted_at IS NULL",
    );
    const insertMetricStmt = memo(
      opts.db,
      `INSERT INTO metrics (
         machine_id, at,
         cpu_usage, mem_used, mem_total, disk_used, disk_total,
         net_rx_bytes, net_tx_bytes,
         tcp_conn, udp_conn,
         load_1, load_5, load_15
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const existsStmt = memo(
      opts.db,
      "SELECT 1 as ok FROM machines WHERE id = ? AND deleted_at IS NULL",
    );

    const touchedNow = new Map<number, number>();
    for (const item of batch) {
      const prevTouch = lastTouchWrite.get(item.machineId) ?? 0;
      if (item.at - prevTouch >= 15_000) {
        const res = touchStmt.run(item.at, item.machineId);
        if (res.changes === 0) continue;
        touchedNow.set(item.machineId, item.at);
      } else {
        if (!existsStmt.get(item.machineId)) continue;
      }
      insertMetricStmt.run(
        item.machineId,
        item.at,
        item.cpuUsage,
        item.memUsed,
        item.memTotal,
        item.diskUsed,
        item.diskTotal,
        item.netRx,
        item.netTx,
        item.tcpConn,
        item.udpConn,
        item.l1,
        item.l5,
        item.l15,
      );
      if (item.hasNet) {
        updateBillingMonthTraffic(opts.db, item.machineId, item.at, item.netRx, item.netTx);
      }
    }
    for (const [id, at] of touchedNow) lastTouchWrite.set(id, at);
  });

  function flushMetrics() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!metricQueue.length || !opts.db.open) {
      metricQueue.length = 0;
      return;
    }
    const batch = metricQueue.splice(0, metricQueue.length);
    try {
      flushBatchTx(batch);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("[ws] batched metric flush failed", e);
    }
  }

  function scheduleMetricFlush() {
    if (metricQueue.length >= 64) {
      flushMetrics();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(flushMetrics, 1000);
    flushTimer.unref();
  }

  // Password/HMAC verification is expensive (bcrypt fallback for legacy agent keys), so the
  // number of concurrent agent handshakes is bounded. Connections beyond the cap are told to
  // back off instead of queueing unbounded CPU work.
  const MAX_CONCURRENT_KEY_CHECKS = 8;
  let keyChecks = 0;
  function probeMachine(machineId: number, target: string, signal?: AbortSignal): Promise<PingResult> {
    const agent = agents.get(machineId);
    const failed = (error: string) => ({ at: Date.now(), latencyMs: null, error });
    if (!agent || agent.ws.readyState !== WebSocket.OPEN) return Promise.resolve(failed("agent_offline"));
    if (!agent.capabilities.includes("ping-v1")) return Promise.resolve(failed("agent_upgrade_required"));
    if (pendingPings.size >= 32 || agent.ws.bufferedAmount > 256 * 1024) return Promise.resolve(failed("agent_busy"));
    return new Promise((resolve) => {
      const requestId = randomUUID();
      const abort = () => finish(failed("cancelled"));
      const timer = setTimeout(() => finish(failed("agent_timeout")), 7000);
      const finish = (result: PingResult) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); pendingPings.delete(requestId); resolve(result); };
      pendingPings.set(requestId, { ws: agent.ws, finish });
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      agent.ws.send(JSON.stringify({ type: "ping", requestId, target }), (err) => { if (err) finish(failed("agent_offline")); });
    });
  }

  opts.server.on("upgrade", (req: AuthedUpgradeRequest, socket, head) => {
    if (!opts.db.open) { socket.destroy(); return; }
    let url: URL;
    try { url = new URL(req.url ?? "/", `http://${req.headers.host}`); } catch { socket.destroy(); return; }
    if (url.pathname !== "/ws/ui" && url.pathname !== "/ws/agent" && url.pathname !== "/ws/ssh") {
      socket.destroy();
      return;
    }

    // Separate slot caps so unauthenticated /ws/agent connection floods can never
    // lock administrators out of /ws/ui or /ws/ssh.
    if (url.pathname === "/ws/agent") {
      if (pendingAgentHandshakes >= MAX_PENDING_AGENT_HANDSHAKES || wss.clients.size >= MAX_TOTAL_CLIENTS) {
        socket.destroy();
        return;
      }
      if (isAgentIpBlocked(remoteIp(req), Date.now())) {
        socket.destroy();
        return;
      }
    } else {
      if (wss.clients.size >= MAX_TOTAL_CLIENTS + 100) { socket.destroy(); return; }
      const token = browserToken(req);
      if (!isOriginAllowed(req, opts.corsOrigin)) { socket.destroy(); return; }
      if (!token) {
        socket.destroy();
        return;
      }
      try {
        const user = currentUser(opts.db, token, opts.jwtSecret);
        if (user.role !== "admin") {
          socket.destroy();
          return;
        }
        req.__yawsUser = user;
        req.__yawsToken = token;
      } catch {
        socket.destroy();
        return;
      }
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (url.pathname !== "/ws/agent") {
        const user = req.__yawsUser;
        const token = req.__yawsToken;
        if (!user || !token) {
          ws.close(1008, "invalid_token");
          return;
        }
        browserUsers.set(ws, { id: user.id, version: user.version ?? 0 });
        browserTokens.set(ws, token);
      }
      ws.once("close", () => { browserUsers.delete(ws); browserTokens.delete(ws); });
      ws.on("error", () => ws.terminate());
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws, req: AuthedUpgradeRequest) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (url.pathname === "/ws/ui") handleUi(ws, req);
    else if (url.pathname === "/ws/agent") handleAgent(ws, req);
    else handleSsh(ws, req);
  });

  function handleSsh(ws: WebSocket, req: AuthedUpgradeRequest) {
    const user = req.__yawsUser;
    if (!user) { ws.close(1008, "invalid_token"); return; }
    try { terminalSocket(ws, opts.db, opts.agentKeySecret, user, sshSessions); }
    catch { ws.close(1008, "invalid_token"); }
  }

  function handleUi(ws: WebSocket, req: AuthedUpgradeRequest) {
    const user = req.__yawsUser;
    if (!user) {
      ws.close(1008, "invalid_token");
      return;
    }

    const client: UiClient = { ws, userId: user.id, subscribedMachineIds: null };
    uiClients.add(client);

    ws.on("message", (data) => {
      try {
        const msg = UiMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (msg.type === "subscribe") {
          client.subscribedMachineIds = new Set(msg.machineIds);
          ws.send(JSON.stringify({ type: "subscribed", machineIds: msg.machineIds }));
        }
      } catch {
        ws.send(JSON.stringify({ type: "error", error: "bad_message" }));
      }
    });

    ws.on("close", () => uiClients.delete(client));
    ws.send(JSON.stringify({ type: "hello", userId: user.id }));
  }

  function handleAgent(ws: WebSocket, req: IncomingMessage) {
    let machineId: number | null = null;
    let authenticating = false;
    let lastMetricAt = 0;
    const ip = remoteIp(req);
    pendingAgentHandshakes += 1;
    let handshakeDone = false;
    const finishHandshakeSlot = () => {
      if (handshakeDone) return;
      handshakeDone = true;
      pendingAgentHandshakes = Math.max(0, pendingAgentHandshakes - 1);
    };

    const authTimeout = setTimeout(() => {
      if (machineId == null) ws.close(1008, "hello timeout");
    }, 10_000);
    authTimeout.unref();

    ws.on("message", async (data) => {
      try {
        const msg = AgentMessageSchema.parse(JSON.parse(data.toString("utf8")));
        if (msg.type === "hello") {
          if (machineId != null || authenticating) {
            ws.close(1008, "duplicate hello");
            return;
          }
          const now = Date.now();
          if (isAgentIpBlocked(ip, now)) {
            ws.send(JSON.stringify({ type: "error", error: "auth_failed" }));
            ws.close(1008, "auth_failed");
            return;
          }
          authenticating = true;
          const row = memo(
            opts.db,
            "SELECT id, agent_key_hash, interval_sec FROM machines WHERE id = ? AND deleted_at IS NULL",
          ).get(msg.machineId) as { id: number; agent_key_hash: string; interval_sec: number } | undefined;
          if (!row) {
            recordAgentAuthFailure(ip, now);
            ws.send(JSON.stringify({ type: "error", error: "auth_failed" }));
            ws.close(1008, "auth_failed");
            return;
          }
          if (keyChecks >= MAX_CONCURRENT_KEY_CHECKS) {
            ws.send(JSON.stringify({ type: "error", error: "agent_busy" }));
            ws.close(1013, "busy");
            return;
          }
          keyChecks += 1;
          let keyOk = false;
          try {
            keyOk = await verifyAgentKey(msg.key, row.agent_key_hash, opts.agentKeySecret);
            if (
              !keyOk &&
              opts.previousAgentKeySecret &&
              opts.previousAgentKeySecret !== opts.agentKeySecret &&
              !row.agent_key_hash.startsWith("$2")
            ) {
              keyOk = await verifyAgentKey(msg.key, row.agent_key_hash, opts.previousAgentKeySecret);
            }
          } finally {
            keyChecks -= 1;
          }
          if (ws.readyState !== WebSocket.OPEN) return;
          if (!keyOk) {
            recordAgentAuthFailure(ip, Date.now());
            ws.send(JSON.stringify({ type: "error", error: "auth_failed" }));
            ws.close(1008, "auth_failed");
            return;
          }

          const connectedAt = Date.now();
          memo(
            opts.db,
            `UPDATE machines
             SET online = 1,
                 last_seen_at = ?,
                 hostname = COALESCE(NULLIF(?, ''), hostname),
                 os_name = COALESCE(NULLIF(?, ''), os_name),
                 os_version = COALESCE(NULLIF(?, ''), os_version),
                 arch = COALESCE(NULLIF(?, ''), arch),
                 kernel_version = COALESCE(NULLIF(?, ''), kernel_version),
                 cpu_model = COALESCE(NULLIF(?, ''), cpu_model),
                 cpu_cores = COALESCE(?, cpu_cores)
             WHERE id = ? AND deleted_at IS NULL`
          ).run(
            connectedAt,
            msg.hostname ?? "",
            msg.osName ?? "",
            msg.osVersion ?? "",
            msg.arch ?? "",
            msg.kernelVersion ?? "",
            msg.cpuModel ?? "",
            msg.cpuCores ?? null,
            row.id
          );
          lastTouchWrite.set(row.id, connectedAt);

          machineId = row.id;
          authenticating = false;
          clearTimeout(authTimeout);
          finishHandshakeSlot();
          const previous = agents.get(machineId);
          agents.set(machineId, { ws, machineId, capabilities: msg.capabilities ?? [] });
          if (previous && previous.ws !== ws) previous.ws.close(1000, "replaced");

          broadcastUi({
            type: "machine_status",
            machineId,
            online: true,
            lastSeenAt: connectedAt,
          });
          ws.send(JSON.stringify({ type: "hello_ok", machineId, intervalSec: row.interval_sec }));
          return;
        }

        if (msg.type === "ping_result") {
          if (machineId == null || agents.get(machineId)?.ws !== ws) return;
          const pending = pendingPings.get(msg.requestId);
          if (pending?.ws === ws) pending.finish({ at: Date.now(), latencyMs: msg.error ? null : msg.latencyMs,
            error: msg.error || (msg.latencyMs == null ? "timeout_or_unreachable" : null) });
          return;
        }

        if (msg.type === "metrics") {
          if (machineId == null) {
            ws.send(JSON.stringify({ type: "error", error: "not_helloed" }));
            return;
          }

          if (agents.get(machineId)?.ws !== ws) return;
          const at = Date.now();
          if (at - lastMetricAt < 1000) return;
          lastMetricAt = at;
          const netRx = msg.net?.rxBytes ?? 0;
          const netTx = msg.net?.txBytes ?? 0;
          const tcpConn = msg.conn?.tcp ?? 0;
          const udpConn = msg.conn?.udp ?? 0;
          const l1 = msg.load?.l1 ?? 0;
          const l5 = msg.load?.l5 ?? 0;
          const l15 = msg.load?.l15 ?? 0;

          metricQueue.push({
            machineId,
            at,
            cpuUsage: msg.cpu.usage,
            memUsed: msg.mem.used,
            memTotal: msg.mem.total,
            diskUsed: msg.disk.used,
            diskTotal: msg.disk.total,
            netRx,
            netTx,
            tcpConn,
            udpConn,
            l1,
            l5,
            l15,
            hasNet: Boolean(msg.net),
          });
          scheduleMetricFlush();

          // Only compute billing traffic preview for live UI when someone is watching.
          if (uiClients.size > 0) {
            const monthTraffic = msg.net
              ? previewBillingMonthTraffic(opts.db, machineId, at, netRx, netTx)
              : null;
            broadcastUi({
              type: "metrics",
              machineId,
              metric: {
                at,
                cpu: msg.cpu,
                mem: msg.mem,
                disk: msg.disk,
                net: msg.net,
                conn: msg.conn,
                load: msg.load,
              },
              ...(monthTraffic ? { monthTraffic } : {}),
            });
          }
        }
      } catch {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "error", error: "bad_message" }));
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimeout);
      finishHandshakeSlot();
      for (const pending of pendingPings.values()) if (pending.ws === ws) pending.finish({ at: Date.now(), latencyMs: null, error: "agent_offline" });
      if (machineId == null) return;
      const agent = agents.get(machineId);
      if (agent?.ws !== ws) return;
      agents.delete(machineId);
      lastTouchWrite.delete(machineId);
      if (!opts.db.open) return;
      memo(opts.db, "UPDATE machines SET online = 0 WHERE id = ? AND deleted_at IS NULL").run(machineId);
      broadcastUi({ type: "machine_status", machineId, online: false, lastSeenAt: Date.now() });
    });
  }

  function broadcastUi(message: unknown) {
    if (uiClients.size === 0) return;
    const payload = JSON.stringify(message);
    for (const client of uiClients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (message && typeof message === "object" && "machineId" in (message as any)) {
        const machineId = (message as any).machineId as number;
        if (client.subscribedMachineIds && !client.subscribedMachineIds.has(machineId)) continue;
      }
      if (client.ws.bufferedAmount > 1024 * 1024) { client.ws.terminate(); continue; }
      client.ws.send(payload);
    }
  }

  function closeAgent(machineId: number, code = 1001, reason = "machine_deleted") {
    for (const session of sshSessions.values()) {
      if (session.machineId === machineId || session.viaIds?.includes(machineId)) {
        session.close(reason);
      }
    }
    const agent = agents.get(machineId);
    if (!agent) return;
    try {
      agent.ws.close(code, reason);
    } catch {
      agents.delete(machineId);
    }
  }

  function closeSshSession(id: string) {
    const session = sshSessions.get(id);
    if (!session) return false;
    session.close("closed_by_operator");
    return true;
  }

  function closeUser(userId: number) {
    for (const session of sshSessions.values()) if (session.userId === userId) session.close("credentials_changed");
    for (const [ws, info] of browserUsers) if (info.id === userId) ws.close(1008, "credentials_changed");
  }

  function activeSessionCounts(): Map<number, number> {
    const counts = new Map<number, number>();
    for (const session of sshSessions.values()) {
      counts.set(session.machineId, (counts.get(session.machineId) ?? 0) + 1);
    }
    return counts;
  }

  const alive = new WeakSet<WebSocket>();
  wss.on("connection", (ws) => { alive.add(ws); ws.on("pong", () => alive.add(ws)); });
  const heartbeat = setInterval(() => {
    const checkUserStmt = opts.db.open
      ? memo(opts.db, "SELECT id, role, auth_version as version FROM users WHERE id = ?")
      : null;
    for (const ws of wss.clients) {
      if (!opts.db.open || !checkUserStmt) { ws.terminate(); continue; }
      const info = browserUsers.get(ws);
      if (info) {
        // Verify user still exists, is admin, and auth_version hasn't been revoked.
        // Avoids killing active WebSSH terminals just because the original JWT
        // was superseded by sliding renewal.
        const row = checkUserStmt.get(info.id) as { id: number; role: string; version: number } | undefined;
        if (!row || row.role !== "admin" || row.version !== info.version) {
          ws.close(1008, "invalid_token");
          continue;
        }
      }
      if (!alive.has(ws)) { ws.terminate(); continue; }
      alive.delete(ws);
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();
  opts.server.on("close", () => {
    clearInterval(heartbeat);
    flushMetrics();
    for (const ws of wss.clients) ws.terminate();
    wss.close();
  });
  function pingCapability(machineId: number): "ready" | "offline" | "upgrade_required" {
    const agent = agents.get(machineId);
    if (!agent || agent.ws.readyState !== WebSocket.OPEN) return "offline";
    return agent.capabilities.includes("ping-v1") ? "ready" : "upgrade_required";
  }
  return { closeAgent, closeSshSession, probeMachine, closeUser, pingCapability, flushMetrics, activeSessionCounts };
}

function previewBillingMonthTraffic(db: Db, machineId: number, at: number, netRx: number, netTx: number) {
  const state = memo(
    db,
    `SELECT
       anchor_day as anchorDay,
       period_key as periodKey,
       start_at as startAt,
       end_at as endAt,
       last_at as lastAt,
       last_rx_bytes as lastRx,
       last_tx_bytes as lastTx,
       usage_rx_bytes as usageRx,
       usage_tx_bytes as usageTx
     FROM traffic_cycles_state WHERE machine_id = ?`,
  ).get(machineId) as
    | {
        anchorDay: number;
        periodKey: string;
        startAt: number;
        endAt: number;
        lastAt: number;
        lastRx: number;
        lastTx: number;
        usageRx: number;
        usageTx: number;
      }
    | undefined;
  if (!state) return null;
  const bounds = billingMonthBoundsUtc(at, state.anchorDay || 1);
  if (state.periodKey !== bounds.periodKey) {
    return { month: bounds.periodKey, startAt: bounds.startAt, endAt: bounds.endAt, rxBytes: 0, txBytes: 0, updatedAt: at };
  }
  let usageRx = state.usageRx;
  let usageTx = state.usageTx;
  if (at >= state.lastAt) {
    usageRx += netRx >= state.lastRx ? netRx - state.lastRx : netRx;
    usageTx += netTx >= state.lastTx ? netTx - state.lastTx : netTx;
  }
  return { month: state.periodKey, startAt: state.startAt, endAt: state.endAt, rxBytes: usageRx, txBytes: usageTx, updatedAt: at };
}

function updateBillingMonthTraffic(db: Db, machineId: number, at: number, netRx: number, netTx: number) {
  const now = Date.now();
  const state = memo(
    db,
    `SELECT
       anchor_day as anchorDay,
       period_key as periodKey,
       start_at as startAt,
       end_at as endAt,
       last_at as lastAt,
       last_rx_bytes as lastRx,
       last_tx_bytes as lastTx,
       usage_rx_bytes as usageRx,
       usage_tx_bytes as usageTx
     FROM traffic_cycles_state WHERE machine_id = ?`,
  ).get(machineId) as
    | {
        anchorDay: number;
        periodKey: string;
        startAt: number;
        endAt: number;
        lastAt: number;
        lastRx: number;
        lastTx: number;
        usageRx: number;
        usageTx: number;
      }
    | undefined;

  let anchorDay = state?.anchorDay ?? 0;
  if (!anchorDay) {
    const row = memo(
      db,
      "SELECT billing_anchor_day as anchorDay FROM machines WHERE id = ? AND deleted_at IS NULL",
    ).get(machineId) as { anchorDay: number } | undefined;
    anchorDay = row?.anchorDay ?? 1;
    if (!anchorDay) anchorDay = 1;
  }

  const bounds = billingMonthBoundsUtc(at, anchorDay);

  if (!state || state.periodKey !== bounds.periodKey) {
    memo(db,
      `INSERT INTO traffic_cycles_state (
         machine_id, anchor_day, period_key, start_at, end_at,
         last_at, last_rx_bytes, last_tx_bytes, usage_rx_bytes, usage_tx_bytes, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(machine_id) DO UPDATE SET
         anchor_day = excluded.anchor_day,
         period_key = excluded.period_key,
         start_at = excluded.start_at,
         end_at = excluded.end_at,
         last_at = excluded.last_at,
         last_rx_bytes = excluded.last_rx_bytes,
         last_tx_bytes = excluded.last_tx_bytes,
         usage_rx_bytes = 0,
         usage_tx_bytes = 0,
         updated_at = excluded.updated_at`
    ).run(machineId, bounds.anchorDay, bounds.periodKey, bounds.startAt, bounds.endAt, at, netRx, netTx, now);

    memo(db,
      `INSERT INTO traffic_cycles (machine_id, period_key, start_at, end_at, rx_bytes, tx_bytes, updated_at)
       VALUES (?, ?, ?, ?, 0, 0, ?)
       ON CONFLICT(machine_id, period_key) DO UPDATE SET
         start_at = excluded.start_at,
         end_at = excluded.end_at,
         updated_at = excluded.updated_at`
    ).run(machineId, bounds.periodKey, bounds.startAt, bounds.endAt, now);

    return { month: bounds.periodKey, startAt: bounds.startAt, endAt: bounds.endAt, rxBytes: 0, txBytes: 0, updatedAt: now };
  }

  if (at < state.lastAt) {
    return { month: state.periodKey, startAt: state.startAt, endAt: state.endAt, rxBytes: state.usageRx, txBytes: state.usageTx, updatedAt: state.lastAt };
  }

  let usageRx = state.usageRx;
  let usageTx = state.usageTx;

  if (netRx >= state.lastRx) usageRx += netRx - state.lastRx;
  else usageRx += netRx;

  if (netTx >= state.lastTx) usageTx += netTx - state.lastTx;
  else usageTx += netTx;

  memo(db,
    `UPDATE traffic_cycles_state
     SET period_key = ?, start_at = ?, end_at = ?,
         last_at = ?, last_rx_bytes = ?, last_tx_bytes = ?,
         usage_rx_bytes = ?, usage_tx_bytes = ?, updated_at = ?
     WHERE machine_id = ?`
  ).run(bounds.periodKey, bounds.startAt, bounds.endAt, at, netRx, netTx, usageRx, usageTx, now, machineId);

  memo(db,
    `INSERT INTO traffic_cycles (machine_id, period_key, start_at, end_at, rx_bytes, tx_bytes, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(machine_id, period_key) DO UPDATE SET
       start_at = excluded.start_at,
       end_at = excluded.end_at,
       rx_bytes = excluded.rx_bytes,
       tx_bytes = excluded.tx_bytes,
       updated_at = excluded.updated_at`
  ).run(machineId, bounds.periodKey, bounds.startAt, bounds.endAt, usageRx, usageTx, now);

  return { month: bounds.periodKey, startAt: bounds.startAt, endAt: bounds.endAt, rxBytes: usageRx, txBytes: usageTx, updatedAt: now };
}

const UiMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), machineIds: z.array(z.number().int().positive()).max(10_000) }),
]);

const AgentMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ping_result"), requestId: z.string().uuid(), latencyMs: z.number().min(0).max(60000).nullable(), error: z.enum(["bad_target", "ping_unavailable", "timeout_or_unreachable", "invalid_result", "agent_busy"]).optional() }),
  z.object({
    type: z.literal("hello"),
    machineId: z.number().int().positive(),
    key: z.string().min(1).max(4096),
    hostname: z.string().max(255).optional(),
    osName: z.string().max(255).optional(),
    osVersion: z.string().max(255).optional(),
    arch: z.string().max(64).optional(),
    kernelVersion: z.string().max(255).optional(),
    cpuModel: z.string().max(512).optional(),
    cpuCores: z.number().int().nonnegative().optional(),
    capabilities: z.array(z.string().max(32)).max(16).optional(),
  }),
  z.object({
    type: z.literal("metrics"),
    at: z.number().int().optional(),
    cpu: z.object({ usage: z.number().min(0).max(1) }),
    mem: z.object({ used: z.number().int().nonnegative(), total: z.number().int().positive() }),
    disk: z.object({ used: z.number().int().nonnegative(), total: z.number().int().positive() }),
    net: z
      .object({ rxBytes: z.number().int().nonnegative(), txBytes: z.number().int().nonnegative() })
      .optional(),
    conn: z.object({ tcp: z.number().int().nonnegative(), udp: z.number().int().nonnegative() }).optional(),
    load: z.object({ l1: z.number().nonnegative(), l5: z.number().nonnegative(), l15: z.number().nonnegative() }).optional(),
  }),
]);
