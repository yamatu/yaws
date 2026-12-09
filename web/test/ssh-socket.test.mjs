import test from "node:test";
import assert from "node:assert/strict";
import {
  WS_MAX_CONNECT_RETRIES,
  WS_RETRY_DELAY_MS,
  connectTimeoutMs,
  decideSocketClose,
  detachAndClose,
  remainingConnectMs,
} from "../src/ui/sshSocket.ts";

test("connectTimeoutMs scales cleanly with hop count", () => {
  assert.equal(connectTimeoutMs(0), 30_000);
  assert.equal(connectTimeoutMs(1), 50_000);
  assert.equal(connectTimeoutMs(2), 70_000);
  assert.equal(connectTimeoutMs(-3), 30_000);
  assert.equal(connectTimeoutMs(Number.NaN), 30_000);
});

test("remainingConnectMs extends deadline when relay hops load mid-connect", () => {
  const startedAt = 10_000;
  // At +30s direct host expires, but if `/api/machines` resolved a 1-hop relay
  // in the meantime, 20s remain instead of prematurely timing out.
  assert.equal(remainingConnectMs(startedAt, startedAt + 30_000, 0), 0);
  assert.equal(remainingConnectMs(startedAt, startedAt + 30_000, 1), 20_000);
  assert.equal(remainingConnectMs(startedAt, startedAt + 50_000, 1), 0);
  assert.equal(remainingConnectMs(startedAt, startedAt + 50_000, 2), 20_000);
});

test("detachAndClose strips all handlers before closing connecting/open sockets", () => {
  let closed = 0;
  let errorCalled = false;
  const ws = {
    readyState: 0, // CONNECTING
    onopen: () => {},
    onmessage: () => {},
    onerror: () => {
      errorCalled = true;
    },
    onclose: () => {
      errorCalled = true;
    },
    close() {
      closed += 1;
      // Simulate Chrome firing onerror/onclose when closing a CONNECTING socket.
      this.onerror?.();
      this.onclose?.();
    },
  };
  detachAndClose(ws);
  assert.equal(closed, 1);
  assert.equal(errorCalled, false);
  assert.equal(ws.onopen, null);
  assert.equal(ws.onmessage, null);
  assert.equal(ws.onerror, null);
  assert.equal(ws.onclose, null);

  // Already-closed socket should still clear handlers without calling close().
  let closedAgain = 0;
  detachAndClose({
    readyState: 3, // CLOSED
    onopen: () => {},
    onmessage: () => {},
    onerror: () => {},
    onclose: () => {},
    close() {
      closedAgain += 1;
    },
  });
  assert.equal(closedAgain, 0);
});

test("decideSocketClose ignores stale/superseded sockets", () => {
  assert.deepEqual(
    decideSocketClose({
      active: false,
      wasConnected: false,
      serverErrorReceived: false,
      exitReceived: false,
      sawWsError: true,
      code: 1006,
      retryCount: 0,
    }),
    { action: "ignore" },
  );
});

test("decideSocketClose never overwrites a structured server SSH error", () => {
  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: false,
      serverErrorReceived: true,
      exitReceived: false,
      sawWsError: true,
      code: 1011,
      retryCount: 0,
    }),
    { action: "closed" },
  );
});

test("decideSocketClose retries once silently on pre-ready transport error, then surfaces ws_error", () => {
  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: false,
      serverErrorReceived: false,
      exitReceived: false,
      sawWsError: true,
      code: 1006,
      retryCount: 0,
    }),
    { action: "retry", delayMs: WS_RETRY_DELAY_MS },
  );

  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: false,
      serverErrorReceived: false,
      exitReceived: false,
      sawWsError: true,
      code: 1006,
      retryCount: WS_MAX_CONNECT_RETRIES,
    }),
    { action: "error", code: "ws_error" },
  );
});

test("decideSocketClose distinguishes clean exit vs abnormal drop after connecting", () => {
  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: true,
      serverErrorReceived: false,
      exitReceived: true,
      sawWsError: false,
      code: 1000,
      retryCount: 0,
    }),
    { action: "closed" },
  );

  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: true,
      serverErrorReceived: false,
      exitReceived: false,
      sawWsError: true,
      code: 1006,
      retryCount: 0,
    }),
    { action: "error", code: "ws_error" },
  );

  assert.deepEqual(
    decideSocketClose({
      active: true,
      wasConnected: true,
      serverErrorReceived: false,
      exitReceived: false,
      sawWsError: false,
      code: 1006,
      retryCount: 0,
    }),
    { action: "closed" },
  );
});
