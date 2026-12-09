import express, { type Request } from "express";
import cors from "cors";
import { jsonBody } from "./json-body.js";
import path from "node:path";
import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
import os from "node:os";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { loadEnv, parseTrustProxy } from "./env.js";
import { memo, openDb } from "./db.js";
import { authMiddleware, clearSessionCookie, currentUser, readCookie, SESSION_COOKIE, setSessionCookie } from "./http.js";
import { hashAgentKey, hashPassword, needsRenewal, signToken, verifyPassword } from "./auth.js";
import { attachWebSockets } from "./ws.js";
import { z } from "zod";
import { decryptText, encryptText } from "./crypto.js";
import { createPingService } from "./ping.js";
import { workspaceRouter } from "./workspace.js";
import { aiRouter, streamModel } from "./ai.js";
import { OfficialModels } from "./ai-official.js";
import { TelegramAi } from "./telegram-ai.js";
import { assertVia, detachViaChildren, WorkspaceError, shellQuote, sshHostname } from "./ssh.js";
import { certificateRouter, startCertificateScheduler } from "./certificates.js";
import { agentBinaryHandler } from "./agent-release.js";
import { agentInstallRouter } from "./agent-install.js";
import { billingMonthBoundsUtc } from "./billing.js";
import { ttlKeyedStore, ttlStore } from "./cache.js";
import { computeUptimeBuckets, normalizeUptimeOptions } from "./uptime.js";

const env = loadEnv();
const db = openDb(env.DATABASE_PATH);
const agentKeySecret = env.AGENT_KEY_SECRET ?? env.JWT_SECRET;
const previousAgentKeySecret = env.AGENT_KEY_SECRET_PREVIOUS;const MACHINE_DELETE_METRICS_BATCH = 1000;
const METRICS_PRUNE_BATCH = 2000;
const LOGIN_ATTEMPT_WINDOW_MS = 10 * 60_000;
const LOGIN_MAX_FAILURES = 20;
const DUMMY_PASSWORD_HASH = "$2a$12$/wQ5jIvg0j0acNviV2e8Le6RuFF3IjDaXcmV7/hMkJ0Pz7eQzqKTy";

if (previousAgentKeySecret && previousAgentKeySecret !== agentKeySecret) {
  rotateStoredSecrets(previousAgentKeySecret, agentKeySecret);
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", parseTrustProxy(env.TRUST_PROXY));
app.use(jsonBody());
app.use("/api", (_req, res, next) => { res.setHeader("cache-control", "no-store"); next(); });
app.use((req, res, next) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-permitted-cross-domain-policies", "none");
  res.setHeader("cross-origin-opener-policy", "same-origin");
  res.setHeader("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  // The SPA only ever loads same-origin assets; inline styles are needed because the UI
  // sets element styles dynamically. Keep this list in sync with the dashboard features.
  const reqHost = String(req.get("host") ?? "").trim();
  const wsSelf = /^[A-Za-z0-9._:\[\]-]+$/.test(reqHost)
    ? ` ${req.secure ? "wss" : "ws"}://${reqHost}`
    : "";
  res.setHeader(
    "content-security-policy",
    [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "img-src 'self' data: blob:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self'",
      "font-src 'self' data:",
      `connect-src 'self'${wsSelf}${corsOrigin ? ` ${corsOrigin}` : ""}`,
      "worker-src 'self' blob:",
      "manifest-src 'self'",
    ].join("; ")
  );
  // Only advertise HSTS when Express considers the request HTTPS (respects TRUST_PROXY).
  if (req.secure)
    res.setHeader("strict-transport-security", "max-age=15552000; includeSubDomains");
  next();
});

// Lightweight gzip response compression for JSON and static text assets (>1 KB)
// so large API payloads & bundles stay snappy even without proxy gzip.
app.use((req, res, next) => {
  const accept = String(req.headers["accept-encoding"] ?? "");
  if (!/\bgzip\b/i.test(accept)) return next();
  if (
    req.path.includes("/stream") ||
    req.path.endsWith("/chat") ||
    req.path.endsWith("/download") ||
    req.path.endsWith("/backup") ||
    req.path.includes("/install-agent") ||
    req.path.startsWith("/api/agent/binary/")
  ) {
    return next();
  }
  const origJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    const raw = JSON.stringify(body);
    if (raw.length < 1024 || res.headersSent) return origJson(body);
    zlib.gzip(Buffer.from(raw, "utf8"), { level: 5 }, (err, compressed) => {
      if (res.headersSent) return;
      if (err) {
        origJson(body);
        return;
      }
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("content-encoding", "gzip");
      res.setHeader("vary", "Accept-Encoding");
      res.setHeader("content-length", String(compressed.length));
      res.end(compressed);
    });
    return res;
  }) as typeof res.json;
  next();
});

let isRestoring = false;
let restoreUploadInFlight = false;
const loginFailures = new Map<string, { count: number; windowStartedAt: number }>();

// Password verification is CPU bound (bcrypt cost 12). Requests wait for a free slot in
// FIFO order instead of being rejected outright, so a burst of unauthenticated requests
// cannot lock the administrator out with four cheap requests.
const PASSWORD_CHECK_LIMIT = 4;
const PASSWORD_QUEUE_LIMIT = 64;
const PASSWORD_CHECK_TIMEOUT_MS = 10_000;
let passwordChecks = 0;
const passwordWaiters: Array<{ grant: () => void }> = [];

function acquirePasswordSlot(): Promise<boolean> {
  if (passwordChecks < PASSWORD_CHECK_LIMIT) {
    passwordChecks += 1;
    return Promise.resolve(true);
  }
  if (passwordWaiters.length >= PASSWORD_QUEUE_LIMIT) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout;
    const entry = {
      grant: () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      },
    };
    timer = setTimeout(() => {
      const index = passwordWaiters.indexOf(entry);
      if (index >= 0) passwordWaiters.splice(index, 1);
      if (settled) return;
      settled = true;
      resolve(false);
    }, PASSWORD_CHECK_TIMEOUT_MS);
    timer.unref();
    passwordWaiters.push(entry);
  });
}

function releasePasswordSlot() {
  const next = passwordWaiters.shift();
  if (next) {
    // Hand the slot over without touching the in-flight counter.
    next.grant();
    return;
  }
  if (passwordChecks > 0) passwordChecks -= 1;
}

app.use(["/api/auth/login", "/api/auth/bootstrap", "/api/me/credentials"], (_req, res, next) => {
  void acquirePasswordSlot().then((granted) => {
    if (!granted) return res.status(429).json({ error: "too_many_attempts" });
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      releasePasswordSlot();
    };
    res.once("finish", release);
    res.once("close", release);
    next();
  });
});

function asyncRoute(fn: (req: Request, res: express.Response, next: express.NextFunction) => Promise<any>) {
  return (req: Request, res: express.Response, next: express.NextFunction) => {
    fn(req, res, next).catch(next);
  };
}

function rotateStoredSecrets(previousSecret: string, currentSecret: string) {
  let rotatedValues = 0;
  let skippedValues = 0;

  const rotateValue = (payload: string) => {
    if (!payload) return { payload, plaintext: null as string | null, rotated: false };
    try {
      return { payload, plaintext: decryptText(payload, currentSecret), rotated: false };
    } catch {
      try {
        const plaintext = decryptText(payload, previousSecret);
        rotatedValues += 1;
        return { payload: encryptText(plaintext, currentSecret), plaintext, rotated: true };
      } catch {
        skippedValues += 1;
        return { payload, plaintext: null as string | null, rotated: false };
      }
    }
  };

  const rotate = db.transaction(() => {
    const machines = db
      .prepare(
        `SELECT
           id,
           agent_key_hash as agentKeyHash,
           agent_key_enc as agentKeyEnc,
           ssh_password_enc as sshPasswordEnc,
           ssh_key_enc as sshKeyEnc
         FROM machines`
      )
      .all() as Array<{
      id: number;
      agentKeyHash: string;
      agentKeyEnc: string;
      sshPasswordEnc: string;
      sshKeyEnc: string;
    }>;
    const updateMachine = db.prepare(
      `UPDATE machines
       SET agent_key_hash = ?, agent_key_enc = ?, ssh_password_enc = ?, ssh_key_enc = ?, updated_at = ?
       WHERE id = ?`
    );

    for (const machine of machines) {
      const agentKey = rotateValue(machine.agentKeyEnc);
      const sshPassword = rotateValue(machine.sshPasswordEnc);
      const sshKey = rotateValue(machine.sshKeyEnc);
      const agentKeyHash = agentKey.plaintext
        ? hashAgentKey(agentKey.plaintext, currentSecret)
        : machine.agentKeyHash;
      const changed =
        agentKey.rotated ||
        sshPassword.rotated ||
        sshKey.rotated ||
        agentKeyHash !== machine.agentKeyHash;
      if (!changed) continue;
      updateMachine.run(
        agentKeyHash,
        agentKey.payload,
        sshPassword.payload,
        sshKey.payload,
        Date.now(),
        machine.id
      );
    }

    const encryptedSettingKeys = [
      "telegram_token_enc",
      "ai_config_enc",
      "ai_profiles_enc",
      "mcp_servers_enc",
      "extensions_enc",
      "cert_cf_token_enc",
      "cert_cf_key_enc",
    ];
    const updateSetting = db.prepare("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?");
    for (const key of encryptedSettingKeys) {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
      if (!row?.value) continue;
      const rotated = rotateValue(row.value);
      if (rotated.rotated) updateSetting.run(rotated.payload, Date.now(), key);
    }
    const prefixedSettings = db
      .prepare(
        "SELECT key, value FROM settings WHERE key LIKE 'telegram_ai_session_%' OR key LIKE 'ai_official_auth_%'",
      )
      .all() as Array<{ key: string; value: string }>;
    for (const row of prefixedSettings) {
      const rotated = rotateValue(row.value);
      if (rotated.rotated) updateSetting.run(rotated.payload, Date.now(), row.key);
    }
    const updateRun = db.prepare(
      "UPDATE ai_runs SET prompt=?, result=?, trace=?, usage=?, steers=? WHERE id=?",
    );
    for (const run of db
      .prepare("SELECT id, prompt, result, trace, usage, steers FROM ai_runs")
      .all() as Array<{ id: string; prompt: string; result: string; trace: string; usage: string; steers: string }>) {
      const p = rotateValue(run.prompt);
      const r = rotateValue(run.result);
      const tr = rotateValue(run.trace);
      const u = rotateValue(run.usage);
      const st = rotateValue(run.steers);
      if (p.rotated || r.rotated || tr.rotated || u.rotated || st.rotated) {
        updateRun.run(p.payload, r.payload, tr.payload, u.payload, st.payload, run.id);
      }
    }
    const updateProposal = db.prepare(
      "UPDATE ai_proposals SET before_text=?, after_text=?, result=? WHERE id=?",
    );
    for (const proposal of db
      .prepare("SELECT id, before_text, after_text, result FROM ai_proposals")
      .all() as Array<{ id: string; before_text: string; after_text: string; result: string }>) {
      const b = rotateValue(proposal.before_text);
      const a = rotateValue(proposal.after_text);
      const resField = rotateValue(proposal.result);
      if (b.rotated || a.rotated || resField.rotated) {
        updateProposal.run(b.payload, a.payload, resField.payload, proposal.id);
      }
    }
    const updateConv = db.prepare("UPDATE ai_conversations SET summary=? WHERE id=?");
    for (const conv of db
      .prepare("SELECT id, summary FROM ai_conversations WHERE summary != ''")
      .all() as Array<{ id: string; summary: string }>) {
      const s = rotateValue(conv.summary);
      if (s.rotated) updateConv.run(s.payload, conv.id);
    }
    const updateImage = db.prepare("UPDATE ai_images SET data=? WHERE id=?");
    for (const img of db
      .prepare("SELECT id, data FROM ai_images")
      .all() as Array<{ id: string; data: string }>) {
      const d = rotateValue(img.data);
      if (d.rotated) updateImage.run(d.payload, img.id);
    }
  });

  rotate();
  // eslint-disable-next-line no-console
  console.log(`[security] rotated ${rotatedValues} encrypted values; skipped ${skippedValues}`);
}

function loginAttemptKey(req: Request) {
  // Use the proxy-aware client address: behind the documented nginx setup the socket address
  // is the proxy itself, which would give every user one shared failure budget (and let any
  // single attacker lock everybody out). TRUST_PROXY decides how req.ip is derived.
  return req.ip || req.socket.remoteAddress || "unknown";
}

function loginRetryAfterMs(key: string, now: number) {
  const state = loginFailures.get(key);
  if (!state) return 0;
  const elapsed = now - state.windowStartedAt;
  if (elapsed >= LOGIN_ATTEMPT_WINDOW_MS) {
    loginFailures.delete(key);
    return 0;
  }
  return state.count >= LOGIN_MAX_FAILURES ? LOGIN_ATTEMPT_WINDOW_MS - elapsed : 0;
}

function recordLoginFailure(key: string, now: number) {
  const state = loginFailures.get(key);
  if (!state || now - state.windowStartedAt >= LOGIN_ATTEMPT_WINDOW_MS) {
    loginFailures.set(key, { count: 1, windowStartedAt: now });
  } else {
    state.count += 1;
  }

  if (loginFailures.size > 5000) {
    for (const [entryKey, entry] of loginFailures) {
      if (now - entry.windowStartedAt >= LOGIN_ATTEMPT_WINDOW_MS) loginFailures.delete(entryKey);
    }
    while (loginFailures.size > 5000) {
      const oldestKey = loginFailures.keys().next().value as string | undefined;
      if (!oldestKey) break;
      loginFailures.delete(oldestKey);
    }
  }
}

let deletedMachineCleanupRunning = false;
let deletedMachineCleanupTimer: NodeJS.Timeout | null = null;

function scheduleDeletedMachineCleanup(delayMs = 0) {
  if (deletedMachineCleanupRunning || deletedMachineCleanupTimer) return;
  deletedMachineCleanupTimer = setTimeout(() => {
    deletedMachineCleanupTimer = null;
    void cleanupDeletedMachines();
  }, delayMs);
  deletedMachineCleanupTimer.unref();
}

async function cleanupDeletedMachines() {
  if (deletedMachineCleanupRunning) return;
  deletedMachineCleanupRunning = true;

  const nextMachine = db.prepare("SELECT id FROM machines WHERE deleted_at IS NOT NULL ORDER BY deleted_at ASC LIMIT 1");
  const deleteMetricsBatch = db.prepare(
    `DELETE FROM metrics
     WHERE id IN (
       SELECT id FROM metrics
       WHERE machine_id = ?
       ORDER BY at ASC
       LIMIT ?
     )`
  );
  const deleteMachine = db.prepare("DELETE FROM machines WHERE id = ? AND deleted_at IS NOT NULL");

  try {
    while (!isRestoring) {
      const row = nextMachine.get() as { id: number } | undefined;
      if (!row) break;

      const info = deleteMetricsBatch.run(row.id, MACHINE_DELETE_METRICS_BATCH);
      if (info.changes > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        continue;
      }

      deleteMachine.run(row.id);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[machines] deleted-machine cleanup failed", e);
  } finally {
    deletedMachineCleanupRunning = false;
    if (!isRestoring) {
      const remaining = nextMachine.get() as { id: number } | undefined;
      if (remaining) scheduleDeletedMachineCleanup(1000);
    }
  }
}
const DEV_CORS_ORIGIN = "http://localhost:5173";
// Cross-origin API/WebSocket access is only enabled when explicitly configured (or in the
// development setup, where the Vite dev server proxies to this process).
const corsOrigin = env.CORS_ORIGIN || (env.NODE_ENV === "production" ? "" : DEV_CORS_ORIGIN);
if (corsOrigin) {
  app.use(cors({ origin: corsOrigin, credentials: false }));
}

app.use((req, res, next) => {
  if (!isRestoring) return next();
  if (req.path === "/health") return next();
  return res.status(503).json({ error: "restarting" });
});

app.get("/health", (_req, res) => res.json({ ok: true }));

// Public on purpose: this is the same binary that GitHub/Gitee publish openly,
// and the target host needs it before it has any credential of its own.
app.get("/api/agent/binary/:asset", agentBinaryHandler(env));

const ALLOWED_BACKUP_TRIGGERS = new Set([
  "trg_metrics_after_insert",
  "trg_metrics_after_delete",
]);

function validateBackupDb(filePath: string) {
  const tmp = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const check = tmp.pragma("quick_check(1)", { simple: true });
    if (check !== "ok") throw new Error("bad_db");
    const triggers = tmp
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all() as Array<{ name: string }>;
    for (const tr of triggers) {
      if (!ALLOWED_BACKUP_TRIGGERS.has(tr.name)) throw new Error("bad_db");
    }
    const tables = new Set(
      tmp
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all()
        .map((r: any) => String(r.name))
    );
    const required = ["users", "machines", "metrics"];
    for (const t of required) {
      if (!tables.has(t)) throw new Error("schema_missing");
    }
    const users = (tmp.prepare("SELECT COUNT(*) as c FROM users").get() as any)?.c ?? 0;
    const machines = (tmp.prepare("SELECT COUNT(*) as c FROM machines").get() as any)?.c ?? 0;
    const metrics = (tmp.prepare("SELECT COUNT(*) as c FROM metrics").get() as any)?.c ?? 0;
    if (users < 1) throw new Error("no_users");
    return { users, machines, metrics };
  } finally {
    try {
      tmp.close();
    } catch {
      // ignore
    }
  }
}

function monthKeyUtc(at: number) {
  const d = new Date(at);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

// This payload only changes when a metric arrives, so a one second cache removes the
// incentive to hammer an endpoint that needs no credentials at all.
const publicSummary = ttlStore<{ machines: unknown[] }>(1000);
const publicMachineCache = ttlKeyedStore<number, unknown>(2000, 128);
const adminUptimeCache = ttlKeyedStore<string, ReturnType<typeof computeUptimeBuckets>>(30_000, 128);
const publicDashboardEnabled = !["0", "false", "off", "no"].includes(env.PUBLIC_DASHBOARD_ENABLED.trim().toLowerCase());

function invalidateSummaryCaches() {
  publicSummary.clear();
  publicMachineCache.clear();
}

app.get("/api/public/summary", (_req, res) => {
  if (!publicDashboardEnabled) return res.status(404).json({ error: "public_dashboard_disabled" });
  wsHub.flushMetrics();
  const cached = publicSummary.get();
  if (cached) return res.json(cached);
  const now = Date.now();
  const rows = memo(
    db,
    `SELECT
       m.id, m.name, m.online, m.last_seen_at as lastSeenAt,
       m.group_name as groupName,
       m.expires_at as expiresAt,
       m.billing_cycle as billingCycle,
       m.billing_anchor_day as anchorDay,
       m.auto_renew as autoRenew,
       tc.period_key as periodKey,
       tc.start_at as periodStartAt,
       tc.end_at as periodEndAt,
       tc.rx_bytes as periodRxBytes,
       tc.tx_bytes as periodTxBytes,
       x.at as metricAt,
       x.cpu_usage as cpuUsage,
       x.mem_used as memUsed, x.mem_total as memTotal,
       x.disk_used as diskUsed, x.disk_total as diskTotal,
       x.net_rx_bytes as netRxBytes, x.net_tx_bytes as netTxBytes,
       x.tcp_conn as tcpConn, x.udp_conn as udpConn,
       x.load_1 as load1, x.load_5 as load5, x.load_15 as load15
     FROM machines m
     LEFT JOIN traffic_cycles tc ON tc.machine_id = m.id AND tc.start_at <= ? AND tc.end_at > ?
     LEFT JOIN machine_latest_metrics x ON x.machine_id = m.id
     WHERE m.deleted_at IS NULL AND COALESCE(m.hide_from_public, 0) = 0
     ORDER BY m.sort_order ASC, m.id ASC`
  ).all(now, now);

  const payload = {
    machines: rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      online: r.online,
      lastSeenAt: r.lastSeenAt ?? null,
      groupName: r.groupName ?? "",
      expiresAt: r.expiresAt ?? null,
      billingCycle: r.billingCycle,
      autoRenew: r.autoRenew,
      monthTraffic: (() => {
        if (r.periodKey) {
          return {
            month: r.periodKey,
            startAt: r.periodStartAt,
            endAt: r.periodEndAt,
            rxBytes: r.periodRxBytes ?? 0,
            txBytes: r.periodTxBytes ?? 0,
          };
        }
        const b = billingMonthBoundsUtc(now, r.anchorDay ?? 1);
        return { month: b.periodKey, startAt: b.startAt, endAt: b.endAt, rxBytes: 0, txBytes: 0 };
      })(),
        latestMetric: r.metricAt
          ? {
              at: r.metricAt,
              cpuUsage: r.cpuUsage,
              memUsed: r.memUsed,
              memTotal: r.memTotal,
              diskUsed: r.diskUsed,
              diskTotal: r.diskTotal,
              netRxBytes: r.netRxBytes,
              netTxBytes: r.netTxBytes,
              tcpConn: r.tcpConn ?? 0,
              udpConn: r.udpConn ?? 0,
              load1: r.load1,
              load5: r.load5,
              load15: r.load15,
            }
          : null,
    })),
  };
  publicSummary.set(payload);
  res.json(payload);
});

app.get("/api/public/machines/:id", (req, res) => {
  if (!publicDashboardEnabled) return res.status(404).json({ error: "public_dashboard_disabled" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  wsHub.flushMetrics();
  const cached = publicMachineCache.get(id);
  if (cached) return res.json(cached);
  const now = Date.now();

  const m = memo(
    db,
    `SELECT
      machines.id, machines.name,
      machines.group_name as groupName,
      machines.billing_anchor_day as anchorDay,
      tc.period_key as periodKey,
      tc.start_at as periodStartAt,
      tc.end_at as periodEndAt,
      tc.rx_bytes as periodRxBytes,
      tc.tx_bytes as periodTxBytes,
      machines.expires_at as expiresAt,
      machines.billing_cycle as billingCycle,
      machines.auto_renew as autoRenew,
      machines.last_seen_at as lastSeenAt,
      machines.online
    FROM machines
    LEFT JOIN traffic_cycles tc ON tc.machine_id = machines.id AND tc.start_at <= ? AND tc.end_at > ?
    WHERE machines.id = ? AND machines.deleted_at IS NULL AND COALESCE(machines.hide_from_public, 0) = 0`
  ).get(now, now, id) as any | undefined;
  if (!m) return res.status(404).json({ error: "not_found" });

  const metrics = memo(
    db,
    `SELECT
       at,
       cpu_usage as cpuUsage,
       mem_used as memUsed, mem_total as memTotal,
       disk_used as diskUsed, disk_total as diskTotal,
       net_rx_bytes as netRxBytes, net_tx_bytes as netTxBytes,
       tcp_conn as tcpConn, udp_conn as udpConn,
       load_1 as load1, load_5 as load5, load_15 as load15
     FROM metrics WHERE machine_id = ? ORDER BY at DESC LIMIT 2`
  ).all(id) as any[];

  const payload = {
    machine: (() => {
      const { anchorDay, periodKey, periodStartAt, periodEndAt, periodRxBytes, periodTxBytes, ...rest } = m;
      const b = billingMonthBoundsUtc(now, anchorDay ?? 1);
      return {
        ...rest,
        expiresAt: m.expiresAt ?? null,
        lastSeenAt: m.lastSeenAt ?? null,
        monthTraffic: periodKey
          ? { month: periodKey, startAt: periodStartAt, endAt: periodEndAt, rxBytes: periodRxBytes ?? 0, txBytes: periodTxBytes ?? 0 }
          : { month: b.periodKey, startAt: b.startAt, endAt: b.endAt, rxBytes: 0, txBytes: 0 },
      };
    })(),
    metrics: metrics.reverse(),
  };
  publicMachineCache.set(id, payload);
  res.json(payload);
});

// Reuse normalized uptime buckets for 30s (5-minute buckets barely change faster)
// and normalize query floats before keying so cache-busting decimals cannot bypass it.
const publicUptime = ttlKeyedStore<string, ReturnType<typeof computeUptimeBuckets>>(30_000, 128);

app.get("/api/public/machines/:id/uptime", (req, res) => {
  if (!publicDashboardEnabled) return res.status(404).json({ error: "public_dashboard_disabled" });
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });

  const row = memo(
    db,
    "SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL AND COALESCE(hide_from_public, 0) = 0",
  ).get(id) as { id: number } | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  const norm = normalizeUptimeOptions({
    hours: Number((req.query as any).hours ?? 24),
    bucketMin: Number((req.query as any).bucketMin ?? 5),
    offlineAfterMin: Number(getSetting("telegram_offline_after_min") ?? "5"),
  });

  const key = `${id}:${norm.hours}:${norm.bucketMin}:${norm.offlineAfterMin}`;
  const cached = publicUptime.get(key);
  if (cached) return res.json(cached);

  wsHub.flushMetrics();
  const payload = computeUptimeBuckets(db, { machineId: id, ...norm });
  publicUptime.set(key, payload);
  res.json(payload);
});

app.post("/api/auth/bootstrap", asyncRoute(async (req, res) => {
  if (env.NODE_ENV === "production") {
    const expected = Buffer.from(env.BOOTSTRAP_TOKEN ?? "");
    const provided = Buffer.from(req.header("x-bootstrap-token") ?? "");
    if (expected.length < 16 || expected.length !== provided.length || !crypto.timingSafeEqual(expected, provided)) {
      return res.status(403).json({ error: "bootstrap_token_required" });
    }
  }
  const body = BootstrapSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  const count = db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
  if (count.c > 0) return res.status(409).json({ error: "already_bootstrapped" });

  const passwordHash = await hashPassword(body.data.password);
  const now = Date.now();
  const createAdmin = db.transaction(() => {
    const current = db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
    if (current.c > 0) return null;
    return db
      .prepare("INSERT INTO users (username, password_hash, role, created_at) VALUES (?, ?, 'admin', ?)")
      .run(body.data.username, passwordHash, now);
  });
  const info = createAdmin();
  if (!info) return res.status(409).json({ error: "already_bootstrapped" });

  return res.json({ ok: true, userId: Number(info.lastInsertRowid) });
}));

app.post("/api/auth/login", asyncRoute(async (req, res) => {
  const body = LoginSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  const username = body.data.username.trim();
  const attemptKey = loginAttemptKey(req);
  const now = Date.now();
  const userAttemptKey = `user:${username.toLowerCase()}`;
  const retryAfterMs = Math.max(
    loginRetryAfterMs(attemptKey, now),
    loginRetryAfterMs(userAttemptKey, now),
  );
  if (retryAfterMs > 0) {
    res.setHeader("retry-after", String(Math.ceil(retryAfterMs / 1000)));
    return res.status(429).json({ error: "too_many_attempts" });
  }

  const row = db
    .prepare("SELECT id, username, password_hash, role, auth_version as version FROM users WHERE username = ?")
    .get(username) as { id: number; username: string; password_hash: string; role: string; version: number } | undefined;

  const ok = await verifyPassword(body.data.password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (!row || !ok) {
    recordLoginFailure(attemptKey, now);
    recordLoginFailure(userAttemptKey, now);
    return res.status(401).json({ error: "invalid_credentials" });
  }

  loginFailures.delete(attemptKey);
  loginFailures.delete(userAttemptKey);
  const persist = body.data.remember !== false;
  const token = signToken(
    { id: row.id, username: row.username, role: row.role, version: row.version, persist },
    env.JWT_SECRET,
  );
  setSessionCookie(res, req, token, persist);
  return res.json({
    token,
    user: { id: row.id, username: row.username, role: row.role },
    persist,
  });
}));

app.post("/api/auth/logout", (req, res) => {
  const allDevices = Boolean((req.body as { allDevices?: unknown } | undefined)?.allDevices);
  const authHeader = req.header("authorization") ?? "";
  const m = authHeader.match(/^Bearer (.+)$/);
  const token = m?.[1] ?? readCookie(req, SESSION_COOKIE);
  if (allDevices && token) {
    try {
      const user = currentUser(db, token, env.JWT_SECRET);
      db.prepare("UPDATE users SET auth_version = auth_version + 1 WHERE id = ?").run(user.id);
      wsHub.closeUser(user.id);
    } catch {
      // Token already invalid; still clear cookie below.
    }
  }
  clearSessionCookie(res, req);
  return res.json({ ok: true });
});

const requireAuth = authMiddleware(env.JWT_SECRET, db);
function requireAdmin(req: Request, res: express.Response, next: express.NextFunction) {
  const user = (req as any).user as { id: number; username: string; role: string } | undefined;
  if (!user) return res.status(401).json({ error: "missing_token" });
  if (user.role !== "admin") return res.status(403).json({ error: "forbidden" });
  return next();
}

const pingService = createPingService(db, () => !isRestoring,
  (machineId, target, signal) => wsHub.probeMachine(machineId, target, signal),
  (machineId) => wsHub.pingCapability(machineId));
app.use("/api/ping", requireAuth, requireAdmin, pingService.router);
app.use("/api/machines", requireAuth, requireAdmin);
// Serves the installer options, the one-click install stream and the script file
// (the latter embeds the agent key, hence the same admin gate as the rest).
app.use("/api/machines", requireAuth, requireAdmin, agentInstallRouter(db, agentKeySecret, env));
app.use("/api/machines/:id/workspace", requireAuth, requireAdmin, workspaceRouter(db, agentKeySecret));
const officialModels = new OfficialModels(db, agentKeySecret);
app.use("/api/ai", requireAuth, requireAdmin, aiRouter(db, agentKeySecret, officialModels));
const telegramAi = new TelegramAi({
  db,
  secret: agentKeySecret,
  token: () => loadTelegramConfig().token,
  ready: () => !isRestoring,
  request: async (user, routePath, body, signal) => {
    const address = server.address();
    if (!address || typeof address === "string") throw new WorkspaceError(503, "server_not_ready");
    const timeout = AbortSignal.timeout(3 * 60 * 60_000 + 60_000);
    return fetch(`http://127.0.0.1:${address.port}/api/ai${routePath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${signToken(user, env.JWT_SECRET, 60)}`,
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  },
  stream: (config, body, signal, onDelta) => config.officialProvider
    ? officialModels.stream(config, body, signal, onDelta)
    : streamModel(config, body, signal, onDelta),
});
app.use("/api/admin/telegram/ai", requireAuth, requireAdmin, telegramAi.router);
app.use("/api/certificates", requireAuth, requireAdmin, certificateRouter(db, agentKeySecret, {
  CERT_EMAIL: process.env.CERT_EMAIL,
  CF_Token: process.env.CF_Token,
  CF_Account_ID: process.env.CF_Account_ID,
  CF_Key: process.env.CF_Key,
  CF_Email: process.env.CF_Email,
  CERT_CA_SERVER: process.env.CERT_CA_SERVER,
  CERT_USE_SERVER_CREDS: process.env.CERT_USE_SERVER_CREDS,
}));

app.get("/api/me", (req, res) => {
  const authHeader = req.header("authorization") ?? "";
  const bearerMatch = authHeader.match(/^Bearer (.+)$/);
  const cookieToken = readCookie(req, SESSION_COOKIE);
  const rawToken = bearerMatch?.[1] ?? cookieToken;
  const viaCookie = !bearerMatch && Boolean(cookieToken);
  if (!rawToken) return res.status(401).json({ error: "missing_token" });

  let verified;
  try {
    verified = currentUser(db, rawToken, env.JWT_SECRET);
  } catch {
    if (cookieToken) clearSessionCookie(res, req);
    return res.status(401).json({ error: "invalid_token" });
  }

  const user = { id: verified.id, username: verified.username, role: verified.role };
  const persist = verified.persist !== false;
  // A login that is still in use slides its expiry forward instead of expiring
  // while the operator is in the middle of something.
  const renew = needsRenewal(verified.exp)
    ? signToken({ ...user, version: verified.version ?? 0, persist }, env.JWT_SECRET)
    : null;
  const activeToken = renew ?? rawToken;

  if (renew) {
    setSessionCookie(res, req, renew, persist);
  } else if (!cookieToken) {
    // Backfill the HttpOnly cookie for already-signed-in browsers so reopening
    // the browser restores the session even if localStorage is evicted.
    const remainingSec = typeof verified.exp === "number"
      ? Math.max(60, Math.floor(verified.exp - Date.now() / 1000))
      : undefined;
    setSessionCookie(res, req, rawToken, persist, remainingSec);
  }

  if (renew || viaCookie) {
    return res.json({ user, token: activeToken, persist });
  }
  return res.json({ user, persist });
});

function getSetting(key: string) {
  const row = memo(db, "SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function setSetting(key: string, value: string) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, value, Date.now());
}

function delSetting(key: string) {
  db.prepare("DELETE FROM settings WHERE key = ?").run(key);
}

app.get("/api/admin/backup", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const token = crypto.randomUUID();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaws-bak-"));
  try { fs.chmodSync(tmpDir, 0o700); } catch { /* ignore on win32 */ }
  const tmpDb = path.join(tmpDir, `${token}.sqlite`);
  const gzipOut = String((req.query as any)?.gzip ?? "") === "1";
  const tmpOut = gzipOut ? `${tmpDb}.gz` : tmpDb;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  try {
    wsHub.flushMetrics();
    await db.backup(tmpDb);
    try { fs.chmodSync(tmpDb, 0o600); } catch { /* ignore */ }
    if (gzipOut) {
      await new Promise<void>((resolve, reject) => {
        const gz = zlib.createGzip({ level: 6 });
        const out = fs.createWriteStream(tmpOut, { mode: 0o600 });
        const input = fs.createReadStream(tmpDb);
        input.on("error", reject);
        out.on("finish", () => resolve());
        out.on("error", reject);
        gz.on("error", reject);
        input.pipe(gz).pipe(out);
      });
    }

    res.setHeader("content-type", gzipOut ? "application/gzip" : "application/octet-stream");
    res.setHeader(
      "content-disposition",
      `attachment; filename="yaws-backup-${ts}.sqlite${gzipOut ? ".gz" : ""}"`
    );
    const stream = fs.createReadStream(tmpOut);
    res.once("finish", cleanup);
    res.once("close", () => {
      stream.destroy();
      cleanup();
    });
    stream.on("error", () => {
      cleanup();
      if (!res.headersSent) res.status(500).end("read_failed");
      else res.destroy();
    });
    stream.pipe(res);
  } catch (e) {
    cleanup();
    // eslint-disable-next-line no-console
    console.error("[backup] failed", e);
    if (!res.headersSent) res.status(500).json({ error: "backup_failed" });
  }
}));

app.post("/api/admin/restore", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  if (restoreUploadInFlight || isRestoring) {
    return res.status(409).json({ error: "restore_in_progress" });
  }
  const ct = String(req.headers["content-type"] ?? "");
  if (!ct.startsWith("application/octet-stream")) return res.status(415).json({ error: "bad_content_type" });

  restoreUploadInFlight = true;
  const maxBytes = env.ADMIN_RESTORE_MAX_MB * 1024 * 1024;
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "yaws-res-"));
  try { fs.chmodSync(tmpDir, 0o700); } catch { /* ignore */ }
  const tmpUpload = path.join(tmpDir, `${crypto.randomUUID()}.upload`);
  const out = fs.createWriteStream(tmpUpload, { mode: 0o600 });

  let size = 0;
  let aborted = false;
  let shouldExitSoon = false;
  const cleanupDir = () => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  const exitSoon = (code: number) => {
    if (shouldExitSoon) return;
    shouldExitSoon = true;
    setTimeout(() => process.exit(code), 250).unref();
  };
  const abort = (code: number, err: string) => {
    if (aborted) return;
    aborted = true;
    if (!isRestoring) restoreUploadInFlight = false;
    try {
      req.destroy();
    } catch {
      // ignore
    }
    try {
      out.destroy();
    } catch {
      // ignore
    }
    cleanupDir();
    // If we already closed SQLite during restore, exit to let Docker restart with a fresh connection.
    if (isRestoring) exitSoon(1);
    if (!res.headersSent) return res.status(code).json({ error: err });
  };

  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxBytes && !aborted) abort(413, "file_too_large");
  });
  req.on("close", () => {
    if (!req.complete && !aborted && !isRestoring) {
      aborted = true;
      restoreUploadInFlight = false;
      try { out.destroy(); } catch { /* ignore */ }
      cleanupDir();
    }
  });
  req.on("error", () => {
    if (!aborted) abort(400, "upload_failed");
  });
  out.on("error", () => {
    if (!aborted) abort(500, "write_failed");
  });

  req.pipe(out);

  out.on("finish", () => {
    if (aborted) return;
    try {
      const head = Buffer.alloc(2);
      const fd0 = fs.openSync(tmpUpload, "r");
      fs.readSync(fd0, head, 0, 2, 0);
      fs.closeSync(fd0);
      const isGzip = head[0] === 0x1f && head[1] === 0x8b;

      const tmpDb = isGzip ? `${tmpUpload}.sqlite` : tmpUpload;
      if (isGzip) {
        // Decompress to sqlite file.
        const gunzip = zlib.createGunzip();
        const outDb = fs.createWriteStream(tmpDb, { mode: 0o600 });
        const uploadInput = fs.createReadStream(tmpUpload);
        let decompressedBytes = 0;
        gunzip.on("data", (chunk: Buffer) => {
          decompressedBytes += chunk.length;
          if (decompressedBytes <= maxBytes || aborted) return;
          gunzip.destroy();
          outDb.destroy();
          abort(413, "file_too_large");
        });
        uploadInput.pipe(gunzip).pipe(outDb);
        const done = () => {
          try {
            const fd = fs.openSync(tmpDb, "r");
            const header = Buffer.alloc(16);
            fs.readSync(fd, header, 0, 16, 0);
            fs.closeSync(fd);
            if (!header.toString("utf8").startsWith("SQLite format 3")) {
              return abort(400, "not_sqlite");
            }
            try {
              validateBackupDb(tmpDb);
            } catch (e: any) {
              const code =
                e?.message === "schema_missing" ? "schema_missing" : e?.message === "no_users" ? "no_users" : "bad_db";
              return abort(400, code);
            }
            doRestore(tmpDb);
          } catch (e) {
            // eslint-disable-next-line no-console
            console.error("[restore] validate failed", e);
            return abort(400, "not_sqlite");
          }
        };
        outDb.on("finish", () => {
          if (!aborted) done();
        });
        uploadInput.on("error", () => {
          if (!aborted) abort(400, "upload_failed");
        });
        outDb.on("error", () => {
          if (!aborted) abort(500, "write_failed");
        });
        gunzip.on("error", () => {
          if (!aborted) abort(400, "bad_gzip");
        });
        return;
      }

      // Validate raw sqlite upload.
      const fd = fs.openSync(tmpDb, "r");
      const header = Buffer.alloc(16);
      fs.readSync(fd, header, 0, 16, 0);
      fs.closeSync(fd);
      if (!header.toString("utf8").startsWith("SQLite format 3")) return abort(400, "not_sqlite");
      try {
        validateBackupDb(tmpDb);
      } catch (e: any) {
        const code = e?.message === "schema_missing" ? "schema_missing" : e?.message === "no_users" ? "no_users" : "bad_db";
        return abort(400, code);
      }

      const dbPath = env.DATABASE_PATH;
      const bak = `${dbPath}.bak-${ts}`;
      const wal = `${dbPath}-wal`;
      const shm = `${dbPath}-shm`;

      isRestoring = true;
      exitSoon(0);
      try {
        db.close();
      } catch {
        // ignore
      }

      try {
        if (fs.existsSync(dbPath)) fs.renameSync(dbPath, bak);
        if (fs.existsSync(wal)) fs.renameSync(wal, `${bak}-wal`);
        if (fs.existsSync(shm)) fs.renameSync(shm, `${bak}-shm`);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[restore] backup current db failed", e);
        return abort(500, "backup_current_failed");
      }

      try {
        replaceFile(tmpDb, dbPath);
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[restore] replace db failed", e);
        tryRollback(dbPath, bak);
        return abort(500, "replace_failed");
      } finally {
        cleanupDir();
      }

      res.json({ ok: true, restarting: true });
      return;
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error("[restore] failed", e);
      return abort(500, "restore_failed");
    }

    function replaceFile(src: string, dst: string) {
      const dir = path.dirname(dst);
      if (dir && dir !== "." && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      try {
        fs.renameSync(src, dst);
        return;
      } catch (e: any) {
        if (e?.code !== "EXDEV") throw e;
      }
      fs.copyFileSync(src, dst);
      try {
        fs.chmodSync(dst, 0o600);
      } catch {
        // ignore
      }
      fs.unlinkSync(src);
    }

    function tryRollback(dbPath: string, bak: string) {
      try {
        if (!fs.existsSync(dbPath) && fs.existsSync(bak)) fs.renameSync(bak, dbPath);
      } catch {
        // ignore
      }
      try {
        const wal = `${dbPath}-wal`;
        const shm = `${dbPath}-shm`;
        if (!fs.existsSync(wal) && fs.existsSync(`${bak}-wal`)) fs.renameSync(`${bak}-wal`, wal);
        if (!fs.existsSync(shm) && fs.existsSync(`${bak}-shm`)) fs.renameSync(`${bak}-shm`, shm);
      } catch {
        // ignore
      }
    }

    function doRestore(tmpDb: string) {
      try {
        const dbPath = env.DATABASE_PATH;
        const bak = `${dbPath}.bak-${ts}`;
        const wal = `${dbPath}-wal`;
        const shm = `${dbPath}-shm`;

        isRestoring = true;
        exitSoon(0);
        try {
          db.close();
        } catch {
          // ignore
        }

        try {
          if (fs.existsSync(dbPath)) fs.renameSync(dbPath, bak);
          if (fs.existsSync(wal)) fs.renameSync(wal, `${bak}-wal`);
          if (fs.existsSync(shm)) fs.renameSync(shm, `${bak}-shm`);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error("[restore] backup current db failed", e);
          return abort(500, "backup_current_failed");
        }

        try {
          replaceFile(tmpDb, dbPath);
        } catch (e) {
          // eslint-disable-next-line no-console
          console.error("[restore] replace db failed", e);
          tryRollback(dbPath, bak);
          return abort(500, "replace_failed");
        } finally {
          cleanupDir();
        }

        res.json({ ok: true, restarting: true });
        return;
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[restore] failed", e);
        return abort(500, "restore_failed");
      }
    }
  });
}));

const TelegramSettingsSchema = z.object({
  enabled: z.boolean().optional(),
  botToken: z.string().max(512).optional(),
  chatId: z.string().max(128).optional(),
  offlineAfterMin: z.number().int().min(1).max(1440).optional(),
  expiryWarnDays: z.number().int().min(0).max(3650).optional(),
  notifyOffline: z.boolean().optional(),
  notifyOnline: z.boolean().optional(),
  notifyExpiry: z.boolean().optional(),
});

app.get("/api/admin/telegram/settings", requireAuth, requireAdmin, (req, res) => {
  const tokenEnc = getSetting("telegram_token_enc");
  const token = tokenEnc ? decryptText(tokenEnc, agentKeySecret) : env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = getSetting("telegram_chat_id") ?? env.TELEGRAM_CHAT_ID ?? "";
  const enabledRaw = getSetting("telegram_enabled");
  const enabled = enabledRaw != null ? enabledRaw === "1" : !!(token && chatId);
  const offlineAfterMin = Number(getSetting("telegram_offline_after_min") ?? "5");
  const expiryWarnDays = Number(getSetting("telegram_expiry_warn_days") ?? "10");
  const notifyOffline = (getSetting("telegram_notify_offline") ?? "1") === "1";
  const notifyOnline = (getSetting("telegram_notify_online") ?? "1") === "1";
  const notifyExpiry = (getSetting("telegram_notify_expiry") ?? "1") === "1";

  const masked = token ? `${token.slice(0, 4)}...${token.slice(-4)}` : "";
  res.json({
    enabled,
    botTokenMasked: masked,
    chatId,
    offlineAfterMin: Number.isFinite(offlineAfterMin) ? offlineAfterMin : 5,
    expiryWarnDays: Number.isFinite(expiryWarnDays) ? expiryWarnDays : 10,
    notifyOffline,
    notifyOnline,
    notifyExpiry,
    configured: !!(token && chatId),
  });
});

app.put("/api/admin/telegram/settings", requireAuth, requireAdmin, (req, res) => {
  const body = TelegramSettingsSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  if (body.data.enabled != null) setSetting("telegram_enabled", body.data.enabled ? "1" : "0");
  if (body.data.offlineAfterMin != null) setSetting("telegram_offline_after_min", String(body.data.offlineAfterMin));
  if (body.data.expiryWarnDays != null) setSetting("telegram_expiry_warn_days", String(body.data.expiryWarnDays));
  if (body.data.notifyOffline != null) setSetting("telegram_notify_offline", body.data.notifyOffline ? "1" : "0");
  if (body.data.notifyOnline != null) setSetting("telegram_notify_online", body.data.notifyOnline ? "1" : "0");
  if (body.data.notifyExpiry != null) setSetting("telegram_notify_expiry", body.data.notifyExpiry ? "1" : "0");

  if (body.data.chatId != null) {
    const v = body.data.chatId.trim();
    if (!v) delSetting("telegram_chat_id");
    else setSetting("telegram_chat_id", v);
  }

  if (body.data.botToken != null) {
    const v = body.data.botToken.trim();
    if (!v) delSetting("telegram_token_enc");
    else setSetting("telegram_token_enc", encryptText(v, agentKeySecret));
  }

  res.json({ ok: true });
});

app.post("/api/admin/telegram/test", requireAuth, requireAdmin, asyncRoute(async (req, res) => {
  const body = z
    .object({ message: z.string().min(1).max(2000).optional() })
    .safeParse(req.body ?? {});
  if (!body.success) return res.status(400).json({ error: "bad_request" });
  try {
    const cfg = loadTelegramConfig();
    if (!cfg.token || !cfg.chatId) return res.status(409).json({ error: "telegram_not_configured" });
    const msg = body.data.message
      ? escapeHtml(body.data.message)
      : escapeHtml(`YAWS 测试通知：${new Date().toLocaleString()}`);
    await sendTelegram(cfg, msg);
    res.json({ ok: true });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error("[telegram] test failed", e);
    // Never echo a message that could contain the bot token (some HTTP clients put the
    // request URL into the error text) back to the browser.
    const detail = String(e instanceof Error ? e.message : e)
      .replace(/bot\d{4,}:[A-Za-z0-9_-]{10,}/gi, "bot***")
      .replace(/https?:\/\/\S+/gi, "<url>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    res.status(500).json({ error: detail || "send_failed" });
  }
}));

app.put("/api/me/credentials", requireAuth, asyncRoute(async (req, res) => {
  const body = MeCredentialsSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  const user = (req as any).user as { id: number; username: string; role: string };
  const now = Date.now();
  const credKey = `cred:${user.id}:${loginAttemptKey(req)}`;
  const retryAfterMs = loginRetryAfterMs(credKey, now);
  if (retryAfterMs > 0) {
    res.setHeader("retry-after", String(Math.ceil(retryAfterMs / 1000)));
    return res.status(429).json({ error: "too_many_attempts" });
  }
  const row = db
    .prepare("SELECT id, username, password_hash, role FROM users WHERE id = ?")
    .get(user.id) as { id: number; username: string; password_hash: string; role: string } | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  const ok = await verifyPassword(body.data.currentPassword, row.password_hash);
  if (!ok) {
    recordLoginFailure(credKey, now);
    return res.status(401).json({ error: "invalid_credentials" });
  }
  loginFailures.delete(credKey);

  const newUsername = body.data.username?.trim() || row.username;
  const newPasswordHash = body.data.newPassword ? await hashPassword(body.data.newPassword) : row.password_hash;
  try {
    db.prepare("UPDATE users SET username = ?, password_hash = ?, auth_version = auth_version + 1 WHERE id = ?").run(newUsername, newPasswordHash, row.id);
  } catch {
    return res.status(409).json({ error: "username_taken" });
  }

  wsHub.closeUser(row.id);
  const version = (db.prepare("SELECT auth_version as version FROM users WHERE id = ?").get(row.id) as { version: number }).version;
  const persist = (req as any).user?.persist !== false;
  const token = signToken({ id: row.id, username: newUsername, role: row.role, version, persist }, env.JWT_SECRET);
  setSessionCookie(res, req, token, persist);
  return res.json({ ok: true, token, user: { id: row.id, username: newUsername, role: row.role }, persist });
}));

app.get("/api/machines", requireAuth, (_req, res) => {
  const now = Date.now();
  const rows = db
    .prepare(
      `SELECT
        id, name, notes,
        sort_order as sortOrder,
        group_name as groupName,
        hostname,
        os_name as osName,
        os_version as osVersion,
        arch,
        kernel_version as kernelVersion,
        cpu_model as cpuModel,
        cpu_cores as cpuCores,
        billing_anchor_day as anchorDay,
        tc.period_key as periodKey,
        tc.start_at as periodStartAt,
        tc.end_at as periodEndAt,
        tc.rx_bytes as periodRxBytes,
        tc.tx_bytes as periodTxBytes,
        interval_sec as intervalSec,
        agent_ws_url as agentWsUrl,
        ssh_host as sshHost,
        ssh_port as sshPort,
        ssh_user as sshUser,
        ssh_auth_type as sshAuthType,
        CASE WHEN ssh_password_enc != '' THEN 1 ELSE 0 END as sshHasPassword,
        CASE WHEN ssh_key_enc != '' THEN 1 ELSE 0 END as sshHasKey,
        ssh_host_fingerprint as sshHostFingerprint,
        ssh_fingerprint_address as sshFingerprintAddress,
        via_machine_id as viaMachineId,
        (SELECT name FROM machines v WHERE v.id = machines.via_machine_id AND v.deleted_at IS NULL) as viaName,
        (SELECT COUNT(*) FROM machines c WHERE c.via_machine_id = machines.id AND c.deleted_at IS NULL) as viaChildrenCount,
        COALESCE(hide_from_public, 0) as hideFromPublic,
        expires_at as expiresAt,
        purchase_amount_cents as purchaseAmountCents,
        billing_cycle as billingCycle,
        auto_renew as autoRenew,
        machines.created_at as createdAt,
        machines.updated_at as updatedAt,
        last_seen_at as lastSeenAt, online
      FROM machines
      LEFT JOIN traffic_cycles tc ON tc.machine_id = machines.id AND tc.start_at <= ? AND tc.end_at > ?
      WHERE machines.deleted_at IS NULL
      ORDER BY sort_order ASC, id ASC`
    )
    .all(now, now);
  const sessionCounts = wsHub.activeSessionCounts();
  res.json({
    machines: rows.map((m: any) => {
      const {
        anchorDay,
        periodKey,
        periodStartAt,
        periodEndAt,
        periodRxBytes,
        periodTxBytes,
        sshHostFingerprint,
        sshFingerprintAddress,
        ...rest
      } = m;
      const b = billingMonthBoundsUtc(now, anchorDay ?? 1);
      const normHost = sshHostname(rest.sshHost ?? "").trim().toLowerCase();
      const sshPort = Number(rest.sshPort ?? 22);
      const expectedAddr = normHost ? `${normHost}:${sshPort}` : "";
      const sshTrusted = Boolean(
        sshHostFingerprint && expectedAddr && sshFingerprintAddress === expectedAddr,
      );
      return {
        ...rest,
        sshPort,
        sshAuthType: (rest.sshAuthType ?? "password") as any,
        sshHasPassword: !!rest.sshHasPassword,
        sshHasKey: !!rest.sshHasKey,
        sshTrusted,
        hideFromPublic: !!rest.hideFromPublic,
        viaMachineId: Number(rest.viaMachineId ?? 0),
        viaName: rest.viaName ?? "",
        viaChildrenCount: Number(rest.viaChildrenCount ?? 0),
        activeSessions: sessionCounts.get(rest.id) ?? 0,
        monthTraffic: periodKey
          ? { month: periodKey, startAt: periodStartAt, endAt: periodEndAt, rxBytes: periodRxBytes ?? 0, txBytes: periodTxBytes ?? 0 }
          : { month: b.periodKey, startAt: b.startAt, endAt: b.endAt, rxBytes: 0, txBytes: 0 },
      };
    }),
  });
});

app.get(/^\/api\/machines\/(?<id>\d+)$/, requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const now = Date.now();
  const m = db
    .prepare(
      `SELECT
        machines.id,
        machines.name,
        machines.notes,
        machines.sort_order as sortOrder,
        machines.group_name as groupName,
        machines.hostname,
        machines.os_name as osName,
        machines.os_version as osVersion,
        machines.arch,
        machines.kernel_version as kernelVersion,
        machines.cpu_model as cpuModel,
        machines.cpu_cores as cpuCores,
        machines.interval_sec as intervalSec,
        machines.agent_ws_url as agentWsUrl,
        machines.ssh_host as sshHost,
        machines.ssh_port as sshPort,
        machines.ssh_user as sshUser,
        machines.ssh_auth_type as sshAuthType,
        CASE WHEN machines.ssh_password_enc != '' THEN 1 ELSE 0 END as sshHasPassword,
        CASE WHEN machines.ssh_key_enc != '' THEN 1 ELSE 0 END as sshHasKey,
        machines.via_machine_id as viaMachineId,
        (SELECT name FROM machines v WHERE v.id = machines.via_machine_id AND v.deleted_at IS NULL) as viaName,
        (SELECT COUNT(*) FROM machines c WHERE c.via_machine_id = machines.id AND c.deleted_at IS NULL) as viaChildrenCount,
        COALESCE(machines.hide_from_public, 0) as hideFromPublic,
        machines.ssh_host_fingerprint as sshHostFingerprint,
        machines.ssh_fingerprint_address as sshFingerprintAddress,
        machines.expires_at as expiresAt,
        machines.purchase_amount_cents as purchaseAmountCents,
        machines.billing_cycle as billingCycle,
        machines.billing_anchor_day as anchorDay,
        machines.auto_renew as autoRenew,
        machines.created_at as createdAt,
        machines.updated_at as updatedAt,
        machines.last_seen_at as lastSeenAt,
        machines.online,
        tc.period_key as periodKey,
        tc.start_at as periodStartAt,
        tc.end_at as periodEndAt,
        tc.rx_bytes as periodRxBytes,
        tc.tx_bytes as periodTxBytes
      FROM machines
      LEFT JOIN traffic_cycles tc ON tc.machine_id = machines.id AND tc.start_at <= ? AND tc.end_at > ?
      WHERE machines.id = ? AND machines.deleted_at IS NULL`
    )
    .get(now, now, id) as any | undefined;
  if (!m) return res.status(404).json({ error: "not_found" });

  const {
    anchorDay,
    periodKey,
    periodStartAt,
    periodEndAt,
    periodRxBytes,
    periodTxBytes,
    sshHostFingerprint,
    sshFingerprintAddress,
    ...rest
  } = m;
  const b = billingMonthBoundsUtc(now, anchorDay ?? 1);
  const normHost = sshHostname(rest.sshHost ?? "").trim().toLowerCase();
  const sshPort = Number(rest.sshPort ?? 22);
  const expectedAddr = normHost ? `${normHost}:${sshPort}` : "";
  const sshTrusted = Boolean(
    sshHostFingerprint && expectedAddr && sshFingerprintAddress === expectedAddr,
  );
  res.json({
    machine: {
      ...rest,
      sshPort,
      sshAuthType: (rest.sshAuthType ?? "password") as any,
      sshHasPassword: !!rest.sshHasPassword,
      sshHasKey: !!rest.sshHasKey,
      sshTrusted,
      hideFromPublic: !!rest.hideFromPublic,
      viaMachineId: Number(rest.viaMachineId ?? 0),
      viaName: rest.viaName ?? "",
      viaChildrenCount: Number(rest.viaChildrenCount ?? 0),
      monthTraffic: periodKey
        ? { month: periodKey, startAt: periodStartAt, endAt: periodEndAt, rxBytes: periodRxBytes ?? 0, txBytes: periodTxBytes ?? 0 }
        : { month: b.periodKey, startAt: b.startAt, endAt: b.endAt, rxBytes: 0, txBytes: 0 },
    },
  });
});

app.get("/api/machines/summary", requireAuth, (_req, res) => {
  wsHub.flushMetrics();
  const now = Date.now();
  const rows = memo(
    db,
    `SELECT
       m.id,
       m.name,
       m.notes,
       m.sort_order as sortOrder,
       m.group_name as groupName,
       m.hostname,
       m.os_name as osName,
       m.os_version as osVersion,
       m.arch,
       m.kernel_version as kernelVersion,
       m.cpu_model as cpuModel,
       m.cpu_cores as cpuCores,
       m.billing_anchor_day as anchorDay,
       tc.period_key as periodKey,
       tc.start_at as periodStartAt,
       tc.end_at as periodEndAt,
       tc.rx_bytes as periodRxBytes,
       tc.tx_bytes as periodTxBytes,
       m.interval_sec as intervalSec,
       m.agent_ws_url as agentWsUrl,
       m.ssh_host as sshHost,
       m.ssh_port as sshPort,
       m.ssh_user as sshUser,
       m.ssh_auth_type as sshAuthType,
       CASE WHEN m.ssh_password_enc != '' THEN 1 ELSE 0 END as sshHasPassword,
       CASE WHEN m.ssh_key_enc != '' THEN 1 ELSE 0 END as sshHasKey,
       m.via_machine_id as viaMachineId,
       (SELECT name FROM machines v WHERE v.id = m.via_machine_id AND v.deleted_at IS NULL) as viaName,
       COALESCE(m.hide_from_public, 0) as hideFromPublic,
       m.expires_at as expiresAt,
       m.purchase_amount_cents as purchaseAmountCents,
       m.billing_cycle as billingCycle,
       m.auto_renew as autoRenew,
       m.created_at as createdAt,
       m.updated_at as updatedAt,
       m.last_seen_at as lastSeenAt,
       m.online,
       x.at as metricAt,
       x.cpu_usage as cpuUsage,
       x.mem_used as memUsed, x.mem_total as memTotal,
       x.disk_used as diskUsed, x.disk_total as diskTotal,
       x.net_rx_bytes as netRxBytes, x.net_tx_bytes as netTxBytes,
       x.tcp_conn as tcpConn, x.udp_conn as udpConn,
       x.load_1 as load1, x.load_5 as load5, x.load_15 as load15
     FROM machines m
     LEFT JOIN traffic_cycles tc ON tc.machine_id = m.id AND tc.start_at <= ? AND tc.end_at > ?
     LEFT JOIN machine_latest_metrics x ON x.machine_id = m.id
     WHERE m.deleted_at IS NULL
     ORDER BY m.sort_order ASC, m.id ASC`
  ).all(now, now);

  res.json({
    machines: rows.map((r: any) => ({
      id: r.id,
      name: r.name,
      notes: r.notes,
      sortOrder: r.sortOrder,
      groupName: r.groupName ?? "",
      hostname: r.hostname ?? "",
      osName: r.osName ?? "",
      osVersion: r.osVersion ?? "",
      arch: r.arch ?? "",
      kernelVersion: r.kernelVersion ?? "",
      cpuModel: r.cpuModel ?? "",
      cpuCores: r.cpuCores ?? 0,
      intervalSec: r.intervalSec,
      agentWsUrl: r.agentWsUrl,
      sshHost: r.sshHost ?? "",
      sshPort: Number(r.sshPort ?? 22),
      sshUser: r.sshUser ?? "",
      sshAuthType: (r.sshAuthType ?? "password") as any,
      sshHasPassword: !!r.sshHasPassword,
      sshHasKey: !!r.sshHasKey,
      viaMachineId: Number(r.viaMachineId ?? 0),
      viaName: r.viaName ?? "",
      expiresAt: r.expiresAt ?? null,
      purchaseAmountCents: r.purchaseAmountCents,
      billingCycle: r.billingCycle,
      autoRenew: r.autoRenew,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      lastSeenAt: r.lastSeenAt ?? null,
      online: r.online,
      monthTraffic: (() => {
        if (r.periodKey) {
          return {
            month: r.periodKey,
            startAt: r.periodStartAt,
            endAt: r.periodEndAt,
            rxBytes: r.periodRxBytes ?? 0,
            txBytes: r.periodTxBytes ?? 0,
          };
        }
        const b = billingMonthBoundsUtc(now, r.anchorDay ?? 1);
        return { month: b.periodKey, startAt: b.startAt, endAt: b.endAt, rxBytes: 0, txBytes: 0 };
      })(),
      latestMetric: r.metricAt
        ? {
            at: r.metricAt,
            cpuUsage: r.cpuUsage,
            memUsed: r.memUsed,
            memTotal: r.memTotal,
            diskUsed: r.diskUsed,
            diskTotal: r.diskTotal,
            netRxBytes: r.netRxBytes,
            netTxBytes: r.netTxBytes,
            tcpConn: r.tcpConn ?? 0,
            udpConn: r.udpConn ?? 0,
            load1: r.load1,
            load5: r.load5,
            load15: r.load15,
          }
        : null,
    })),
  });
});

app.get("/api/machines/:id/traffic-monthly", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const machine = db.prepare("SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!machine) return res.status(404).json({ error: "not_found" });
  const limit = Math.max(1, Math.min(60, Number(req.query.limit ?? 12)));
  const rows = db
    .prepare(
      `SELECT
         period_key as month,
         start_at as startAt,
         end_at as endAt,
         rx_bytes as rxBytes,
         tx_bytes as txBytes,
         updated_at as updatedAt
       FROM traffic_cycles
       WHERE machine_id = ?
       ORDER BY start_at DESC
       LIMIT ?`
    )
    .all(id, limit);
  res.json({ rows });
});

app.post("/api/machines", requireAuth, asyncRoute(async (req, res) => {
  const body = MachineCreateSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });
  const now = Date.now();
  const billingAnchorDay = body.data.expiresAt ? new Date(body.data.expiresAt).getUTCDate() : new Date(now).getUTCDate();
  const agentKey = body.data.agentKey ?? randomAgentKey();
  const agentKeyHash = hashAgentKey(agentKey, agentKeySecret);
  const agentKeyEnc = encryptText(agentKey, agentKeySecret);

  const sshHost = sshHostname(body.data.sshHost ?? "");
  const sshPort = body.data.sshPort ?? 22;
  const sshUser = (body.data.sshUser ?? "").trim();
  const sshAuthType = body.data.sshAuthType ?? "password";
  const sshPasswordEnc = body.data.sshPassword ? encryptText(body.data.sshPassword, agentKeySecret) : "";
  const sshKeyEnc = body.data.sshPrivateKey ? encryptText(body.data.sshPrivateKey, agentKeySecret) : "";
  const viaMachineId = body.data.viaMachineId ?? 0;
  const hideFromPublic = body.data.hideFromPublic ? 1 : 0;
  // Validated before the row exists: a bad relay setting must not leave a
  // half-created machine behind.
  assertVia(db, 0, viaMachineId);

  const nextSortOrder =
    (db.prepare("SELECT COALESCE(MAX(sort_order), 0) as m FROM machines WHERE deleted_at IS NULL").get() as any)?.m + 1;
  const info = db
    .prepare(
      `INSERT INTO machines (
         name, notes, sort_order, interval_sec,
         group_name,
         agent_key_hash, agent_key_enc, agent_ws_url,
         ssh_host, ssh_port, ssh_user, ssh_auth_type, ssh_password_enc, ssh_key_enc,
         via_machine_id, hide_from_public,
         expires_at, purchase_amount_cents, billing_cycle, auto_renew,
         billing_anchor_day,
         created_at, updated_at, online
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    )
    .run(
      body.data.name,
      body.data.notes ?? "",
      nextSortOrder,
      body.data.intervalSec,
      (body.data.groupName ?? "").trim(),
      agentKeyHash,
      agentKeyEnc,
      body.data.agentWsUrl ?? "",
      sshHost,
      sshPort,
      sshUser,
      sshAuthType,
      sshPasswordEnc,
      sshKeyEnc,
      viaMachineId,
      hideFromPublic,
      body.data.expiresAt ?? null,
      Math.max(0, Math.round((body.data.purchaseAmount ?? 0) * 100)),
      body.data.billingCycle ?? "month",
      body.data.autoRenew ? 1 : 0,
      billingAnchorDay,
      now,
      now
    );
  invalidateSummaryCaches();
  const id = Number(info.lastInsertRowid);
  const period = billingMonthBoundsUtc(now, billingAnchorDay);
  res.json({
    ok: true,
    id,
    agentKey,
    machine: {
      id,
      name: body.data.name,
      notes: body.data.notes ?? "",
      sortOrder: nextSortOrder,
      groupName: (body.data.groupName ?? "").trim(),
      hostname: "",
      osName: "",
      osVersion: "",
      arch: "",
      kernelVersion: "",
      cpuModel: "",
      cpuCores: 0,
      intervalSec: body.data.intervalSec,
      agentWsUrl: body.data.agentWsUrl ?? "",
      sshHost,
      sshPort,
      sshUser,
      sshAuthType,
      sshHasPassword: !!body.data.sshPassword,
      sshHasKey: !!body.data.sshPrivateKey,
      sshTrusted: false,
      hideFromPublic: !!hideFromPublic,
      viaMachineId,
      viaName: viaMachineId
        ? ((db.prepare("SELECT name FROM machines WHERE id = ?").get(viaMachineId) as any)?.name ?? "")
        : "",
      expiresAt: body.data.expiresAt ?? null,
      purchaseAmountCents: Math.max(0, Math.round((body.data.purchaseAmount ?? 0) * 100)),
      billingCycle: body.data.billingCycle ?? "month",
      autoRenew: body.data.autoRenew ? 1 : 0,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: null,
      online: 0,
      monthTraffic: {
        month: period.periodKey,
        startAt: period.startAt,
        endAt: period.endAt,
        rxBytes: 0,
        txBytes: 0,
      },
    },
  });
}));

app.put("/api/machines/order", requireAuth, (req, res) => {
  const body = MachinesOrderSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  const ids = body.data.machineIds;
  const uniq = new Set(ids);
  if (uniq.size !== ids.length) return res.status(400).json({ error: "duplicate_ids" });

  const tx = db.transaction(() => {
    const stmt = db.prepare("UPDATE machines SET sort_order = ? WHERE id = ? AND deleted_at IS NULL");
    ids.forEach((id, idx) => stmt.run(idx + 1, id));
  });
  tx();
  invalidateSummaryCaches();
  res.json({ ok: true });
});

app.put("/api/machines/:id", requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const body = MachineUpdateSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });

  const machine = db.prepare("SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!machine) return res.status(404).json({ error: "not_found" });

  const now = Date.now();
  const hasExpiresAt = Object.prototype.hasOwnProperty.call(req.body ?? {}, "expiresAt");
  const anchorDay = hasExpiresAt && body.data.expiresAt ? new Date(body.data.expiresAt).getUTCDate() : null;
  const keyHash = body.data.agentKey ? hashAgentKey(body.data.agentKey, agentKeySecret) : null;
  const keyEnc = body.data.agentKey ? encryptText(body.data.agentKey, agentKeySecret) : null;

  const hasSshPassword = Object.prototype.hasOwnProperty.call(req.body ?? {}, "sshPassword");
  const hasSshKey = Object.prototype.hasOwnProperty.call(req.body ?? {}, "sshPrivateKey");
  const sshPasswordEnc = hasSshPassword ? (body.data.sshPassword ? encryptText(body.data.sshPassword, agentKeySecret) : "") : null;
  const sshKeyEnc = hasSshKey ? (body.data.sshPrivateKey ? encryptText(body.data.sshPrivateKey, agentKeySecret) : "") : null;
  if (body.data.viaMachineId != null) assertVia(db, id, body.data.viaMachineId);

  db.prepare(
    `UPDATE machines
     SET name = COALESCE(?, name),
         notes = COALESCE(?, notes),
         group_name = COALESCE(?, group_name),
         interval_sec = COALESCE(?, interval_sec),
         agent_key_hash = COALESCE(?, agent_key_hash),
         agent_key_enc = COALESCE(?, agent_key_enc),
         agent_ws_url = COALESCE(?, agent_ws_url),
         ssh_host = COALESCE(?, ssh_host),
         ssh_port = COALESCE(?, ssh_port),
         ssh_user = COALESCE(?, ssh_user),
         ssh_auth_type = COALESCE(?, ssh_auth_type),
         ssh_password_enc = CASE WHEN ? THEN ? ELSE ssh_password_enc END,
         ssh_key_enc = CASE WHEN ? THEN ? ELSE ssh_key_enc END,
         via_machine_id = COALESCE(?, via_machine_id),
         hide_from_public = COALESCE(?, hide_from_public),
         expires_at = CASE WHEN ? THEN ? ELSE expires_at END,
         billing_anchor_day = CASE WHEN billing_anchor_day = 0 AND ? THEN COALESCE(?, billing_anchor_day) ELSE billing_anchor_day END,
         purchase_amount_cents = COALESCE(?, purchase_amount_cents),
         billing_cycle = COALESCE(?, billing_cycle),
         auto_renew = COALESCE(?, auto_renew),
         updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`
  ).run(
    body.data.name ?? null,
    body.data.notes ?? null,
    body.data.groupName ?? null,
    body.data.intervalSec ?? null,
    keyHash,
    keyEnc,
    body.data.agentWsUrl ?? null,
    body.data.sshHost != null ? sshHostname(String(body.data.sshHost)) : null,
    body.data.sshPort != null ? Number(body.data.sshPort) : null,
    body.data.sshUser != null ? String(body.data.sshUser).trim() : null,
    body.data.sshAuthType ?? null,
    hasSshPassword ? 1 : 0,
    sshPasswordEnc,
    hasSshKey ? 1 : 0,
    sshKeyEnc,
    // 0 is a value, not "leave as is": clearing a relay has to be possible.
    body.data.viaMachineId ?? null,
    body.data.hideFromPublic != null ? (body.data.hideFromPublic ? 1 : 0) : null,
    hasExpiresAt ? 1 : 0,
    body.data.expiresAt ?? null,
    hasExpiresAt ? 1 : 0,
    anchorDay,
    body.data.purchaseAmount != null ? Math.max(0, Math.round(body.data.purchaseAmount * 100)) : null,
    body.data.billingCycle ?? null,
    body.data.autoRenew != null ? (body.data.autoRenew ? 1 : 0) : null,
    now,
    id
  );
  invalidateSummaryCaches();
  res.json({ ok: true });
}));

app.delete("/api/machines/:id", requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const row = db.prepare("SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  wsHub.closeAgent(id);
  db.prepare("UPDATE ping_monitors SET enabled=0 WHERE machine_id=?").run(id);
  // Machines that were reached through this one fall back to a direct
  // connection instead of keeping a relay that no longer exists.
  detachViaChildren(db, id);
  db.prepare("UPDATE machines SET online = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(
    Date.now(),
    Date.now(),
    id
  );
  scheduleDeletedMachineCleanup();
  invalidateSummaryCaches();
  res.json({ ok: true, pendingCleanup: true });
}));

app.get("/api/machines/:id/agent-config", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const row = db
    .prepare("SELECT id, agent_key_enc, agent_ws_url FROM machines WHERE id = ? AND deleted_at IS NULL")
    .get(id) as { id: number; agent_key_enc: string; agent_ws_url: string } | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  const wsUrl = row.agent_ws_url || inferAgentWsUrl(req);
  if (!row.agent_key_enc) return res.status(409).json({ error: "no_key" });
  const key = decryptText(row.agent_key_enc, agentKeySecret);

  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="yaws-agent-${id}.json"`);
  res.end(JSON.stringify({ url: wsUrl, id, key, disk: "/" }, null, 2));
});

app.post("/api/machines/:id/reset-key", requireAuth, asyncRoute(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const machine = db.prepare("SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!machine) return res.status(404).json({ error: "not_found" });
  const agentKey = randomAgentKey();
  const agentKeyHash = hashAgentKey(agentKey, agentKeySecret);
  const agentKeyEnc = encryptText(agentKey, agentKeySecret);
  db.prepare("UPDATE machines SET agent_key_hash = ?, agent_key_enc = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(
    agentKeyHash,
    agentKeyEnc,
    Date.now(),
    id
  );
  // Immediately disconnect any agent still using the old key.
  wsHub.closeAgent(id, 1008, "key_reset");
  res.json({ ok: true, agentKey });
}));

app.post("/api/machines/:id/renew", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const body = RenewSchema.safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });
  const row = db.prepare("SELECT expires_at as expiresAt FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { expiresAt: number | null }
    | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  const base = Math.max(Date.now(), row.expiresAt ?? 0);
  const next = addCycle(base, body.data.cycle, body.data.count);
  db.prepare("UPDATE machines SET expires_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(next, Date.now(), id);
  invalidateSummaryCaches();
  res.json({ ok: true, expiresAt: next });
});

app.get("/api/machines/:id/uptime", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });

  const row = memo(db, "SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });

  const norm = normalizeUptimeOptions({
    hours: Number((req.query as any).hours ?? 24),
    bucketMin: Number((req.query as any).bucketMin ?? 5),
    offlineAfterMin: Number(getSetting("telegram_offline_after_min") ?? "5"),
  });
  const key = `${id}:${norm.hours}:${norm.bucketMin}:${norm.offlineAfterMin}`;
  const cached = adminUptimeCache.get(key);
  if (cached) return res.json(cached);

  wsHub.flushMetrics();
  const payload = computeUptimeBuckets(db, { machineId: id, ...norm });
  adminUptimeCache.set(key, payload);
  res.json(payload);
});

app.get("/api/machines/:id/setup", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const row = db
    .prepare("SELECT id, agent_key_enc, agent_ws_url FROM machines WHERE id = ? AND deleted_at IS NULL")
    .get(id) as { id: number; agent_key_enc: string; agent_ws_url: string } | undefined;
  if (!row) return res.status(404).json({ error: "not_found" });
  const wsUrl = row.agent_ws_url || inferAgentWsUrl(req);
  const key = row.agent_key_enc ? decryptText(row.agent_key_enc, agentKeySecret) : null;
  res.json({
    machineId: id,
    wsUrl,
    agentKey: key,
    downloadConfigUrl: `/api/machines/${id}/agent-config`,
  });
});

app.get("/api/machines/:id/metrics", requireAuth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "bad_id" });
  const machine = memo(db, "SELECT id FROM machines WHERE id = ? AND deleted_at IS NULL").get(id) as
    | { id: number }
    | undefined;
  if (!machine) return res.status(404).json({ error: "not_found" });
  wsHub.flushMetrics();
  const limit = Math.max(1, Math.min(2000, Number(req.query.limit ?? 200)));
  const rows = memo(
    db,
    `SELECT
       at,
       cpu_usage as cpuUsage,
       mem_used as memUsed, mem_total as memTotal,
       disk_used as diskUsed, disk_total as diskTotal,
       net_rx_bytes as netRxBytes, net_tx_bytes as netTxBytes,
       tcp_conn as tcpConn, udp_conn as udpConn,
       load_1 as load1, load_5 as load5, load_15 as load15
     FROM metrics WHERE machine_id = ? ORDER BY at DESC LIMIT ?`
  ).all(id, limit);
  res.json({ metrics: rows.reverse() });
});

const server = http.createServer(app);
const wsHub = attachWebSockets({
  server,
  db,
  jwtSecret: env.JWT_SECRET,
  agentKeySecret,
  previousAgentKeySecret,
  corsOrigin,
});

app.get("/api/ssh/sessions", requireAuth, requireAdmin, (req, res) => {
  const includeClosed = req.query.includeClosed === "1" || req.query.includeClosed === "true";
  const rows = (includeClosed
    ? memo(
        db,
        `SELECT id, machine_id as machineId, machine_name as machineName,
                operator, destination, via_chain as viaChain,
                started_at as startedAt, ended_at as endedAt, status, reason
         FROM ssh_sessions ORDER BY started_at DESC LIMIT 100`,
      ).all()
    : memo(
        db,
        `SELECT id, machine_id as machineId, machine_name as machineName,
                operator, destination, via_chain as viaChain,
                started_at as startedAt, ended_at as endedAt, status, reason
         FROM ssh_sessions WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 100`,
      ).all()) as any[];
  const sessions = rows.map((row) => ({
    ...row,
    viaChain: (() => {
      try {
        const parsed = JSON.parse(String(row.viaChain || "[]"));
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    })(),
  }));
  res.json({ sessions });
});

app.get("/api/bastion/shortcuts", requireAuth, requireAdmin, (_req, res) => {
  const shortcuts = db
    .prepare("SELECT id, name, command, updated_at as updatedAt FROM bastion_shortcuts ORDER BY id DESC")
    .all();
  res.json({ shortcuts });
});

app.post("/api/bastion/shortcuts", requireAuth, requireAdmin, (req, res) => {
  const body = z
    .object({ name: z.string().trim().min(1).max(80), command: z.string().min(1).max(16000) })
    .safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: "bad_request" });
  const count = (db.prepare("SELECT COUNT(*) as c FROM bastion_shortcuts").get() as { c: number }).c;
  if (count >= 100) return res.status(409).json({ error: "shortcut_limit" });
  const now = Date.now();
  const info = db
    .prepare("INSERT INTO bastion_shortcuts(name, command, updated_at) VALUES (?, ?, ?)")
    .run(body.data.name, body.data.command, now);
  res.status(201).json({
    shortcut: { id: Number(info.lastInsertRowid), name: body.data.name, command: body.data.command, updatedAt: now },
  });
});

app.delete("/api/bastion/shortcuts/:sid", requireAuth, requireAdmin, (req, res) => {
  const sid = Number(req.params.sid);
  if (!Number.isInteger(sid) || sid <= 0) return res.status(400).json({ error: "bad_id" });
  db.prepare("DELETE FROM bastion_shortcuts WHERE id = ?").run(sid);
  res.json({ ok: true });
});

app.delete("/api/ssh/sessions/:id", requireAuth, requireAdmin, (req, res) => {
  const id = String(req.params.id ?? "");
  if (!id || id.length > 64) return res.status(400).json({ error: "bad_id" });
  const closedLive = wsHub.closeSshSession(id);
  const info = db
    .prepare("UPDATE ssh_sessions SET ended_at = ?, status = 'closed', reason = ? WHERE id = ? AND ended_at IS NULL")
    .run(Date.now(), "closed_by_operator", id);
  if (!closedLive && info.changes === 0) return res.status(404).json({ error: "not_found" });
  res.json({ ok: true });
});

const webDist = path.resolve(process.cwd(), "../web/dist");
if (fs.existsSync(webDist)) {
  app.use("/assets", express.static(path.join(webDist, "assets"), { maxAge: "1y", immutable: true }));
  app.use(
    express.static(webDist, {
      maxAge: 0,
      etag: true,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith(".html")) {
          res.setHeader("cache-control", "no-cache, no-store, must-revalidate");
        }
      },
    }),
  );
  app.get("/{*splat}", (_req, res) => {
    res.setHeader("cache-control", "no-cache, no-store, must-revalidate");
    res.sendFile(path.join(webDist, "index.html"));
  });
}

// Keep the error handler last so errors in /api/ssh/sessions and static routes
// are also sanitized instead of hitting Express's default HTML stack handler.
app.use((err: any, _req: Request, res: express.Response, _next: express.NextFunction) => {
  if (err instanceof WorkspaceError) {
    const payload: Record<string, unknown> = { error: err.message };
    if ((err as any).hopId != null) payload.hopId = (err as any).hopId;
    if ((err as any).hopName != null) payload.hopName = (err as any).hopName;
    return res.status(err.status).json(payload);
  }
  if (err instanceof z.ZodError) return res.status(400).json({ error: "bad_request" });
  if (err?.type === "entity.too.large") return res.status(413).json({ error: "file_too_large" });
  // eslint-disable-next-line no-console
  console.error("[http] unhandled", err);
  if (res.headersSent) return;
  res.status(500).json({ error: "internal_error" });
});

server.listen(env.PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`yaws server listening on http://localhost:${env.PORT}`);
  telegramAi.start();
});

try {
  const users = (db.prepare("SELECT COUNT(*) as c FROM users").get() as any)?.c ?? 0;
  const machines = (db.prepare("SELECT COUNT(*) as c FROM machines WHERE deleted_at IS NULL").get() as any)?.c ?? 0;
  // Avoid scanning the full metrics index on startup (wastes page cache on small VPSs).
  // eslint-disable-next-line no-console
  console.log(`[db] path=${env.DATABASE_PATH} users=${users} machines=${machines}`);
} catch (e) {
  // eslint-disable-next-line no-console
  console.error("[db] self-check failed", e);
}

startMetricsPruner();
scheduleDeletedMachineCleanup(1000);
startTelegramNotifier();
startCertificateScheduler(db, agentKeySecret, {
  CERT_EMAIL: process.env.CERT_EMAIL,
  CF_Token: process.env.CF_Token,
  CF_Account_ID: process.env.CF_Account_ID,
  CF_Key: process.env.CF_Key,
  CF_Email: process.env.CF_Email,
  CERT_CA_SERVER: process.env.CERT_CA_SERVER,
  CERT_USE_SERVER_CREDS: process.env.CERT_USE_SERVER_CREDS,
});

const NewPasswordSchema = z
  .string()
  .min(6)
  .max(1024)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 72, "password_too_long");
const BootstrapSchema = z.object({ username: z.string().trim().min(1).max(128), password: NewPasswordSchema });
const LoginSchema = z.object({
  username: z.string().trim().min(1).max(128),
  password: z.string().min(1).max(1024),
  remember: z.boolean().optional().default(true),
});
// The agent WebSocket URL is embedded into a root-level installer script, so keep it to a
// strict URL shape (empty means "derive it from the request host").
const AgentWsUrlSchema = z
  .string()
  .max(2048)
  .refine((value) => value === "" || /^wss?:\/\/[^\s"'`<>\\]+$/.test(value), "bad_agent_ws_url");
const MachineCreateSchema = z.object({
  name: z.string().trim().min(1).max(128),
  notes: z.string().max(10_000).optional(),
  groupName: z.string().max(64).optional(),
  intervalSec: z.number().int().min(2).max(3600).default(5),
  agentKey: z.string().min(8).max(4096).optional(),
  agentWsUrl: AgentWsUrlSchema.optional(),
  sshHost: z.string().max(255).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().max(64).optional(),
  sshAuthType: z.enum(["password", "key"]).optional(),
  sshPassword: z.string().max(4096).optional(),
  sshPrivateKey: z.string().max(20000).optional(),
  viaMachineId: z.number().int().min(0).optional(),
  hideFromPublic: z.boolean().optional(),
  expiresAt: z.number().int().nullable().optional(),
  purchaseAmount: z.number().nonnegative().max(1_000_000_000).optional(),
  billingCycle: z.enum(["month", "quarter", "half_year", "year", "two_year", "three_year"]).optional(),
  autoRenew: z.boolean().optional(),
});
const MachineUpdateSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  notes: z.string().max(10_000).optional(),
  groupName: z.string().max(64).optional(),
  intervalSec: z.number().int().min(2).max(3600).optional(),
  agentKey: z.string().min(8).max(4096).optional(),
  agentWsUrl: AgentWsUrlSchema.optional(),
  sshHost: z.string().max(255).optional(),
  sshPort: z.number().int().min(1).max(65535).optional(),
  sshUser: z.string().max(64).optional(),
  sshAuthType: z.enum(["password", "key"]).optional(),
  sshPassword: z.string().max(4096).optional(),
  sshPrivateKey: z.string().max(20000).optional(),
  viaMachineId: z.number().int().min(0).optional(),
  hideFromPublic: z.boolean().optional(),
  expiresAt: z.number().int().nullable().optional(),
  purchaseAmount: z.number().nonnegative().max(1_000_000_000).optional(),
  billingCycle: z.enum(["month", "quarter", "half_year", "year", "two_year", "three_year"]).optional(),
  autoRenew: z.boolean().optional(),
});

const RenewSchema = z.object({
  cycle: z.enum(["month", "quarter", "half_year", "year", "two_year", "three_year"]),
  count: z.number().int().min(1).max(36).default(1),
});

const MeCredentialsSchema = z.object({
  username: z.string().trim().min(1).max(128).optional(),
  currentPassword: z.string().min(1).max(1024),
  newPassword: NewPasswordSchema.optional(),
});

const MachinesOrderSchema = z.object({
  machineIds: z.array(z.number().int().positive()).min(1).max(10000),
});

function randomAgentKey() {
  return crypto.randomBytes(16).toString("hex");
}

function inferAgentWsUrl(req: Request) {
  if (env.PUBLIC_BASE_URL) {
    try {
      const u = new URL(env.PUBLIC_BASE_URL);
      return `${u.protocol === "https:" ? "wss" : "ws"}://${u.host}${u.pathname.replace(/\/+$/, "")}/ws/agent`;
    } catch {
      // fall through
    }
  }
  const rawHost = String(req.get("host") ?? "localhost:3001").trim();
  const host = /^[A-Za-z0-9._:\[\]-]+$/.test(rawHost) ? rawHost : "localhost:3001";
  const wsProto = req.protocol === "https" ? "wss" : "ws";
  return `${wsProto}://${host}/ws/agent`;
}

function addCycle(
  baseMs: number,
  cycle: "month" | "quarter" | "half_year" | "year" | "two_year" | "three_year",
  count: number
) {
  const d = new Date(baseMs);
  const months =
    cycle === "month"
      ? count
      : cycle === "quarter"
        ? count * 3
        : cycle === "half_year"
          ? count * 6
          : cycle === "year"
            ? count * 12
            : cycle === "two_year"
              ? count * 24
              : count * 36;
  d.setMonth(d.getMonth() + months);
  return d.getTime();
}

function startMetricsPruner() {
  const rawRetentionMs = env.METRICS_RAW_RETENTION_HOURS * 3600 * 1000;
  const uptimeRetentionMs = env.METRICS_RETENTION_DAYS * 24 * 3600 * 1000;
  const intervalMs = env.METRICS_PRUNE_INTERVAL_MIN * 60 * 1000;
  const deleteBatch = db.prepare(
    `DELETE FROM metrics
     WHERE id IN (
       SELECT id FROM metrics
       WHERE at < ?
       LIMIT ?
     )`
  );
  const deleteUptimeRollups = db.prepare("DELETE FROM uptime_buckets_5m WHERE bucket_at < ?");
  let running = false;
  let lastTruncateAt = 0;

  const prune = () => {
    if (running || isRestoring) return;
    running = true;
    const now = Date.now();
    const rawCutoff = now - rawRetentionMs;
    const uptimeCutoff = now - uptimeRetentionMs;
    let deleted = 0;
    let batches = 0;

    const step = () => {
      if (isRestoring || !db.open) {
        running = false;
        return;
      }
      try {
        const info = deleteBatch.run(rawCutoff, METRICS_PRUNE_BATCH);
        deleted += info.changes;
        batches += 1;
        // Cap per-cycle work to 100k rows so huge catch-ups yield cleanly and
        // checkpoint the WAL instead of growing -wal unboundedly.
        if (info.changes === METRICS_PRUNE_BATCH && batches < 50) {
          if (batches % 10 === 0) {
            try { db.pragma("wal_checkpoint(PASSIVE)"); } catch { /* ignore */ }
          }
          setTimeout(step, 25).unref();
          return;
        }
        deleteUptimeRollups.run(uptimeCutoff);
        // Checkpoint WAL after pruning; run TRUNCATE periodically to keep -wal compact.
        try {
          if (Date.now() - lastTruncateAt >= 60 * 60_000) {
            db.pragma("wal_checkpoint(TRUNCATE)");
            lastTruncateAt = Date.now();
          } else {
            db.pragma("wal_checkpoint(PASSIVE)");
          }
        } catch {
          // ignore
        }
        if (deleted >= 20_000) {
          // eslint-disable-next-line no-console
          console.log(`[metrics] pruned ${deleted} raw rows older than ${env.METRICS_RAW_RETENTION_HOURS}h`);
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[metrics] prune failed", e);
      }
      running = false;
    };

    step();
  };

  setTimeout(prune, Math.min(30_000, intervalMs)).unref();
  setInterval(prune, intervalMs).unref();
}

type TelegramConfig = {
  enabled: boolean;
  token: string;
  chatId: string;
  offlineAfterMin: number;
  expiryWarnDays: number;
  notifyOffline: boolean;
  notifyOnline: boolean;
  notifyExpiry: boolean;
};

function loadTelegramConfig(): TelegramConfig {
  const tokenEnc = getSetting("telegram_token_enc");
  const token = tokenEnc ? decryptText(tokenEnc, agentKeySecret) : env.TELEGRAM_BOT_TOKEN ?? "";
  const chatId = (getSetting("telegram_chat_id") ?? env.TELEGRAM_CHAT_ID ?? "").trim();
  const enabledRaw = getSetting("telegram_enabled");
  const enabled = enabledRaw != null ? enabledRaw === "1" : !!(token && chatId);

  const offlineAfterMin = Number(getSetting("telegram_offline_after_min") ?? "5");
  const expiryWarnDays = Number(getSetting("telegram_expiry_warn_days") ?? "10");
  const notifyOffline = (getSetting("telegram_notify_offline") ?? "1") === "1";
  const notifyOnline = (getSetting("telegram_notify_online") ?? "1") === "1";
  const notifyExpiry = (getSetting("telegram_notify_expiry") ?? "1") === "1";

  return {
    enabled: enabled && !!(token && chatId),
    token,
    chatId,
    offlineAfterMin: Number.isFinite(offlineAfterMin) ? Math.max(1, offlineAfterMin) : 5,
    expiryWarnDays: Number.isFinite(expiryWarnDays) ? Math.max(0, expiryWarnDays) : 10,
    notifyOffline,
    notifyOnline,
    notifyExpiry,
  };
}

async function sendTelegram(cfg: TelegramConfig, text: string) {
  const url = `https://api.telegram.org/bot${cfg.token}/sendMessage`;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12_000).unref();
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: cfg.chatId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
      signal: ctrl.signal,
    });
    const j: any = await res.json().catch(() => null);
    if (!res.ok) {
      const desc = String(j?.description ?? "").toLowerCase();
      if (res.status === 401) throw new Error("telegram_unauthorized");
      if (res.status === 403) {
        if (desc.includes("blocked")) throw new Error("telegram_blocked");
        if (desc.includes("can't initiate") || desc.includes("cant initiate")) throw new Error("telegram_cant_initiate");
        if (desc.includes("not a member")) throw new Error("telegram_not_in_chat");
        throw new Error("telegram_forbidden");
      }
      if (res.status === 400) throw new Error("telegram_bad_request");
      throw new Error(`telegram_http_${res.status}`);
    }
    if (!j || j.ok !== true) throw new Error("telegram_bad_response");
  } finally {
    clearTimeout(t);
  }
}

function fmtDateTime(ms: number | null) {
  if (!ms) return "—";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function daysLeftUtc(expiresAt: number, now: number) {
  return Math.floor((expiresAt - now) / (24 * 3600 * 1000));
}

function ymdUtc(ms: number) {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function startTelegramNotifier() {
  const intervalMs = 60_000;
  const tick = async () => {
    if (isRestoring) return;
    let cfg: TelegramConfig;
    try {
      cfg = loadTelegramConfig();
    } catch {
      return;
    }
    if (!cfg.enabled) return;

    const now = Date.now();
    const offlineAfterMs = cfg.offlineAfterMin * 60_000;
    const cooldownMs = 5 * 60_000;
    const today = ymdUtc(now);
    const machines = db
      .prepare(
        `SELECT
           id, name, online, last_seen_at as lastSeenAt,
           expires_at as expiresAt,
           purchase_amount_cents as purchaseAmountCents,
           billing_cycle as billingCycle,
           auto_renew as autoRenew
         FROM machines
         WHERE deleted_at IS NULL
         ORDER BY sort_order ASC, id ASC`
      )
      .all() as Array<{
      id: number;
      name: string;
      online: 0 | 1;
      lastSeenAt: number | null;
      expiresAt: number | null;
      purchaseAmountCents: number;
      billingCycle: string;
      autoRenew: 0 | 1;
    }>;

    const getNotif = db.prepare(
      `SELECT
         machine_id as machineId,
         last_online as lastOnline,
         offline_notified_at as offlineNotifiedAt,
         online_notified_at as onlineNotifiedAt,
         expiry_warn_date as expiryWarnDate,
         expired_notified_at as expiredNotifiedAt
       FROM machine_notifications WHERE machine_id = ?`
    );
    const upsertNotif = db.prepare(
      `INSERT INTO machine_notifications (
         machine_id, last_online, offline_notified_at, online_notified_at, expiry_warn_date, expired_notified_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(machine_id) DO UPDATE SET
         last_online = excluded.last_online,
         offline_notified_at = excluded.offline_notified_at,
         online_notified_at = excluded.online_notified_at,
         expiry_warn_date = excluded.expiry_warn_date,
         expired_notified_at = excluded.expired_notified_at,
         updated_at = excluded.updated_at`
    );

    const offlineEvents: Array<{ id: number; name: string; lastSeenAt: number | null }> = [];
    const onlineEvents: Array<{ id: number; name: string; lastSeenAt: number | null }> = [];
    const expiryWarnEvents: Array<{
      id: number;
      name: string;
      left: number;
      expiresAt: number;
      billingCycle: string;
      autoRenew: 0 | 1;
    }> = [];
    const expiredEvents: Array<{ id: number; name: string; expiresAt: number }> = [];

    const pendingNotifUpdates = new Map<
      number,
      {
        lastOnline: 0 | 1;
        offlineNotifiedAt: number;
        onlineNotifiedAt: number;
        expiryWarnDate: string;
        expiredNotifiedAt: number;
      }
    >();

    const saveNow = (
      machineId: number,
      lastOnline: 0 | 1,
      offlineNotifiedAt: number,
      onlineNotifiedAt: number,
      expiryWarnDate: string,
      expiredNotifiedAt: number
    ) => {
      upsertNotif.run(machineId, lastOnline, offlineNotifiedAt, onlineNotifiedAt, expiryWarnDate, expiredNotifiedAt, now);
    };

    for (const m of machines) {
      const derivedOnline = m.lastSeenAt != null && now - m.lastSeenAt <= offlineAfterMs;
      const row = getNotif.get(m.id) as
        | {
            machineId: number;
            lastOnline: number;
            offlineNotifiedAt: number;
            onlineNotifiedAt: number;
            expiryWarnDate: string;
            expiredNotifiedAt: number;
          }
        | undefined;

      if (!row) {
        saveNow(m.id, derivedOnline ? 1 : 0, 0, 0, "", 0);
        continue;
      }

      const current = {
        lastOnline: (row.lastOnline ? 1 : 0) as 0 | 1,
        offlineNotifiedAt: row.offlineNotifiedAt ?? 0,
        onlineNotifiedAt: row.onlineNotifiedAt ?? 0,
        expiryWarnDate: row.expiryWarnDate ?? "",
        expiredNotifiedAt: row.expiredNotifiedAt ?? 0,
      };

      if (derivedOnline && current.lastOnline === 0) {
        if (!cfg.notifyOnline) {
          saveNow(m.id, 1, current.offlineNotifiedAt, current.onlineNotifiedAt, current.expiryWarnDate, current.expiredNotifiedAt);
          current.lastOnline = 1;
        } else if (now - current.onlineNotifiedAt > cooldownMs) {
          onlineEvents.push({ id: m.id, name: m.name, lastSeenAt: m.lastSeenAt });
          pendingNotifUpdates.set(m.id, {
            ...current,
            lastOnline: 1,
            onlineNotifiedAt: now,
          });
        } else {
          saveNow(m.id, 1, current.offlineNotifiedAt, current.onlineNotifiedAt, current.expiryWarnDate, current.expiredNotifiedAt);
          current.lastOnline = 1;
        }
      } else if (!derivedOnline && current.lastOnline === 1) {
        if (!cfg.notifyOffline) {
          saveNow(m.id, 0, current.offlineNotifiedAt, current.onlineNotifiedAt, current.expiryWarnDate, current.expiredNotifiedAt);
          current.lastOnline = 0;
        } else if (now - current.offlineNotifiedAt > cooldownMs) {
          offlineEvents.push({ id: m.id, name: m.name, lastSeenAt: m.lastSeenAt });
          pendingNotifUpdates.set(m.id, {
            ...current,
            lastOnline: 0,
            offlineNotifiedAt: now,
          });
        } else {
          saveNow(m.id, 0, current.offlineNotifiedAt, current.onlineNotifiedAt, current.expiryWarnDate, current.expiredNotifiedAt);
          current.lastOnline = 0;
        }
      }

      if (cfg.notifyExpiry && m.expiresAt != null) {
        const left = daysLeftUtc(m.expiresAt, now);
        if (left < 0) {
          if (current.expiredNotifiedAt === 0) {
            expiredEvents.push({ id: m.id, name: m.name, expiresAt: m.expiresAt });
            pendingNotifUpdates.set(m.id, {
              ...(pendingNotifUpdates.get(m.id) ?? current),
              expiredNotifiedAt: now,
            });
          }
        } else if (cfg.expiryWarnDays > 0 && left <= cfg.expiryWarnDays) {
          if (current.expiryWarnDate !== today) {
            expiryWarnEvents.push({
              id: m.id,
              name: m.name,
              left,
              expiresAt: m.expiresAt,
              billingCycle: m.billingCycle,
              autoRenew: m.autoRenew,
            });
            pendingNotifUpdates.set(m.id, {
              ...(pendingNotifUpdates.get(m.id) ?? current),
              expiryWarnDate: today,
            });
          }
        }
      }
    }

    const sendChunked = async (title: string, lines: string[]) => {
      if (lines.length === 0) return;
      const maxLen = 3500;
      let chunk = `<b>${escapeHtml(title)}</b>\n`;
      for (const line of lines) {
        if (chunk.length + line.length + 1 > maxLen) {
          await sendTelegram(cfg, chunk);
          chunk = `<b>${escapeHtml(title)}</b>\n${line}`;
          continue;
        }
        chunk += line;
      }
      if (chunk.trim()) await sendTelegram(cfg, chunk);
    };

    const offlineLines = offlineEvents.map(
      (e) =>
        `⚠️ <b>${escapeHtml(e.name)}</b> (ID ${e.id}) 离线 · last seen ${escapeHtml(fmtDateTime(e.lastSeenAt))}\n`
    );
    const onlineLines = onlineEvents.map(
      (e) =>
        `✅ <b>${escapeHtml(e.name)}</b> (ID ${e.id}) 在线 · last seen ${escapeHtml(fmtDateTime(e.lastSeenAt))}\n`
    );
    const expiryWarnLines = expiryWarnEvents.map(
      (e) =>
        `⏳ <b>${escapeHtml(e.name)}</b> (ID ${e.id}) 剩余 <b>${e.left}</b> 天 · 到期 ${escapeHtml(
          new Date(e.expiresAt).toLocaleDateString()
        )} · ${escapeHtml(String(e.billingCycle))}${e.autoRenew ? " · 自动续费" : ""}\n`
    );
    const expiredLines = expiredEvents.map(
      (e) =>
        `🟥 <b>${escapeHtml(e.name)}</b> (ID ${e.id}) 已到期 · 到期 ${escapeHtml(new Date(e.expiresAt).toLocaleDateString())}\n`
    );

    try {
      await sendChunked("机器离线", offlineLines);
      await sendChunked("机器恢复在线", onlineLines);
      await sendChunked("即将到期提醒", expiryWarnLines);
      await sendChunked("到期提醒", expiredLines);
    } catch {
      return;
    }

    for (const [machineId, u] of pendingNotifUpdates) {
      saveNow(machineId, u.lastOnline, u.offlineNotifiedAt, u.onlineNotifiedAt, u.expiryWarnDate, u.expiredNotifiedAt);
    }
  };

  const safeTick = () => {
    tick().catch((e) => {
      // eslint-disable-next-line no-console
      console.error("[telegram] notifier tick failed", e);
    });
  };
  safeTick();
  setInterval(safeTick, intervalMs).unref();
}

function escapeHtml(s: string) {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
