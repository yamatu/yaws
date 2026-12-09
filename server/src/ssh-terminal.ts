import type { Client, ClientChannel } from "ssh2";
import WebSocket from "ws";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { Db } from "./db.js";
import type { JwtUser } from "./auth.js";
import { connectMachine, displayAddress, sshChain, sshMachine, WorkspaceError } from "./ssh.js";

const Message = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("connect"),
    machineId: z.number().int().positive(),
    cols: z.number().int().min(2).max(500),
    rows: z.number().int().min(2).max(200),
  }),
  z.object({
    type: z.literal("input"),
    dataB64: z
      .string()
      .max(64 * 1024)
      .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  }),
  z.object({
    type: z.literal("resize"),
    cols: z.number().int().min(2).max(500),
    rows: z.number().int().min(2).max(200),
  }),
]);
export type TerminalSession = {
  ws: WebSocket;
  close: (reason: string) => void;
  machineId: number;
  viaIds?: number[];
  userId: number;
};

export function terminalSocket(
  ws: WebSocket,
  db: Db,
  secret: string,
  user: JwtUser,
  sessions: Map<string, TerminalSession>,
) {
  let client: Client | undefined;
  let stream: ClientChannel | undefined;
  let started = false;
  let finished = false;
  let sessionId: string | undefined;
  let lastActivity = Date.now();
  const ctrl = new AbortController();
  let output: Buffer[] = [],
    outputBytes = 0;
  let flushTimer: NodeJS.Timeout | undefined;
  const send = (value: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
  };
  const finish = (
    reason: string,
    failed = false,
    meta?: { hopId?: number; hopName?: string },
  ) => {
    if (finished) return;
    finished = true;
    clearTimeout(connectTimer);
    clearInterval(idleTimer);
    clearTimeout(flushTimer);
    ctrl.abort();
    stream?.destroy();
    client?.destroy();
    output = [];
    if (sessionId) {
      sessions.delete(sessionId);
      if (db.open)
        db.prepare(
          "UPDATE ssh_sessions SET ended_at = ?, status = ?, reason = ? WHERE id = ? AND ended_at IS NULL",
        ).run(Date.now(), failed ? "error" : "closed", reason, sessionId);
    }
    send({
      type: failed ? "error" : "exit",
      error: reason,
      ...(meta?.hopId != null ? { hopId: meta.hopId } : {}),
      ...(meta?.hopName ? { hopName: meta.hopName } : {}),
    });
    ws.close(failed ? 1011 : 1000, reason.slice(0, 100));
  };
  let connectTimer = setTimeout(() => finish("connect_timeout", true), 25_000);
  const idleTimer = setInterval(() => {
    // Terminals are meant to stay open next to each other, so an idle one is
    // only reclaimed after two hours instead of half an hour.
    if (Date.now() - lastActivity > 120 * 60_000) finish("idle_timeout");
  }, 30000);
  const flush = () => {
    flushTimer = undefined;
    if (finished || !outputBytes) return;
    if (ws.bufferedAmount > 1024 * 1024) return finish("slow_client", true);
    send({ type: "output", dataB64: Buffer.concat(output).toString("base64") });
    output = [];
    outputBytes = 0;
  };
  ws.on("close", () => finish("socket_closed"));
  ws.on("error", () => finish("socket_error", true));
  ws.on("message", (raw) => {
    if (finished) return;
    let msg: z.infer<typeof Message>;
    try {
      msg = Message.parse(JSON.parse(raw.toString()));
    } catch {
      return finish("bad_message", true);
    }
    lastActivity = Date.now();
    if (msg.type === "input") {
      if (stream && !stream.destroyed) {
        if (stream.writableLength > 256 * 1024)
          return finish("input_limit", true);
        stream.write(Buffer.from(msg.dataB64, "base64"));
      }
      return;
    }
    if (msg.type === "resize") {
      stream?.setWindow(msg.rows, msg.cols, 0, 0);
      return;
    }
    if (started) return finish("duplicate_connect", true);
    started = true;
    if (
      sessions.size >= 128 ||
      [...sessions.values()].filter((s) => s.userId === user.id).length >= 48
    )
      return finish("session_limit", true);
    void (async () => {
      const chainIds = sshChain(db, msg.machineId);
      const hopMachines = chainIds.map((hopId) => sshMachine(db, hopId));
      const machine = hopMachines[hopMachines.length - 1];
      const relays = hopMachines.slice(0, -1);
      // Scale connect timeout with hop count so 1-hop (45s) and 2-hop (65s)
      // cross-region bastion tunnels don't fail prematurely on high latency.
      clearTimeout(connectTimer);
      connectTimer = setTimeout(
        () => finish("connect_timeout", true),
        25_000 + relays.length * 20_000,
      );

      sessionId = randomUUID();
      const viaChain = relays.map((r) => ({ id: r.id, name: r.name }));
      db.prepare(
        "INSERT INTO ssh_sessions (id, machine_id, machine_name, operator, destination, via_chain, started_at, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'connecting')",
      ).run(
        sessionId,
        machine.id,
        machine.name,
        user.username,
        `${machine.username}@${displayAddress(machine.host, machine.port)}`,
        JSON.stringify(viaChain),
        Date.now(),
      );
      sessions.set(sessionId, {
        ws,
        userId: user.id,
        machineId: machine.id,
        viaIds: relays.map((r) => r.id),
        close: (reason) => finish(reason),
      });
      client = await connectMachine(db, machine.id, secret, ctrl.signal);
      if (finished) {
        client.destroy();
        return;
      }
      client.once("close", () => finish("ssh_closed"));
      client.on("error", (err: any) => {
        const level = String(err?.level ?? "");
        const code = level === "client-timeout" ? "ssh_timeout" : "ssh_error";
        finish(code, true);
      });
      client.shell(
        { term: "xterm-256color", cols: msg.cols, rows: msg.rows },
        (err, channel) => {
          if (finished) {
            channel?.destroy();
            return;
          }
          if (err) return finish("shell_failed", true);
          stream = channel;
          clearTimeout(connectTimer);
          db.prepare(
            "UPDATE ssh_sessions SET status = 'connected' WHERE id = ?",
          ).run(sessionId);
          send({ type: "ready", sessionId });
          channel.on("data", (data: Buffer) => {
            output.push(data);
            outputBytes += data.length;
            if (outputBytes >= 32 * 1024) {
              clearTimeout(flushTimer);
              flush();
            } else if (!flushTimer) flushTimer = setTimeout(flush, 16);
          });
          channel.once("close", () => {
            flush();
            finish("exit");
          });
          channel.once("error", () => finish("shell_error", true));
        },
      );
    })().catch((error: unknown) => {
      const meta =
        error instanceof WorkspaceError
          ? { hopId: error.hopId, hopName: error.hopName }
          : undefined;
      finish(
        // Strip control characters so a hostile remote host cannot inject escape
        // sequences / line breaks into the operator's terminal status line.
        (error instanceof Error ? error.message : "ssh_connect_failed")
          // eslint-disable-next-line no-control-regex
          .replace(/[\x00-\x1f\x7f]+/g, " ")
          .trim()
          .slice(0, 300) || "ssh_connect_failed",
        true,
        meta,
      );
    });
  });
}
