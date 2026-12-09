export const WS_RETRY_DELAY_MS = 1000;
export const WS_MAX_CONNECT_RETRIES = 1;

/**
 * Frontend safety-net timeout while establishing WebSSH. Always sits slightly
 * above the server's per-hop timeout (25s + 20s/relay) so the server's specific
 * SSH error arrives before the browser gives up.
 */
export function connectTimeoutMs(hopCount: number): number {
  const hops = Number.isFinite(hopCount) ? Math.max(0, Math.floor(hopCount)) : 0;
  return 30_000 + hops * 20_000;
}

/**
 * Remaining milliseconds until connect timeout, dynamically respecting a
 * hopCount that became known after the socket started (e.g. once `/api/machines`
 * finishes loading). Returns 0 when the deadline has actually expired.
 */
export function remainingConnectMs(
  startedAt: number,
  now: number,
  hopCount: number,
): number {
  return Math.max(0, startedAt + connectTimeoutMs(hopCount) - now);
}

export type CloseDecision =
  | { action: "ignore" }
  | { action: "retry"; delayMs: number }
  | { action: "error"; code: "ws_error" }
  | { action: "closed" };

export function decideSocketClose(input: {
  active: boolean;
  wasConnected: boolean;
  serverErrorReceived: boolean;
  exitReceived: boolean;
  sawWsError: boolean;
  code: number;
  retryCount: number;
}): CloseDecision {
  if (!input.active) return { action: "ignore" };
  // Server already delivered a structured error (e.g. ssh_auth_failed,
  // via_untrusted, connect_timeout): never clobber it with generic ws_error.
  if (input.serverErrorReceived) return { action: "closed" };
  // Graceful close or remote shell exit: simply mark closed.
  if (input.exitReceived || input.code === 1000) return { action: "closed" };
  // Abnormal close before SSH ever became ready: retry transiently once during
  // high-latency/proxy hiccups instead of immediately flashing a false error.
  if (!input.wasConnected) {
    if (input.retryCount < WS_MAX_CONNECT_RETRIES) {
      return { action: "retry", delayMs: WS_RETRY_DELAY_MS };
    }
    return { action: "error", code: "ws_error" };
  }
  // Already-connected session dropped abnormally without an exit/error frame.
  return input.sawWsError
    ? { action: "error", code: "ws_error" }
    : { action: "closed" };
}

export type MinimalSocket = {
  readyState: number;
  onopen: ((...args: any[]) => any) | null;
  onmessage: ((...args: any[]) => any) | null;
  onerror: ((...args: any[]) => any) | null;
  onclose: ((...args: any[]) => any) | null;
  close: (code?: number, reason?: string) => void;
};

/**
 * Detaches all event handlers BEFORE closing a WebSocket so an intentional
 * teardown (effect cleanup, manual disconnect, reconnect) can never fire an
 * asynchronous `onerror` / `onclose` from a still-CONNECTING socket.
 */
export function detachAndClose(ws: MinimalSocket | null | undefined): void {
  if (!ws) return;
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  try {
    // 0 = CONNECTING, 1 = OPEN
    if (ws.readyState === 0 || ws.readyState === 1) {
      ws.close();
    }
  } catch {
    // ignore
  }
}
