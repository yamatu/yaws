import { clearToken, getToken } from "./auth";

export const API_BASE = "";

export type ApiFetchInit = RequestInit & {
  /** Skip hard navigation to `/login` when a session check handles 401 itself. */
  suppressAuthRedirect?: boolean;
};

const SESSION_AUTH_ERRORS = new Set(["missing_token", "invalid_token", "unauthorized"]);

let onSessionExpiredHook: (() => void) | null = null;

/** Registers a callback (used by `session.ts`) to clear in-memory session state on 401. */
export function registerSessionExpiredHook(fn: () => void) {
  onSessionExpiredHook = fn;
}

/**
 * A cached login the server no longer accepts must not leave the app showing
 * empty pages: drop it and send the operator back to the login form with a
 * hint, remembering where they were so they can carry on after signing in.
 */
function expiredLogin(path: string, errorCode: string | undefined, suppressRedirect?: boolean) {
  if (path.startsWith("/api/auth/")) return; // a rejected password is a form error
  // Only treat an actual YAWS session failure as an expired login — never let
  // wrong currentPassword (`invalid_credentials`) or upstream OAuth 401s
  // (`official_auth_expired`) wipe the operator's admin session.
  if (errorCode && !SESSION_AUTH_ERRORS.has(errorCode)) return;
  const hadToken = Boolean(getToken());
  clearToken();
  onSessionExpiredHook?.();
  if (!hadToken || suppressRedirect) return;
  if (typeof window === "undefined" || !window.location) return;
  const { pathname, search } = window.location;
  if (pathname === "/login") return;
  const next = `${pathname}${search}`;
  window.location.replace(
    `/login?expired=1${next && next !== "/" ? `&next=${encodeURIComponent(next)}` : ""}`,
  );
}

async function httpError(path: string, res: Response, suppressRedirect?: boolean): Promise<Error> {
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    // ignore
  }
  const errorCode = typeof body?.error === "string" ? body.error : undefined;
  if (res.status === 401) expiredLogin(path, errorCode, suppressRedirect);
  const err = new Error(errorCode ?? `http_${res.status}`);
  (err as any).status = res.status;
  if (body && typeof body === "object") {
    if (body.hopId != null) (err as any).hopId = body.hopId;
    if (body.hopName != null) (err as any).hopName = body.hopName;
  }
  return err;
}

export async function apiFetch<T>(path: string, init?: ApiFetchInit): Promise<T> {
  const { suppressAuthRedirect, ...rest } = init ?? {};
  const token = getToken();
  const headers: HeadersInit = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(rest.body ? { "content-type": "application/json" } : {}),
    ...(rest.headers ?? {}),
  };
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "same-origin",
    ...rest,
    headers,
  });
  if (!res.ok) throw await httpError(path, res, suppressAuthRedirect);
  return (await res.json()) as T;
}

export async function apiFetchText(path: string, init?: ApiFetchInit): Promise<string> {
  const { suppressAuthRedirect, ...rest } = init ?? {};
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "same-origin",
    ...rest,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  if (!res.ok) throw await httpError(path, res, suppressAuthRedirect);
  return await res.text();
}

export async function apiFetchBlob(
  path: string,
  init?: ApiFetchInit
): Promise<{ blob: Blob; filename?: string; contentType?: string }> {
  const { suppressAuthRedirect, ...rest } = init ?? {};
  const token = getToken();
  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "same-origin",
    ...rest,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(rest.headers ?? {}),
    },
  });
  if (!res.ok) throw await httpError(path, res, suppressAuthRedirect);
  const cd = res.headers.get("content-disposition") ?? "";
  const m = cd.match(/filename=\"?([^\";]+)\"?/i);
  const filename = m?.[1];
  const contentType = res.headers.get("content-type") ?? undefined;
  const blob = await res.blob();
  return { blob, filename, contentType };
}

export type Machine = {
  id: number;
  name: string;
  notes: string;
  sortOrder: number;
  groupName: string;
  hostname?: string;
  osName?: string;
  osVersion?: string;
  arch?: string;
  kernelVersion?: string;
  cpuModel?: string;
  cpuCores?: number;
  intervalSec: number;
  agentWsUrl: string;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  sshAuthType?: "password" | "key";
  sshHasPassword?: boolean;
  sshHasKey?: boolean;
  sshTrusted?: boolean;
  hideFromPublic?: boolean;
  /** Machine id this host is reached through (0/absent = direct). */
  viaMachineId?: number;
  viaName?: string;
  viaChildrenCount?: number;
  activeSessions?: number;
  expiresAt: number | null;
  purchaseAmountCents: number;
  billingCycle: "month" | "quarter" | "half_year" | "year" | "two_year" | "three_year";
  autoRenew: 0 | 1;
  createdAt: number;
  updatedAt: number;
  lastSeenAt: number | null;
  online: 0 | 1;
  monthTraffic?: { month: string; startAt?: number; endAt?: number; rxBytes: number; txBytes: number };
};

export type MachineSummary = Machine & { latestMetric: Metric | null };

export type Metric = {
  at: number;
  cpuUsage: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRxBytes: number;
  netTxBytes: number;
  tcpConn?: number;
  udpConn?: number;
  load1: number;
  load5: number;
  load15: number;
};

export type PublicMachine = {
  id: number;
  name: string;
  online: 0 | 1;
  lastSeenAt: number | null;
  expiresAt: number | null;
  billingCycle: "month" | "quarter" | "half_year" | "year" | "two_year" | "three_year";
  autoRenew: 0 | 1;
  groupName?: string;
  monthTraffic?: { month: string; startAt?: number; endAt?: number; rxBytes: number; txBytes: number };
  latestMetric: (Metric & { netRxBytes: number; netTxBytes: number; load1: number; load5: number; load15: number }) | null;
};

export type UptimeBucketState = "up" | "warn" | "down";

export type UptimeSummary = {
  machineId: number;
  startAt: number;
  endAt: number;
  bucketMin: number;
  hours: number;
  offlineAfterMin: number;
  upPct: number;
  counts: { up: number; warn: number; down: number; total: number };
  buckets: Array<{ at: number; state: UptimeBucketState }>;
};

export type PublicMachineDetail = {
  machine: {
    id: number;
    name: string;
    groupName: string;
    expiresAt: number | null;
    billingCycle: "month" | "quarter" | "half_year" | "year" | "two_year" | "three_year";
    autoRenew: 0 | 1;
    lastSeenAt: number | null;
    online: 0 | 1;
    monthTraffic?: { month: string; startAt?: number; endAt?: number; rxBytes: number; txBytes: number };
  };
  metrics: Metric[];
};
