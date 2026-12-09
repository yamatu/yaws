import { memo, type Db } from "./db.js";

type RawSample = {
  at: number;
  latency: number | null;
  error: string | null;
};

type PointAgg = {
  at: number;
  endAt: number;
  count: number;
  received: number;
  lost: number;
  unavailable: number;
  latencySum: number;
  minMs: number | null;
  maxMs: number | null;
};

/**
 * Computes bucketed series and summary stats in a single indexed pass over
 * `ping_samples` (avoiding the previous double window scan + SQLite temp sort).
 */
export function pingSeries(
  db: Db,
  monitorId: number,
  rangeMin: number,
  intervalSec: number,
  now = Date.now(),
) {
  const endAt = now;
  const startAt = now - rangeMin * 60000;
  const bucketMs = Math.max(
    intervalSec * 1000,
    Math.ceil((rangeMin * 60000) / 240),
  );
  const rows = memo(
    db,
    `SELECT at, latency_ms as latency, error
     FROM ping_samples
     WHERE monitor_id = ? AND at >= ? AND at <= ?
     ORDER BY at DESC`,
  ).all(monitorId, startAt, endAt) as RawSample[];

  // Walk in ascending `at` order (rows arrived DESC from idx_ping_monitor_at).
  const buckets = new Map<number, PointAgg>();
  let count = 0;
  let received = 0;
  let lost = 0;
  let unavailable = 0;
  let minMs: number | null = null;
  let maxMs: number | null = null;
  let latencySum = 0;
  let jitterSum = 0;
  let jitterCount = 0;
  let prevLatency: number | null = null;
  let prevAt = 0;
  const jitterGapMax = intervalSec * 3000;

  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const isReceived = r.latency !== null && r.error === null;
    const isLost = r.error === "timeout_or_unreachable";
    const isUnavailable = !isReceived && !isLost;
    const key = Math.floor((r.at - startAt) / bucketMs);

    let b = buckets.get(key);
    if (!b) {
      b = {
        at: r.at,
        endAt: r.at,
        count: 0,
        received: 0,
        lost: 0,
        unavailable: 0,
        latencySum: 0,
        minMs: null,
        maxMs: null,
      };
      buckets.set(key, b);
    }
    b.endAt = r.at;
    b.count++;
    count++;

    if (isReceived && r.latency !== null) {
      b.received++;
      b.latencySum += r.latency;
      if (b.minMs === null || r.latency < b.minMs) b.minMs = r.latency;
      if (b.maxMs === null || r.latency > b.maxMs) b.maxMs = r.latency;

      received++;
      latencySum += r.latency;
      if (minMs === null || r.latency < minMs) minMs = r.latency;
      if (maxMs === null || r.latency > maxMs) maxMs = r.latency;

      if (prevLatency !== null && r.at - prevAt <= jitterGapMax) {
        jitterSum += Math.abs(r.latency - prevLatency);
        jitterCount++;
      }
      prevLatency = r.latency;
      prevAt = r.at;
    } else {
      if (isLost) {
        b.lost++;
        lost++;
      } else if (isUnavailable) {
        b.unavailable++;
        unavailable++;
      }
      prevLatency = null;
    }
  }

  const points = Array.from(buckets.values()).map((b) => ({
    at: b.at,
    endAt: b.endAt,
    count: b.count,
    received: b.received,
    lost: b.lost,
    unavailable: b.unavailable,
    latencyMs: b.received ? b.latencySum / b.received : null,
    minMs: b.minMs,
    maxMs: b.maxMs,
  }));

  return {
    startAt,
    endAt,
    bucketMs,
    points,
    summary: {
      count,
      received,
      lost,
      unavailable,
      minMs,
      maxMs,
      avgMs: received ? latencySum / received : null,
      jitterMs: jitterCount ? jitterSum / jitterCount : null,
      lossPct: received + lost ? (lost / (received + lost)) * 100 : null,
    },
  };
}
