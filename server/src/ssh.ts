import { Client, type ClientChannel, type ConnectConfig } from "ssh2";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Db } from "./db.js";
import { decryptText } from "./crypto.js";

/** How many jump hosts one SSH connection may span (the target machine is not
 *  counted). A bastion plus one extra hop covers real setups; a longer chain is
 *  almost always a misconfiguration, and every extra hop is another session
 *  that has to stay healthy for the terminal to work. */
export const MAX_SSH_HOPS = 2;

export class WorkspaceError extends Error {
  public hopId?: number;
  public hopName?: string;
  constructor(
    public status: number,
    message: string,
    meta?: { hopId?: number; hopName?: string },
  ) {
    super(message);
    if (meta?.hopId != null) this.hopId = meta.hopId;
    if (meta?.hopName != null) this.hopName = meta.hopName;
  }
}
export type SshMachine = {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: string;
  password: string;
  privateKey: string;
  fingerprint: string;
  fingerprintAddress: string;
  /** Machine id this one is reached through, 0 for a direct connection. */
  via: number;
};

/** Same as `sshMachine`, but a missing hop is reported as the relay problem it
 *  is: "machine 7 has no SSH" is actionable, "ssh_not_configured" on an
 *  unrelated screen is not. */
export function sshMachine(db: Db, id: number, jump = false): SshMachine {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new WorkspaceError(400, "bad_machine_id");
  const machine = db
    .prepare(
      `SELECT id, name, ssh_host as host, ssh_port as port, ssh_user as username,
    ssh_auth_type as authType, ssh_password_enc as password, ssh_key_enc as privateKey,
    ssh_host_fingerprint as fingerprint, ssh_fingerprint_address as fingerprintAddress,
    via_machine_id as via
    FROM machines WHERE id = ? AND deleted_at IS NULL`,
    )
    .get(id) as SshMachine | undefined;
  if (!machine) throw new WorkspaceError(404, "machine_not_found");
  machine.host = sshHostname(machine.host);
  if (!machine.host || !machine.username.trim())
    throw new WorkspaceError(
      409,
      jump ? "via_not_configured" : "ssh_not_configured",
      jump ? { hopId: machine.id, hopName: machine.name } : undefined,
    );
  return machine;
}

/**
 * Machine ids to open a connection through, outermost first: the last entry is
 * the machine the operator asked for, every earlier one is a jump host. A
 * machine that names itself, directly or through a chain, is refused instead of
 * being dialled forever.
 */
export function sshChain(db: Db, id: number): number[] {
  const chain = [id];
  const seen = new Set<number>([id]);
  let current = sshMachine(db, id);
  while (current.via) {
    const via = current.via;
    if (seen.has(via)) throw new WorkspaceError(409, "via_loop");
    if (chain.length > MAX_SSH_HOPS) throw new WorkspaceError(409, "via_depth");
    seen.add(via);
    current = sshMachine(db, via, true);
    chain.push(current.id);
  }
  return chain.reverse();
}

/** Maximum depth of downstream machines currently reaching the network through `id`. */
function downstreamDepth(db: Db, id: number): number {
  if (!id) return 0;
  const rows = db
    .prepare("SELECT id, via_machine_id as via FROM machines WHERE deleted_at IS NULL AND via_machine_id > 0")
    .all() as Array<{ id: number; via: number }>;
  const children = new Map<number, number[]>();
  for (const r of rows) {
    const list = children.get(r.via);
    if (list) list.push(r.id);
    else children.set(r.via, [r.id]);
  }
  let max = 0;
  const visited = new Set<number>([id]);
  const stack: Array<{ node: number; depth: number }> = [{ node: id, depth: 0 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > max) max = depth;
    for (const child of children.get(node) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      stack.push({ node: child, depth: depth + 1 });
    }
  }
  return max;
}

/**
 * Rejects a relay setting before it is stored: the jump host has to exist with
 * usable SSH credentials, the new link must not close a loop, and the total
 * hop depth including any existing downstream machines must stay within MAX_SSH_HOPS.
 */
export function assertVia(db: Db, id: number, via: number) {
  if (!via) return;
  if (via === id) throw new WorkspaceError(400, "via_self");
  const host = sshMachine(db, via, true);
  if (host.via === id) throw new WorkspaceError(400, "via_loop");
  const seen = new Set<number>([via]);
  let current = host;
  let upstream = 1;
  while (current.via) {
    const next = current.via;
    if (next === id || seen.has(next))
      throw new WorkspaceError(400, "via_loop");
    seen.add(next);
    upstream += 1;
    if (upstream > MAX_SSH_HOPS) throw new WorkspaceError(400, "via_depth");
    current = sshMachine(db, next, true);
  }
  if (id > 0 && upstream + downstreamDepth(db, id) > MAX_SSH_HOPS) {
    throw new WorkspaceError(400, "via_depth");
  }
}

/**
 * Machines that reach the network through `id` fall back to a direct
 * connection when it is deleted: keeping the link would leave them pointing at
 * a relay that no longer exists, so they could never be reached again.
 */
export function detachViaChildren(db: Db, id: number, now = Date.now()) {
  db.prepare(
    "UPDATE machines SET via_machine_id = 0, updated_at = ? WHERE via_machine_id = ?",
  ).run(now, id);
}

/**
 * IPv6 addresses are usually written as `[2001:db8::1]` or `[2001:db8::1]:22`;
 * the socket wants the bare address (the port has its own field), otherwise the
 * brackets are sent to DNS as a hostname and the connection never starts.
 */
export function sshHostname(raw: string): string {
  const text = String(raw ?? "").trim();
  const bracketed = text.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  return bracketed ? bracketed[1].trim() : text;
}

/** `host:port` for people to read, with IPv6 addresses in brackets. */
export function displayAddress(host: string, port: number) {
  return isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

export function address(machine: SshMachine) {
  return `${machine.host.trim().toLowerCase()}:${machine.port}`;
}
export function fingerprint(key: Buffer) {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** True when the stored fingerprint still matches the host/port the machine
 *  points at, i.e. `connectMachine` would get past its trust check. */
export function hostTrusted(machine: SshMachine) {
  return (
    Boolean(machine.fingerprint) &&
    machine.fingerprintAddress === address(machine)
  );
}

// Stored credentials are AES-GCM sealed with AGENT_KEY_SECRET (falling back to
// JWT_SECRET). Changing either secret without AGENT_KEY_SECRET_PREVIOUS makes
// every saved password undecryptable, and because trusting a host fingerprint
// never needs the password this only shows up as a failure to scan or connect.
// Expose the state so the UI can warn before the user tries.
export type CredentialState = "ok" | "missing" | "undecryptable";

export function credentialState(
  machine: Pick<SshMachine, "authType" | "password" | "privateKey">,
  secret: string,
): CredentialState {
  const payload = machine.authType === "key" ? machine.privateKey : machine.password;
  if (!payload) return "missing";
  try {
    return decryptText(payload, secret) ? "ok" : "missing";
  } catch {
    return "undecryptable";
  }
}

function decryptCredential(payload: string, secret: string, code: string) {
  let value: string;
  try {
    value = decryptText(payload, secret);
  } catch {
    throw new WorkspaceError(409, code);
  }
  if (!value) throw new WorkspaceError(409, code);
  return value;
}

export function sshConfig(machine: SshMachine, secret: string): ConnectConfig {
  if (!machine.fingerprint || machine.fingerprintAddress !== address(machine))
    throw new WorkspaceError(409, "ssh_host_untrusted");
  const common: ConnectConfig = {
    host: machine.host.trim(),
    port: machine.port,
    username: machine.username.trim(),
    readyTimeout: 15000,
    keepaliveInterval: 10000,
    keepaliveCountMax: 3,
    hostVerifier: (key: Buffer) => fingerprint(key) === machine.fingerprint,
  };
  if (machine.authType === "key") {
    if (!machine.privateKey) throw new WorkspaceError(409, "ssh_key_missing");
    common.privateKey = decryptCredential(machine.privateKey, secret, "ssh_key_invalid");
  } else {
    if (!machine.password)
      throw new WorkspaceError(409, "ssh_password_missing");
    common.password = decryptCredential(machine.password, secret, "ssh_credentials_invalid");
  }
  return common;
}

/**
 * Reads the host key of `machine`, optionally over a socket that already
 * carries the tunnel to it. Authentication is deliberately skipped: a
 * fingerprint has to be inspectable before it is trusted.
 */
export function inspectHost(
  machine: SshMachine,
  sock?: ClientChannel,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    let observed: string | null = null;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      client.destroy();
      reject(new WorkspaceError(499, "cancelled"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      client.destroy();
      reject(new WorkspaceError(504, "ssh_timeout"));
    }, 16000);
    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      client.destroy();
      if (observed) resolve(observed);
      else
        reject(
          new WorkspaceError(
            502,
            error ? "ssh_connect_failed" : "ssh_host_unavailable",
          ),
        );
    };
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    client.once("error", done);
    client.once("close", () => done());
    try {
      client.connect({
        host: machine.host.trim(),
        port: machine.port,
        username: machine.username.trim(),
        readyTimeout: 15000,
        ...(sock ? { sock } : {}),
        hostVerifier: (key: Buffer) => {
          observed = fingerprint(key);
          return false;
        },
      });
    } catch (error) {
      done(error instanceof Error ? error : new Error("ssh_connect_failed"));
    }
  });
}

/**
 * Maps a failed `forwardOut` onto a code the operator can act on. The jump
 * host's `AllowTcpForwarding no` answers with SSH_OPEN_ADMINISTRATIVELY_
 * PROHIBITED (1), which is a configuration switch on that host; anything else
 * is reported as a plain relay failure.
 */
export function hopErrorCode(
  message: unknown,
  reason: unknown,
): "via_forward_denied" | "via_failed" {
  const text = String(message ?? "");
  if (Number(reason) === 1 || /prohibit|denied|not permitted/i.test(text))
    return "via_forward_denied";
  return "via_failed";
}

/** Opens a tunnel from `client` (a jump host) to `next`. */
function forwardTo(
  client: Client,
  hop: SshMachine,
  next: SshMachine,
  signal?: AbortSignal,
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const meta = { hopId: hop.id, hopName: hop.name };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      client.off("close", onClose);
      client.off("error", onClose);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new WorkspaceError(499, "cancelled", meta));
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new WorkspaceError(502, "via_failed", meta));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new WorkspaceError(504, "ssh_timeout", meta));
    }, 15000);
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    client.once("close", onClose);
    client.once("error", onClose);
    client.forwardOut(
      "127.0.0.1",
      0,
      next.host.trim(),
      next.port,
      (error, stream) => {
        if (settled) {
          stream?.destroy();
          return;
        }
        settled = true;
        cleanup();
        if (!error) return resolve(stream);
        reject(
          new WorkspaceError(
            502,
            hopErrorCode((error as any)?.message, (error as any)?.reason),
            meta,
          ),
        );
      },
    );
  });
}

/** Authenticated connection to one machine, optionally over an existing socket. */
function openClient(
  machine: SshMachine,
  secret: string,
  signal?: AbortSignal,
  sock?: ClientChannel,
  jump = false,
): Promise<Client> {
  const meta = jump ? { hopId: machine.id, hopName: machine.name } : undefined;
  let config: ConnectConfig;
  try {
    config = sshConfig(machine, secret);
  } catch (e) {
    if (e instanceof WorkspaceError) {
      if (jump && e.message === "ssh_host_untrusted")
        throw new WorkspaceError(409, "via_untrusted", meta);
      throw new WorkspaceError(e.status, e.message, meta);
    }
    throw new WorkspaceError(409, "ssh_credentials_invalid", meta);
  }
  if (sock) config.sock = sock;
  return new Promise((resolve, reject) => {
    const client = new Client();
    let settled = false;
    const detach = () => {
      signal?.removeEventListener("abort", abort);
    };
    const fail = (err: WorkspaceError) => {
      if (settled) return;
      settled = true;
      detach();
      client.destroy();
      reject(err);
    };
    const abort = () => fail(new WorkspaceError(499, "cancelled", meta));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    client.once("close", () => fail(new WorkspaceError(502, "ssh_closed", meta)));
    client.on("error", (error: any) => {
      if (settled) return;
      const message = String(error?.message ?? error ?? "ssh error");
      const level = String(error?.level ?? "");
      const code = message.includes("verification")
        ? "ssh_host_key_changed"
        : level === "client-authentication"
          ? "ssh_auth_failed"
          : level === "client-timeout"
            ? "ssh_timeout"
            : "ssh_connect_failed";
      fail(new WorkspaceError(502, code, meta));
    });
    client.once("ready", () => {
      if (settled) return;
      settled = true;
      detach();
      resolve(client);
    });
    try {
      client.connect(config);
    } catch (error) {
      const msg = String(error instanceof Error ? error.message : error);
      const code = /key|pem|passphrase|cipher|parse/i.test(msg)
        ? "ssh_private_key_invalid"
        : "ssh_connect_failed";
      fail(new WorkspaceError(code === "ssh_private_key_invalid" ? 409 : 502, code, meta));
    }
  });
}

/**
 * Opens every relay of `id` (outermost first) and returns the socket that walks
 * the target machine, plus the clients carrying it. The callers own the clients
 * and must destroy them; they are what keeps the tunnel alive.
 */
async function relaySock(
  db: Db,
  id: number,
  secret: string,
  signal?: AbortSignal,
): Promise<{ chain: SshMachine[]; clients: Client[]; sock?: ClientChannel }> {
  const chain = sshChain(db, id).map((hopId) => sshMachine(db, hopId));
  const clients: Client[] = [];
  let sock: ClientChannel | undefined;
  try {
    for (let index = 0; index < chain.length - 1; index += 1) {
      // The hops are trusted as well: a tunnel out of a host whose own identity
      // was never confirmed says nothing about where it leads.
      const client = await openClient(chain[index], secret, signal, sock, true);
      clients.push(client);
      sock = await forwardTo(client, chain[index], chain[index + 1], signal);
    }
  } catch (error) {
    for (const client of clients) client.destroy();
    throw error;
  }
  return { chain, clients, sock };
}

/**
 * Connects to `id`, hopping through every relay the machine is configured with.
 * The returned client is the one talking to the target; intermediate relay
 * sessions tear down the target immediately if any hop drops, and close when
 * the target closes.
 */
export async function connectMachine(
  db: Db,
  id: number,
  secret: string,
  signal?: AbortSignal,
): Promise<Client> {
  const { chain, clients, sock } = await relaySock(db, id, secret, signal);
  let target: Client;
  try {
    target = await openClient(
      chain[chain.length - 1],
      secret,
      signal,
      sock,
      false,
    );
  } catch (error) {
    for (const client of clients) client.destroy();
    throw error;
  }
  const destroyAll = () => {
    for (const client of clients) client.destroy();
    target.destroy();
  };
  target.once("close", () => {
    for (const client of clients) client.destroy();
  });
  for (const relay of clients) {
    relay.once("close", destroyAll);
    relay.on("error", destroyAll);
  }
  return target;
}

/** Host key of `id`, read through its relays so an internal machine can be
 *  trusted before anything else can reach it. */
export async function inspectMachine(
  db: Db,
  id: number,
  secret: string,
  signal?: AbortSignal,
): Promise<string> {
  const { chain, clients, sock } = await relaySock(db, id, secret, signal);
  try {
    return await inspectHost(chain[chain.length - 1], sock, signal);
  } finally {
    for (const client of clients) client.destroy();
  }
}

export type PreflightHop = {
  hopId: number;
  hopName: string;
  host: string;
  port: number;
  isRelay: boolean;
  trusted: boolean;
  status: "ok" | "untrusted" | "error";
  latencyMs: number;
  error?: string;
};

/**
 * Tests the full bastion relay chain hop-by-hop so operators can verify
 * connectivity, jump-host forwarding, and trust status in one click.
 */
export async function preflightMachine(
  db: Db,
  id: number,
  secret: string,
  signal?: AbortSignal,
): Promise<{ ok: boolean; hops: PreflightHop[] }> {
  const ids = sshChain(db, id);
  const chain = ids.map((hopId) => sshMachine(db, hopId));
  const hops: PreflightHop[] = [];
  const clients: Client[] = [];
  let sock: ClientChannel | undefined;
  let allOk = true;
  try {
    for (let index = 0; index < chain.length; index += 1) {
      const m = chain[index];
      const isRelay = index < chain.length - 1;
      const trusted = hostTrusted(m);
      const t0 = Date.now();
      if (!trusted) {
        hops.push({
          hopId: m.id,
          hopName: m.name,
          host: m.host,
          port: m.port,
          isRelay,
          trusted: false,
          status: "untrusted",
          latencyMs: 0,
          error: isRelay ? "via_untrusted" : "ssh_host_untrusted",
        });
        allOk = false;
        break;
      }
      try {
        const client = await openClient(m, secret, signal, sock, isRelay);
        clients.push(client);
        if (isRelay) {
          sock = await forwardTo(client, m, chain[index + 1], signal);
        }
        hops.push({
          hopId: m.id,
          hopName: m.name,
          host: m.host,
          port: m.port,
          isRelay,
          trusted: true,
          status: "ok",
          latencyMs: Date.now() - t0,
        });
      } catch (err) {
        const code = err instanceof WorkspaceError ? err.message : "ssh_connect_failed";
        hops.push({
          hopId: m.id,
          hopName: m.name,
          host: m.host,
          port: m.port,
          isRelay,
          trusted,
          status: code === "via_untrusted" || code === "ssh_host_untrusted" ? "untrusted" : "error",
          latencyMs: Date.now() - t0,
          error: code,
        });
        allOk = false;
        break;
      }
    }
  } finally {
    for (const client of clients) client.destroy();
  }
  return { ok: allOk, hops };
}

export function shellQuote(text: string) {
  return `'${text.replace(/'/g, `'"'"'`)}'`;
}
