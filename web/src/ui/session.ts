import { apiFetch, registerSessionExpiredHook } from "./api";
import { clearToken, getToken, setToken, tokenPersisted } from "./auth";

export type SessionUser = { id: number; username: string; role: string };

let current: { token: string; user: SessionUser } | null = null;
let pending: { epoch: number; promise: Promise<SessionUser> } | null = null;
let epoch = 0;

registerSessionExpiredHook(() => {
  epoch += 1;
  current = null;
  pending = null;
});

/** The verified user of the cached login, or null before the first check. */
export function currentUser(): SessionUser | null {
  return current?.user ?? null;
}

/** True when `token` has already been verified with the server in this tab. */
export function hasVerifiedSession(token: string | null = getToken()): boolean {
  return Boolean(token && current && current.token === token);
}

/** Seeds the verified session cache right after a successful login or credential update. */
export function seedSession(token: string, user?: SessionUser | null) {
  epoch += 1;
  pending = null;
  current = user ? { token, user } : null;
}

/**
 * Only local URLs may be used as a post-login redirect, so `?next=` cannot be
 * turned into an open redirect.
 */
export function safeNext(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw.startsWith("/")) return null;
  if (raw.startsWith("//") || raw.includes("\\")) return null;
  return raw;
}

export type LoadSessionOptions = {
  /** Also check for an HttpOnly server session cookie when storage has no token. */
  allowCookieRestore?: boolean;
  /** Keep errors local instead of forcing a hard window redirect on 401. */
  silent?: boolean;
};

/**
 * Checks a cached login with the server and remembers the answer for this page
 * load. While the session is in use the server slides its expiry forward and
 * hands out a replacement token, so an active operator is not signed out.
 */
export function loadSession(opts?: LoadSessionOptions): Promise<SessionUser> {
  const token = getToken();
  if (!token && !opts?.allowCookieRestore) {
    return Promise.reject(new Error("missing_token"));
  }
  if (token && current && current.token === token) {
    return Promise.resolve(current.user);
  }
  if (pending && pending.epoch === epoch) return pending.promise;
  const reqEpoch = epoch;
  const persist = token ? tokenPersisted() : true;
  const promise = apiFetch<{ user: SessionUser; token?: string; persist?: boolean }>("/api/me", {
    suppressAuthRedirect: opts?.silent,
  })
    .then((res) => {
      // Ignore stale responses if the user logged out or re-logged while in flight.
      if (reqEpoch !== epoch) return res.user;
      const resolvedPersist = typeof res.persist === "boolean" ? res.persist : persist;
      const activeToken = res.token ?? token;
      if (res.token && res.token !== token) {
        setToken(res.token, resolvedPersist);
      }
      if (activeToken) {
        current = { token: activeToken, user: res.user };
      }
      return res.user;
    })
    .finally(() => {
      if (pending?.promise === promise) pending = null;
    });
  pending = { epoch: reqEpoch, promise };
  return promise;
}

export function forgetSession() {
  epoch += 1;
  current = null;
  pending = null;
  clearToken();
}

export async function logoutSession(allDevices = false) {
  const token = getToken();
  forgetSession();
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ allDevices }),
    });
  } catch {
    // Local session is already cleared; ignore network errors during logout.
  }
}
