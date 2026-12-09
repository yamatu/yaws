import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { sshHostname } from "./ssh.js";

export type Db = Database.Database;

export function openDb(databasePath: string): Db {
  const dir = path.dirname(databasePath);
  if (dir && dir !== "." && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new Database(databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("temp_store = MEMORY");
  // 16 MiB page cache instead of the 2 MiB default: the metrics dashboard and the
  // 1 s agent metric stream hit the same B-tree pages constantly.
  db.pragma("cache_size = -16000");
  db.pragma("foreign_keys = ON");
  // Bound WAL growth so heavy reads/backups/prunes cannot leave a multi-GB
  // -wal file pinned on disk permanently.
  db.pragma("wal_autocheckpoint = 1000");
  db.pragma("journal_size_limit = 67108864");
  migrate(db);
  return db;
}

const statementCache = new WeakMap<Db, Map<string, Database.Statement>>();

/**
 * Cached `db.prepare`. better-sqlite3 re-parses SQL on every prepare call, which is
 * measurable on the hot metric/traffic ingestion path. Statements are cached per
 * connection so a closed/reopened database never reuses a stale handle.
 */
export function memo<T = Database.Statement>(db: Db, sql: string): T {
  let cache = statementCache.get(db);
  if (!cache) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = db.prepare(sql);
    cache.set(sql, statement);
  }
  return statement as T;
}

function migrate(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ping_monitors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id INTEGER,
      target TEXT NOT NULL,
      interval_sec INTEGER NOT NULL DEFAULT 5,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ping_samples (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      monitor_id INTEGER NOT NULL REFERENCES ping_monitors(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      latency_ms REAL,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ping_monitor_at ON ping_samples(monitor_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_ping_at ON ping_samples(at);

    CREATE TABLE IF NOT EXISTS ssh_sessions (
      id TEXT PRIMARY KEY,
      machine_id INTEGER NOT NULL,
      machine_name TEXT NOT NULL,
      operator TEXT NOT NULL,
      destination TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      status TEXT NOT NULL,
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ssh_sessions_started ON ssh_sessions(started_at DESC);

    CREATE TABLE IF NOT EXISTS machines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      group_name TEXT NOT NULL DEFAULT '',
      hostname TEXT NOT NULL DEFAULT '',
      os_name TEXT NOT NULL DEFAULT '',
      os_version TEXT NOT NULL DEFAULT '',
      arch TEXT NOT NULL DEFAULT '',
      kernel_version TEXT NOT NULL DEFAULT '',
      cpu_model TEXT NOT NULL DEFAULT '',
      cpu_cores INTEGER NOT NULL DEFAULT 0,
      interval_sec INTEGER NOT NULL DEFAULT 5,
      agent_key_hash TEXT NOT NULL,
      agent_key_enc TEXT NOT NULL DEFAULT '',
      agent_ws_url TEXT NOT NULL DEFAULT '',
      ssh_host TEXT NOT NULL DEFAULT '',
      ssh_port INTEGER NOT NULL DEFAULT 22,
      ssh_user TEXT NOT NULL DEFAULT '',
      ssh_auth_type TEXT NOT NULL DEFAULT 'password',
      ssh_password_enc TEXT NOT NULL DEFAULT '',
      ssh_key_enc TEXT NOT NULL DEFAULT '',
      expires_at INTEGER,
      purchase_amount_cents INTEGER NOT NULL DEFAULT 0,
      billing_cycle TEXT NOT NULL DEFAULT 'month',
      billing_anchor_day INTEGER NOT NULL DEFAULT 0,
      auto_renew INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      deleted_at INTEGER,
      online INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id INTEGER NOT NULL,
      at INTEGER NOT NULL,
      cpu_usage REAL NOT NULL,
      mem_used INTEGER NOT NULL,
      mem_total INTEGER NOT NULL,
      disk_used INTEGER NOT NULL,
      disk_total INTEGER NOT NULL,
      net_rx_bytes INTEGER NOT NULL DEFAULT 0,
      net_tx_bytes INTEGER NOT NULL DEFAULT 0,
      tcp_conn INTEGER NOT NULL DEFAULT 0,
      udp_conn INTEGER NOT NULL DEFAULT 0,
      load_1 REAL NOT NULL DEFAULT 0,
      load_5 REAL NOT NULL DEFAULT 0,
      load_15 REAL NOT NULL DEFAULT 0,
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_metrics_machine_at ON metrics(machine_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_metrics_at ON metrics(at ASC);

    -- Latest single metric snapshot per machine (32-row hot lookup instead of
    -- probing a multi-million-row metrics B-tree on every dashboard load).
    CREATE TABLE IF NOT EXISTS machine_latest_metrics (
      machine_id INTEGER PRIMARY KEY,
      at INTEGER NOT NULL,
      cpu_usage REAL NOT NULL,
      mem_used INTEGER NOT NULL,
      mem_total INTEGER NOT NULL,
      disk_used INTEGER NOT NULL,
      disk_total INTEGER NOT NULL,
      net_rx_bytes INTEGER NOT NULL DEFAULT 0,
      net_tx_bytes INTEGER NOT NULL DEFAULT 0,
      tcp_conn INTEGER NOT NULL DEFAULT 0,
      udp_conn INTEGER NOT NULL DEFAULT 0,
      load_1 REAL NOT NULL DEFAULT 0,
      load_5 REAL NOT NULL DEFAULT 0,
      load_15 REAL NOT NULL DEFAULT 0,
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    -- Compact 5-minute uptime rollup table (retains 30d SLA in < 8 MiB even
    -- after high-frequency raw metrics are pruned).
    CREATE TABLE IF NOT EXISTS uptime_buckets_5m (
      machine_id INTEGER NOT NULL,
      bucket_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      PRIMARY KEY(machine_id, bucket_at)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_uptime_buckets_5m_at ON uptime_buckets_5m(bucket_at);

    CREATE TABLE IF NOT EXISTS traffic_monthly (
      machine_id INTEGER NOT NULL,
      month TEXT NOT NULL,
      rx_bytes INTEGER NOT NULL DEFAULT 0,
      tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(machine_id, month),
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_traffic_monthly_month ON traffic_monthly(month);

    CREATE TABLE IF NOT EXISTS traffic_monthly_state (
      machine_id INTEGER PRIMARY KEY,
      month TEXT NOT NULL,
      last_at INTEGER NOT NULL DEFAULT 0,
      last_rx_bytes INTEGER NOT NULL DEFAULT 0,
      last_tx_bytes INTEGER NOT NULL DEFAULT 0,
      usage_rx_bytes INTEGER NOT NULL DEFAULT 0,
      usage_tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS traffic_cycles (
      machine_id INTEGER NOT NULL,
      period_key TEXT NOT NULL,
      start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL,
      rx_bytes INTEGER NOT NULL DEFAULT 0,
      tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(machine_id, period_key),
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_traffic_cycles_machine_time ON traffic_cycles(machine_id, start_at, end_at);

    CREATE TABLE IF NOT EXISTS traffic_cycles_state (
      machine_id INTEGER PRIMARY KEY,
      anchor_day INTEGER NOT NULL DEFAULT 1,
      period_key TEXT NOT NULL,
      start_at INTEGER NOT NULL,
      end_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL DEFAULT 0,
      last_rx_bytes INTEGER NOT NULL DEFAULT 0,
      last_tx_bytes INTEGER NOT NULL DEFAULT 0,
      usage_rx_bytes INTEGER NOT NULL DEFAULT 0,
      usage_tx_bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS machine_notifications (
      machine_id INTEGER PRIMARY KEY,
      last_online INTEGER NOT NULL DEFAULT 0,
      offline_notified_at INTEGER NOT NULL DEFAULT 0,
      online_notified_at INTEGER NOT NULL DEFAULT 0,
      expiry_warn_date TEXT NOT NULL DEFAULT '',
      expired_notified_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY(machine_id) REFERENCES machines(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS certificate_inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
      cert_path TEXT NOT NULL,
      key_path TEXT NOT NULL DEFAULT '',
      domains TEXT NOT NULL DEFAULT '[]',
      expires_at INTEGER,
      issuer TEXT NOT NULL DEFAULT '',
      last_scan_at INTEGER NOT NULL,
      last_renew_at INTEGER,
      status TEXT NOT NULL DEFAULT 'ok',
      last_error TEXT NOT NULL DEFAULT '',
      ignored_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE(machine_id, cert_path)
    );
    CREATE INDEX IF NOT EXISTS idx_certificate_inventory_machine ON certificate_inventory(machine_id, expires_at);
  `);

  ensureColumns(db, "certificate_inventory", [
    { name: "key_path", sql: "ALTER TABLE certificate_inventory ADD COLUMN key_path TEXT NOT NULL DEFAULT ''" },
    // Deleting a record only stops YAWS tracking it; without this flag the next
    // scan re-inserted the row and the deletion looked ignored.
    { name: "ignored_at", sql: "ALTER TABLE certificate_inventory ADD COLUMN ignored_at INTEGER NOT NULL DEFAULT 0" },
  ]);

  ensureColumns(db, "machines", [
    { name: "ssh_host_fingerprint", sql: "ALTER TABLE machines ADD COLUMN ssh_host_fingerprint TEXT NOT NULL DEFAULT ''" },
    { name: "ssh_fingerprint_address", sql: "ALTER TABLE machines ADD COLUMN ssh_fingerprint_address TEXT NOT NULL DEFAULT ''" },
    { name: "sort_order", sql: "ALTER TABLE machines ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0" },
    { name: "group_name", sql: "ALTER TABLE machines ADD COLUMN group_name TEXT NOT NULL DEFAULT ''" },
    { name: "hostname", sql: "ALTER TABLE machines ADD COLUMN hostname TEXT NOT NULL DEFAULT ''" },
    { name: "os_name", sql: "ALTER TABLE machines ADD COLUMN os_name TEXT NOT NULL DEFAULT ''" },
    { name: "os_version", sql: "ALTER TABLE machines ADD COLUMN os_version TEXT NOT NULL DEFAULT ''" },
    { name: "arch", sql: "ALTER TABLE machines ADD COLUMN arch TEXT NOT NULL DEFAULT ''" },
    { name: "kernel_version", sql: "ALTER TABLE machines ADD COLUMN kernel_version TEXT NOT NULL DEFAULT ''" },
    { name: "cpu_model", sql: "ALTER TABLE machines ADD COLUMN cpu_model TEXT NOT NULL DEFAULT ''" },
    { name: "cpu_cores", sql: "ALTER TABLE machines ADD COLUMN cpu_cores INTEGER NOT NULL DEFAULT 0" },
    { name: "agent_key_enc", sql: "ALTER TABLE machines ADD COLUMN agent_key_enc TEXT NOT NULL DEFAULT ''" },
    { name: "agent_ws_url", sql: "ALTER TABLE machines ADD COLUMN agent_ws_url TEXT NOT NULL DEFAULT ''" },
    { name: "ssh_host", sql: "ALTER TABLE machines ADD COLUMN ssh_host TEXT NOT NULL DEFAULT ''" },
    { name: "ssh_port", sql: "ALTER TABLE machines ADD COLUMN ssh_port INTEGER NOT NULL DEFAULT 22" },
    { name: "ssh_user", sql: "ALTER TABLE machines ADD COLUMN ssh_user TEXT NOT NULL DEFAULT ''" },
    { name: "ssh_auth_type", sql: "ALTER TABLE machines ADD COLUMN ssh_auth_type TEXT NOT NULL DEFAULT 'password'" },
    { name: "ssh_password_enc", sql: "ALTER TABLE machines ADD COLUMN ssh_password_enc TEXT NOT NULL DEFAULT ''" },
    { name: "ssh_key_enc", sql: "ALTER TABLE machines ADD COLUMN ssh_key_enc TEXT NOT NULL DEFAULT ''" },
    // SSH relay: the machine this one is reached through, 0 for a direct
    // connection. Internal hosts without a route of their own borrow one from
    // a public jump host this way.
    { name: "via_machine_id", sql: "ALTER TABLE machines ADD COLUMN via_machine_id INTEGER NOT NULL DEFAULT 0" },
    { name: "expires_at", sql: "ALTER TABLE machines ADD COLUMN expires_at INTEGER" },
    {
      name: "purchase_amount_cents",
      sql: "ALTER TABLE machines ADD COLUMN purchase_amount_cents INTEGER NOT NULL DEFAULT 0",
    },
    { name: "billing_cycle", sql: "ALTER TABLE machines ADD COLUMN billing_cycle TEXT NOT NULL DEFAULT 'month'" },
    { name: "billing_anchor_day", sql: "ALTER TABLE machines ADD COLUMN billing_anchor_day INTEGER NOT NULL DEFAULT 0" },
    { name: "auto_renew", sql: "ALTER TABLE machines ADD COLUMN auto_renew INTEGER NOT NULL DEFAULT 0" },
    { name: "deleted_at", sql: "ALTER TABLE machines ADD COLUMN deleted_at INTEGER" },
    // Internal / bastion-only SSH hosts can opt out of the public status page.
    { name: "hide_from_public", sql: "ALTER TABLE machines ADD COLUMN hide_from_public INTEGER NOT NULL DEFAULT 0" },
  ]);

  ensureColumns(db, "ssh_sessions", [
    { name: "via_chain", sql: "ALTER TABLE ssh_sessions ADD COLUMN via_chain TEXT NOT NULL DEFAULT '[]'" },
  ]);

  db.exec("CREATE INDEX IF NOT EXISTS idx_machines_deleted_sort ON machines(deleted_at, sort_order, id)");

  // `[2001:db8::1]` was stored verbatim and could never connect; keep the bare
  // address so the socket, the trust check and the certificate list agree.
  const bracketed = db
    .prepare("SELECT id, ssh_host as host FROM machines WHERE ssh_host LIKE '[%'")
    .all() as Array<{ id: number; host: string }>;
  const fixHost = db.prepare("UPDATE machines SET ssh_host = ? WHERE id = ?");
  for (const row of bracketed) {
    const host = sshHostname(row.host);
    if (host !== row.host) fixHost.run(host, row.id);
  }

  ensureColumns(db, "users", [{ name: "auth_version", sql: "ALTER TABLE users ADD COLUMN auth_version INTEGER NOT NULL DEFAULT 0" }]);
  const pingColumns = db.prepare("PRAGMA table_info(ping_monitors)").all() as Array<{ name: string }>;
  if (!pingColumns.some((c) => c.name === "machine_id")) {
    db.transaction(() => {
      db.exec(`CREATE TABLE ping_monitors_next (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id INTEGER,
        target TEXT NOT NULL, interval_sec INTEGER NOT NULL DEFAULT 5, enabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        INSERT INTO ping_monitors_next SELECT id, NULL, target, interval_sec, 0, created_at FROM ping_monitors;
        CREATE TABLE ping_samples_next (id INTEGER PRIMARY KEY AUTOINCREMENT,
          monitor_id INTEGER NOT NULL REFERENCES ping_monitors_next(id) ON DELETE CASCADE, at INTEGER NOT NULL, latency_ms REAL, error TEXT);
        INSERT INTO ping_samples_next SELECT * FROM ping_samples;
        DROP TABLE ping_samples; DROP TABLE ping_monitors;
        ALTER TABLE ping_monitors_next RENAME TO ping_monitors;
        ALTER TABLE ping_samples_next RENAME TO ping_samples;`);
    })();
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ping_machine_target ON ping_monitors(machine_id, target);
    CREATE INDEX IF NOT EXISTS idx_ping_monitor_at ON ping_samples(monitor_id, at DESC);
    CREATE INDEX IF NOT EXISTS idx_ping_at ON ping_samples(at);
    CREATE TABLE IF NOT EXISTS ssh_shortcuts (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id INTEGER NOT NULL
      REFERENCES machines(id) ON DELETE CASCADE, name TEXT NOT NULL, command TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bastion_shortcuts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      command TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, machine_id INTEGER NOT NULL,
      operator_id INTEGER NOT NULL, action TEXT NOT NULL, path TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_workspace_audit_machine ON workspace_audit(machine_id, at DESC);
    CREATE TABLE IF NOT EXISTS ai_runs (id TEXT PRIMARY KEY, machine_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      root TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS ai_proposals (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES ai_runs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, path TEXT NOT NULL, before_text TEXT NOT NULL, after_text TEXT NOT NULL,
      revision TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
    CREATE TABLE IF NOT EXISTS ai_conversations (id TEXT PRIMARY KEY, machine_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
      title TEXT NOT NULL, root TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_ai_conversations_scope ON ai_conversations(user_id, machine_id, updated_at DESC);`);

  // Chat support: a run is one turn of a conversation and carries the tool trace.
  ensureColumns(db, "ai_runs", [
    { name: "conversation_id", sql: "ALTER TABLE ai_runs ADD COLUMN conversation_id TEXT NOT NULL DEFAULT ''" },
    { name: "trace", sql: "ALTER TABLE ai_runs ADD COLUMN trace TEXT NOT NULL DEFAULT ''" },
    // Token usage of the turn, so the panel can show what a conversation has
    // cost as soon as it is reopened instead of only while an answer streams.
    { name: "usage", sql: "ALTER TABLE ai_runs ADD COLUMN usage TEXT NOT NULL DEFAULT ''" },
    // JSON list of `ai_images` ids attached to the question.
    { name: "images", sql: "ALTER TABLE ai_runs ADD COLUMN images TEXT NOT NULL DEFAULT ''" },
    // Encrypted JSON of the messages the operator sent while the turn ran.
    { name: "steers", sql: "ALTER TABLE ai_runs ADD COLUMN steers TEXT NOT NULL DEFAULT ''" },
  ]);
  db.exec(
    `CREATE TABLE IF NOT EXISTS ai_images (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,
      run_id TEXT NOT NULL, user_id INTEGER NOT NULL, mime TEXT NOT NULL, data TEXT NOT NULL,
      created_at INTEGER NOT NULL);
     CREATE INDEX IF NOT EXISTS idx_ai_images_conversation ON ai_images(conversation_id);`,
  );
  // The picker shows which model produced a conversation.
  ensureColumns(db, "ai_conversations", [
    { name: "model", sql: "ALTER TABLE ai_conversations ADD COLUMN model TEXT NOT NULL DEFAULT ''" },
    { name: "summary", sql: "ALTER TABLE ai_conversations ADD COLUMN summary TEXT NOT NULL DEFAULT ''" },
    { name: "summary_up_to_run_id", sql: "ALTER TABLE ai_conversations ADD COLUMN summary_up_to_run_id TEXT NOT NULL DEFAULT ''" },
  ]);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_ai_runs_conversation ON ai_runs(conversation_id, created_at)",
  );
  ensureColumns(db, "ai_proposals", [
    { name: "result", sql: "ALTER TABLE ai_proposals ADD COLUMN result TEXT NOT NULL DEFAULT ''" },
    // Which server an approval card belongs to. 0 keeps the old behaviour of
    // "the machine the run belongs to", so rows written before the multi-host
    // assistant existed still apply to the right server.
    {
      name: "machine_id",
      sql: "ALTER TABLE ai_proposals ADD COLUMN machine_id INTEGER NOT NULL DEFAULT 0",
    },
  ]);

  // Extra servers a conversation is allowed to work on, on top of the machine
  // the chat was opened from. Kept in its own table so the same conversation
  // can be reopened with a different set without rewriting its runs.
  db.exec(
    `CREATE TABLE IF NOT EXISTS ai_conversation_hosts (
      conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
      machine_id INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (conversation_id, machine_id));
     CREATE INDEX IF NOT EXISTS idx_ai_conversation_hosts
       ON ai_conversation_hosts(conversation_id);`,
  );

  ensureColumns(db, "metrics", [
    { name: "net_rx_bytes", sql: "ALTER TABLE metrics ADD COLUMN net_rx_bytes INTEGER NOT NULL DEFAULT 0" },
    { name: "net_tx_bytes", sql: "ALTER TABLE metrics ADD COLUMN net_tx_bytes INTEGER NOT NULL DEFAULT 0" },
    { name: "tcp_conn", sql: "ALTER TABLE metrics ADD COLUMN tcp_conn INTEGER NOT NULL DEFAULT 0" },
    { name: "udp_conn", sql: "ALTER TABLE metrics ADD COLUMN udp_conn INTEGER NOT NULL DEFAULT 0" },
    { name: "load_1", sql: "ALTER TABLE metrics ADD COLUMN load_1 REAL NOT NULL DEFAULT 0" },
    { name: "load_5", sql: "ALTER TABLE metrics ADD COLUMN load_5 REAL NOT NULL DEFAULT 0" },
    { name: "load_15", sql: "ALTER TABLE metrics ADD COLUMN load_15 REAL NOT NULL DEFAULT 0" },
  ]);

  // Drop redundant index left over from reverted commit f3b39be (SQLite rowid
  // indexes on (machine_id, at DESC) already store id as the trailing key).
  db.exec("DROP INDEX IF EXISTS idx_metrics_machine_at_id");

  // Keep machine_latest_metrics and uptime_buckets_5m automatically in sync
  // for every metrics insert (live agent ingestion, tests, or imports).
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_metrics_after_insert
    AFTER INSERT ON metrics
    BEGIN
      INSERT INTO machine_latest_metrics (
        machine_id, at, cpu_usage, mem_used, mem_total, disk_used, disk_total,
        net_rx_bytes, net_tx_bytes, tcp_conn, udp_conn, load_1, load_5, load_15
      ) VALUES (
        NEW.machine_id, NEW.at, NEW.cpu_usage, NEW.mem_used, NEW.mem_total, NEW.disk_used, NEW.disk_total,
        NEW.net_rx_bytes, NEW.net_tx_bytes, NEW.tcp_conn, NEW.udp_conn, NEW.load_1, NEW.load_5, NEW.load_15
      )
      ON CONFLICT(machine_id) DO UPDATE SET
        at = excluded.at,
        cpu_usage = excluded.cpu_usage,
        mem_used = excluded.mem_used,
        mem_total = excluded.mem_total,
        disk_used = excluded.disk_used,
        disk_total = excluded.disk_total,
        net_rx_bytes = excluded.net_rx_bytes,
        net_tx_bytes = excluded.net_tx_bytes,
        tcp_conn = excluded.tcp_conn,
        udp_conn = excluded.udp_conn,
        load_1 = excluded.load_1,
        load_5 = excluded.load_5,
        load_15 = excluded.load_15
      WHERE excluded.at >= machine_latest_metrics.at;

      INSERT INTO uptime_buckets_5m (machine_id, bucket_at, last_at)
      VALUES (NEW.machine_id, (NEW.at / 300000) * 300000, NEW.at)
      ON CONFLICT(machine_id, bucket_at) DO UPDATE SET
        last_at = excluded.last_at
      WHERE excluded.last_at > uptime_buckets_5m.last_at;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_metrics_after_delete
    AFTER DELETE ON metrics
    BEGIN
      DELETE FROM machine_latest_metrics
      WHERE machine_id = OLD.machine_id AND at = OLD.at;
    END;
  `);

  // Best-effort backfill of machine_latest_metrics for active machines missing a row.
  try {
    const missing = db
      .prepare(
        `SELECT m.id FROM machines m
         LEFT JOIN machine_latest_metrics l ON l.machine_id = m.id
         WHERE m.deleted_at IS NULL AND l.machine_id IS NULL`
      )
      .all() as Array<{ id: number }>;
    if (missing.length > 0) {
      const fetchLatest = db.prepare(
        `SELECT machine_id, at, cpu_usage, mem_used, mem_total, disk_used, disk_total,
                net_rx_bytes, net_tx_bytes, tcp_conn, udp_conn, load_1, load_5, load_15
         FROM metrics WHERE machine_id = ? ORDER BY at DESC LIMIT 1`
      );
      const upsertLatest = db.prepare(
        `INSERT OR REPLACE INTO machine_latest_metrics (
           machine_id, at, cpu_usage, mem_used, mem_total, disk_used, disk_total,
           net_rx_bytes, net_tx_bytes, tcp_conn, udp_conn, load_1, load_5, load_15
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      db.transaction(() => {
        for (const { id } of missing) {
          const row = fetchLatest.get(id) as any;
          if (!row) continue;
          upsertLatest.run(
            row.machine_id, row.at, row.cpu_usage, row.mem_used, row.mem_total,
            row.disk_used, row.disk_total, row.net_rx_bytes, row.net_tx_bytes,
            row.tcp_conn, row.udp_conn, row.load_1, row.load_5, row.load_15,
          );
        }
      })();
    }
  } catch {
    // ignore
  }

  // Best-effort backfill for existing rows
  try {
    db.exec("UPDATE machines SET sort_order = id WHERE sort_order = 0");
  } catch {
    // ignore
  }

  // Best-effort backfill billing anchor day:
  // - prefer expires_at day-of-month (UTC)
  // - fallback to created_at day-of-month (UTC)
  try {
    db.exec(`
      UPDATE machines
      SET billing_anchor_day = CASE
        WHEN billing_anchor_day != 0 THEN billing_anchor_day
        WHEN expires_at IS NOT NULL THEN CAST(strftime('%d', expires_at / 1000, 'unixepoch') AS INTEGER)
        ELSE CAST(strftime('%d', created_at / 1000, 'unixepoch') AS INTEGER)
      END
      WHERE billing_anchor_day = 0
    `);
  } catch {
    // ignore
  }
}

function ensureColumns(db: Db, table: string, cols: Array<{ name: string; sql: string }>) {
  const existing = new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((r: any) => String(r.name))
  );
  for (const c of cols) {
    if (existing.has(c.name)) continue;
    db.exec(c.sql);
  }
}
