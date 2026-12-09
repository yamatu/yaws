import type { Database } from "better-sqlite3";
import { memo } from "./db.js";

export type UptimeBucketState = "up" | "warn" | "down";

export type UptimeOptions = {
  machineId: number;
  hours: number;
  bucketMin: number;
  offlineAfterMin: number;
};

/** Maximum buckets returned per request (prevents 30d/1m = 43,200-bucket DoS). */
export const MAX_UPTIME_BUCKETS = 720;

export function normalizeUptimeOptions(opts: Omit<UptimeOptions, "machineId">) {
  const hours = Math.max(1, Math.min(24 * 30, Math.floor(Number.isFinite(opts.hours) && opts.hours > 0 ? opts.hours : 24)));
  let bucketMin = Math.max(1, Math.min(60, Math.floor(Number.isFinite(opts.bucketMin) && opts.bucketMin > 0 ? opts.bucketMin : 5)));
  const offlineAfterMin = Math.max(
    1,
    Math.min(24 * 60, Math.floor(Number.isFinite(opts.offlineAfterMin) && opts.offlineAfterMin > 0 ? opts.offlineAfterMin : 5)),
  );
  if ((hours * 60) / bucketMin > MAX_UPTIME_BUCKETS) {
    bucketMin = Math.min(60, Math.ceil((hours * 60) / MAX_UPTIME_BUCKETS));
  }
  return { hours, bucketMin, offlineAfterMin };
}

/**
 * Bucket a machine's metric samples into up/warn/down points in O(1) SQL queries.
 *
 * Uses the compact 5-minute rollup table (`uptime_buckets_5m`, which retains 30d
 * of SLA history in < 8 MiB) when available and `bucketMin >= 5`, falling back to
 * a single grouped range scan on `metrics` for finer resolutions or fresh tests.
 */
export function computeUptimeBuckets(
  db: Database,
  opts: UptimeOptions,
  now = Date.now(),
) {
  const { hours, bucketMin, offlineAfterMin } = normalizeUptimeOptions(opts);

  const endAt = now;
  const bucketMs = bucketMin * 60_000;
  const startAt = endAt - hours * 60 * 60_000;
  const bucketsCount = Math.min(MAX_UPTIME_BUCKETS, Math.max(1, Math.floor((endAt - startAt) / bucketMs)));
  const offlineAfterMs = offlineAfterMin * 60_000;

  let lastAt: number | null = null;
  const maxByBucket = new Map<number, number>();

  // 1) Read exact prior sample + grouped buckets from raw `metrics` (fast single
  //    indexed range scan; raw metrics retain recent 48h).
  const prevRaw = memo(
    db,
    "SELECT at FROM metrics WHERE machine_id = ? AND at < ? ORDER BY at DESC LIMIT 1",
  ).get(opts.machineId, startAt) as { at: number } | undefined;
  if (prevRaw?.at != null) lastAt = Number(prevRaw.at);

  const rawGrouped = memo(
    db,
    `SELECT CASE WHEN at <= ? THEN 0 ELSE CAST((at - ? - 1) / ? AS INTEGER) END AS b, MAX(at) AS at
     FROM metrics
     WHERE machine_id = ? AND at >= ? AND at <= ?
     GROUP BY b
     ORDER BY b ASC`,
  ).all(startAt, startAt, bucketMs, opts.machineId, startAt, endAt) as Array<{ b: number; at: number }>;
  for (const row of rawGrouped) {
    const idx = Math.max(0, Math.min(bucketsCount - 1, Number(row.b)));
    const at = Number(row.at);
    const cur = maxByBucket.get(idx);
    if (cur == null || at > cur) maxByBucket.set(idx, at);
  }

  // 2) Merge compact 5-minute rollups for older ranges whose raw metrics were pruned.
  const startBucket = Math.floor(startAt / 300_000) * 300_000;
  const endBucket = Math.floor(endAt / 300_000) * 300_000;
  if (lastAt == null) {
    const prevRollup = memo(
      db,
      "SELECT last_at as at FROM uptime_buckets_5m WHERE machine_id = ? AND bucket_at < ? ORDER BY bucket_at DESC LIMIT 1",
    ).get(opts.machineId, startBucket) as { at: number } | undefined;
    if (prevRollup?.at != null) lastAt = Number(prevRollup.at);
  }
  const rollupRows = memo(
    db,
    "SELECT last_at as at FROM uptime_buckets_5m WHERE machine_id = ? AND bucket_at >= ? AND bucket_at <= ? ORDER BY bucket_at ASC",
  ).all(opts.machineId, startBucket, endBucket) as Array<{ at: number }>;
  for (const row of rollupRows) {
    const at = Number(row.at);
    if (at < startAt) {
      if (lastAt == null || at > lastAt) lastAt = at;
      continue;
    }
    if (at > endAt) continue;
    const idx = at <= startAt ? 0 : Math.min(bucketsCount - 1, Math.floor((at - startAt - 1) / bucketMs));
    const cur = maxByBucket.get(idx);
    if (cur == null || at > cur) maxByBucket.set(idx, at);
  }

  let upCount = 0;
  let warnCount = 0;
  let downCount = 0;

  const buckets: Array<{ at: number; state: UptimeBucketState }> = [];
  for (let i = 0; i < bucketsCount; i++) {
    const bucketEnd = startAt + (i + 1) * bucketMs;
    const hit = maxByBucket.get(i);
    if (hit != null && (lastAt == null || hit > lastAt)) lastAt = hit;

    let state: UptimeBucketState = "down";
    if (lastAt != null) {
      const delta = bucketEnd - lastAt;
      if (delta <= offlineAfterMs) state = "up";
      else if (delta <= offlineAfterMs * 3) state = "warn";
      else state = "down";
    }

    if (state === "up") upCount++;
    else if (state === "warn") warnCount++;
    else downCount++;

    buckets.push({ at: bucketEnd, state });
  }

  const total = Math.max(1, buckets.length);
  return {
    machineId: opts.machineId,
    startAt,
    endAt,
    bucketMin,
    hours,
    offlineAfterMin,
    upPct: upCount / total,
    counts: { up: upCount, warn: warnCount, down: downCount, total },
    buckets,
  };
}
