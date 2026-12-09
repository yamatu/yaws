import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Client, SFTPWrapper, Stats, FileEntryWithStats } from "ssh2";
import type { Db } from "./db.js";
import { connectMachine, WorkspaceError, shellQuote } from "./ssh.js";

export const TEXT_LIMIT = 512 * 1024;
export const FILE_LIMIT = 200 * 1024 * 1024;
/** Uploads and downloads of large files need far longer than browsing does. */
export const TRANSFER_TIMEOUT = 15 * 60_000;
export const BACKUP_KEEP = 3;
export const revision = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
export function remotePath(value: string) {
  if (
    !value.startsWith("/") ||
    value.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(value)
  )
    throw new WorkspaceError(400, "bad_path");
  return path.posix.normalize(value);
}
export function insideRoot(root: string, file: string) {
  return root === "/" || file === root || file.startsWith(`${root}/`);
}
/**
 * Remote edits leave `<file>.yaws-backup-<epoch>-<random>` copies behind so an operator can roll
 * back by hand. Without pruning they accumulate forever (one per applied AI proposal), so keep
 * only the newest `keep` copies of the same file. Inputs are directory entry names.
 */
export function backupsToPrune(
  names: string[],
  target: string,
  keep = BACKUP_KEEP,
): string[] {
  const dir = path.posix.dirname(target);
  const prefix = `${path.posix.basename(target)}.yaws-backup-`;
  return names
    .filter((name) => name.startsWith(prefix) && !name.includes("/"))
    .sort()
    .reverse()
    .slice(Math.max(0, keep))
    .map((name) => path.posix.join(dir, name));
}
export function callback<T>(
  run: (done: (error: Error | undefined | null, value: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) =>
    run((error, value) => (error ? reject(error) : resolve(value))),
  );
}
function action(
  run: (done: (error?: Error | null) => void) => void,
): Promise<void> {
  return new Promise((resolve, reject) =>
    run((error) => (error ? reject(error) : resolve())),
  );
}
export class RemoteFiles {
  constructor(readonly sftp: SFTPWrapper) {}
  async canonical(value: string) {
    return remotePath(
      await callback<string>((cb) => this.sftp.realpath(remotePath(value), cb)),
    );
  }
  async confined(root: string, value: string, create = false) {
    const base = await this.canonical(root);
    let actual: string;
    try {
      actual = await this.canonical(value);
    } catch (e) {
      if (!create || (e as { code?: number }).code !== 2) throw e;
      const parent = await this.canonical(
        path.posix.dirname(remotePath(value)),
      );
      actual = path.posix.join(parent, path.posix.basename(value));
    }
    if (!insideRoot(base, actual))
      throw new WorkspaceError(403, "outside_workspace");
    return actual;
  }
  async list(value: string) {
    const actual = await this.canonical(value);
    const entries = await callback<FileEntryWithStats[]>((cb) =>
      this.sftp.readdir(actual, cb),
    );
    if (entries.length > 5000)
      throw new WorkspaceError(413, "directory_too_large");
    return {
      path: actual,
      entries: entries
        .filter((e) => e.filename !== "." && e.filename !== "..")
        .map((e) => ({
          name: e.filename,
          path: path.posix.join(actual, e.filename),
          directory: e.attrs.isDirectory(),
          symlink: e.attrs.isSymbolicLink(),
          size: e.attrs.size,
          modifiedAt: e.attrs.mtime * 1000,
          mode: e.attrs.mode & 0o777,
        }))
        .sort(
          (a, b) =>
            Number(b.directory) - Number(a.directory) ||
            a.name.localeCompare(b.name),
        ),
    };
  }
  async resolve(value: string) {
    const actual = await this.canonical(value);
    const stat = await callback<Stats>((cb) => this.sftp.stat(actual, cb));
    return { path: actual, directory: stat.isDirectory() };
  }
  async read(value: string, limit = TEXT_LIMIT) {
    const actual = await this.canonical(value);
    const handle = await callback<Buffer>((cb) =>
      this.sftp.open(actual, "r", cb),
    );
    try {
      const stat = await callback<Stats>((cb) => this.sftp.fstat(handle, cb));
      if (!stat.isFile()) throw new WorkspaceError(400, "not_regular_file");
      if (stat.size > limit) throw new WorkspaceError(413, "file_too_large");
      const chunks: Buffer[] = [];
      let offset = 0;
      while (offset <= limit) {
        // ssh2 splits a long read into protocol-sized requests itself; asking
        // for more per call keeps a large download from taking thousands of round trips.
        const buffer = Buffer.alloc(Math.min(256 * 1024, limit + 1 - offset));
        const n = await new Promise<number>((resolve, reject) =>
          this.sftp.read(
            handle,
            buffer,
            0,
            buffer.length,
            offset,
            (err, count) => (err ? reject(err) : resolve(count)),
          ),
        );
        if (!n) break;
        chunks.push(buffer.subarray(0, n));
        offset += n;
      }
      if (offset > limit) throw new WorkspaceError(413, "file_too_large");
      return { path: actual, data: Buffer.concat(chunks), stat };
    } finally {
      await action((cb) => this.sftp.close(handle, cb));
    }
  }
  async text(value: string) {
    const file = await this.read(value);
    let content: string;
    try {
      content = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(file.data);
    } catch {
      throw new WorkspaceError(415, "not_utf8_text");
    }
    if (content.includes("\0")) throw new WorkspaceError(415, "binary_file");
    return {
      path: file.path,
      content,
      revision: revision(file.data),
      size: file.data.length,
      mode: file.stat.mode & 0o777,
    };
  }
  async write(value: string, data: Buffer, expected: string | null) {
    if (data.length > FILE_LIMIT)
      throw new WorkspaceError(413, "file_too_large");
    const target = await this.confined("/", value, true);
    let before: Awaited<ReturnType<RemoteFiles["read"]>> | null = null;
    try {
      before = await this.read(target, FILE_LIMIT);
    } catch (e) {
      if ((e as { code?: number }).code !== 2) throw e;
    }
    if ((before ? revision(before.data) : null) !== expected)
      throw new WorkspaceError(409, "file_changed");
    const temp = path.posix.join(
      path.posix.dirname(target),
      `.yaws-${randomUUID()}.tmp`,
    );
    const backup = before
      ? `${target}.yaws-backup-${Date.now()}-${randomUUID().slice(0, 8)}`
      : null;
    try {
      await action((cb) =>
        this.sftp.writeFile(
          temp,
          data,
          { flag: "wx", mode: before ? before.stat.mode & 0o777 : 0o600 },
          cb,
        ),
      );
      if (before) {
        // Non-root SSH users editing group-writable files owned by another user
        // receive EPERM on chown; ignore best-effort ownership preservation.
        await action((cb) =>
          this.sftp.chown(temp, before!.stat.uid, before!.stat.gid, cb),
        ).catch(() => {});
        await action((cb) =>
          this.sftp.chmod(temp, before!.stat.mode & 0o777, cb),
        ).catch(() => {});
        await action((cb) =>
          this.sftp.writeFile(
            backup!,
            before!.data,
            { flag: "wx", mode: 0o600 },
            cb,
          ),
        );
        const current = await this.read(target, FILE_LIMIT);
        if (revision(current.data) !== expected)
          throw new WorkspaceError(409, "file_changed");
        try {
          await action((cb) => this.sftp.ext_openssh_rename(temp, target, cb));
        } catch (e) {
          if (
            !(e instanceof Error) ||
            (!e.message.includes("does not support") &&
              (e as { code?: number }).code !== 8)
          )
            throw e;
          // SFTP v3 has no atomic overwrite. Keep the original at a rollback path during replacement.
          const rollback = `${temp}.original`;
          await action((cb) => this.sftp.rename(target, rollback, cb));
          try {
            await action((cb) => this.sftp.rename(temp, target, cb));
          } catch (writeError) {
            try {
              await action((cb) => this.sftp.rename(rollback, target, cb));
            } catch {
              throw new WorkspaceError(500, `restore_required:${rollback}`);
            }
            throw writeError;
          }
          await action((cb) => this.sftp.unlink(rollback, cb));
        }
      } else {
        // Standard SFTP rename fails if a destination was created concurrently.
        await action((cb) => this.sftp.rename(temp, target, cb));
      }
      return { path: target, revision: revision(data), backup };
    } finally {
      await action((cb) => this.sftp.unlink(temp, cb)).catch((e: unknown) => {
        if ((e as { code?: number }).code !== 2)
          console.warn("[sftp] temporary file cleanup failed");
      });
      if (backup) await this.pruneBackups(target);
    }
  }
  /**
   * Streams an upload directly from an HTTP Readable stream to SFTP without
   * buffering 200 MiB in Node.js heap RAM.
   */
  async writeStream(
    value: string,
    source: NodeJS.ReadableStream,
    opts: { overwrite?: boolean; limit?: number } = {},
  ) {
    const limit = opts.limit ?? FILE_LIMIT;
    const target = await this.confined("/", value, true);
    let existingStat: Stats | null = null;
    try {
      existingStat = await callback<Stats>((cb) => this.sftp.stat(target, cb));
    } catch (e) {
      if ((e as { code?: number }).code !== 2) throw e;
    }
    if (existingStat) {
      if (!existingStat.isFile()) throw new WorkspaceError(400, "not_regular_file");
      if (!opts.overwrite) throw new WorkspaceError(409, "file_changed");
    }
    const temp = path.posix.join(
      path.posix.dirname(target),
      `.yaws-${randomUUID()}.tmp`,
    );
    const hash = createHash("sha256");
    let written = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const ws = this.sftp.createWriteStream(temp, {
          flags: "wx",
          mode: existingStat ? existingStat.mode & 0o777 : 0o600,
        });
        let settled = false;
        const done = (err?: unknown) => {
          if (settled) return;
          settled = true;
          source.off("data", onData);
          source.off("end", onEnd);
          source.off("error", onError);
          ws.off("error", onError);
          ws.off("close", onClose);
          if (err) {
            ws.destroy();
            reject(err);
          } else {
            resolve();
          }
        };
        const onData = (chunk: Buffer) => {
          written += chunk.length;
          if (written > limit) {
            done(new WorkspaceError(413, "file_too_large"));
            return;
          }
          hash.update(chunk);
          if (!ws.write(chunk)) {
            source.pause();
            ws.once("drain", () => {
              if (!settled) source.resume();
            });
          }
        };
        const onEnd = () => ws.end();
        const onClose = () => done();
        const onError = (err: unknown) => done(err);
        source.on("data", onData);
        source.once("end", onEnd);
        source.once("error", onError);
        ws.once("error", onError);
        ws.once("close", onClose);
      });
      if (existingStat) {
        await action((cb) =>
          this.sftp.chown(temp, existingStat!.uid, existingStat!.gid, cb),
        ).catch(() => {});
        await action((cb) =>
          this.sftp.chmod(temp, existingStat!.mode & 0o777, cb),
        ).catch(() => {});
        try {
          await action((cb) => this.sftp.ext_openssh_rename(temp, target, cb));
        } catch (e) {
          if (
            !(e instanceof Error) ||
            (!e.message.includes("does not support") &&
              (e as { code?: number }).code !== 8)
          )
            throw e;
          const rollback = `${temp}.original`;
          await action((cb) => this.sftp.rename(target, rollback, cb));
          try {
            await action((cb) => this.sftp.rename(temp, target, cb));
          } catch (writeError) {
            try {
              await action((cb) => this.sftp.rename(rollback, target, cb));
            } catch {
              throw new WorkspaceError(500, `restore_required:${rollback}`);
            }
            throw writeError;
          }
          await action((cb) => this.sftp.unlink(rollback, cb));
        }
      } else {
        await action((cb) => this.sftp.rename(temp, target, cb));
      }
      return { path: target, revision: hash.digest("hex"), bytes: written, backup: null };
    } finally {
      await action((cb) => this.sftp.unlink(temp, cb)).catch((e: unknown) => {
        if ((e as { code?: number }).code !== 2)
          console.warn("[sftp] temporary file cleanup failed");
      });
    }
  }
  /**
   * Streams a file directly from SFTP to an HTTP Writable stream without
   * buffering 200 MiB in Node.js heap RAM.
   */
  async readToStream(
    value: string,
    onReady: (info: { path: string; size: number }) => NodeJS.WritableStream,
    limit = FILE_LIMIT,
  ) {
    const actual = await this.canonical(value);
    const stat = await callback<Stats>((cb) => this.sftp.stat(actual, cb));
    if (!stat.isFile()) throw new WorkspaceError(400, "not_regular_file");
    if (stat.size > limit) throw new WorkspaceError(413, "file_too_large");
    const dest = onReady({ path: actual, size: stat.size });
    await new Promise<void>((resolve, reject) => {
      const rs = this.sftp.createReadStream(actual, { highWaterMark: 128 * 1024 });
      let sent = 0;
      let settled = false;
      const done = (err?: unknown) => {
        if (settled) return;
        settled = true;
        rs.off("data", onData);
        rs.off("error", onError);
        rs.off("end", onEnd);
        dest.off("error", onError);
        dest.off("close", onDestClose);
        if (err) {
          rs.destroy();
          reject(err);
        } else {
          resolve();
        }
      };
      const onData = (chunk: Buffer) => {
        sent += chunk.length;
        if (sent > limit) {
          done(new WorkspaceError(413, "file_too_large"));
          return;
        }
        if (!dest.write(chunk)) {
          rs.pause();
          dest.once("drain", () => {
            if (!settled) rs.resume();
          });
        }
      };
      const onEnd = () => {
        dest.end();
        done();
      };
      const onDestClose = () => done();
      const onError = (err: unknown) => done(err);
      rs.on("data", onData);
      rs.once("end", onEnd);
      rs.once("error", onError);
      dest.once("error", onError);
      dest.once("close", onDestClose);
    });
  }
  /**
   * Best effort: drop all but the newest `BACKUP_KEEP` rollback copies of `target`.
   * A readdir/unlink failure never fails the write that already succeeded.
   */
  async pruneBackups(target: string) {
    try {
      const entries = await callback<FileEntryWithStats[]>((cb) =>
        this.sftp.readdir(path.posix.dirname(target), cb),
      );
      const stale = backupsToPrune(
        entries.map((entry) => String(entry.filename)),
        target,
      );
      for (const name of stale)
        await action((cb) => this.sftp.unlink(name, cb)).catch(() => {});
    } catch {
      // ignore: pruning is housekeeping only
    }
  }
  async discover() {
    const candidates = [
      ["Nginx", "/etc/nginx"],
      ["Apache", "/etc/apache2"],
      ["Apache", "/etc/httpd"],
      ["Caddy", "/etc/caddy"],
      ["Docker", "/etc/docker"],
      ["宝塔网站", "/www/wwwroot"],
      ["宝塔配置", "/www/server/panel"],
      ["1Panel", "/opt/1panel"],
      ["网站", "/var/www"],
      ["应用", "/opt"],
      ["服务", "/srv"],
      ["systemd", "/etc/systemd/system"],
    ];
    const found: Array<{ name: string; path: string }> = [];
    for (const [name, dir] of candidates) {
      try {
        const stat = await callback<Stats>((cb) => this.sftp.stat(dir, cb));
        if (stat.isDirectory()) found.push({ name, path: dir });
      } catch (e) {
        if (![2, 3].includes((e as { code?: number }).code ?? 0)) throw e;
      }
    }
    return {
      home: await callback<string>((cb) => this.sftp.realpath(".", cb)),
      products: found,
    };
  }
}

const activeByMachine = new Map<number, number>();
const writeLocks = new Set<string>();
export async function withFiles<T>(
  db: Db,
  machineId: number,
  secret: string,
  fn: (files: RemoteFiles) => Promise<T>,
  signal?: AbortSignal,
  timeout = 45000,
): Promise<T> {
  if (
    (activeByMachine.get(machineId) ?? 0) >= 4 ||
    [...activeByMachine.values()].reduce((a, b) => a + b, 0) >= 16
  )
    throw new WorkspaceError(429, "workspace_busy");
  activeByMachine.set(machineId, (activeByMachine.get(machineId) ?? 0) + 1);
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) ctrl.abort();
  let client: Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let done = false;
  try {
    return await Promise.race([
      (async () => {
        const connected = await connectMachine(db, machineId, secret, ctrl.signal);
        if (done || ctrl.signal.aborted) {
          connected.destroy();
          throw new WorkspaceError(499, "cancelled");
        }
        client = connected;
        const sftp = await callback<SFTPWrapper>((cb) => connected.sftp(cb));
        return fn(new RemoteFiles(sftp));
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          ctrl.abort();
          reject(new WorkspaceError(504, "workspace_timeout"));
        }, timeout);
      }),
    ]);
  } finally {
    done = true;
    clearTimeout(timer);
    ctrl.abort();
    client?.destroy();
    signal?.removeEventListener("abort", abort);
    const count = (activeByMachine.get(machineId) ?? 1) - 1;
    if (count) activeByMachine.set(machineId, count);
    else activeByMachine.delete(machineId);
  }
}
export async function lockedWrite<T>(
  machineId: number,
  file: string,
  fn: () => Promise<T>,
) {
  const key = `${machineId}:${remotePath(file)}`;
  if (writeLocks.has(key)) throw new WorkspaceError(409, "file_busy");
  writeLocks.add(key);
  try {
    return await fn();
  } finally {
    writeLocks.delete(key);
  }
}

export async function runCommand(
  db: Db,
  id: number,
  secret: string,
  root: string,
  command: string,
  signal?: AbortSignal,
) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) ctrl.abort();
  // Package managers and restarts can take a while; the command is still
  // bounded, but generously enough not to cut a slow but healthy run short.
  const timer = setTimeout(abort, 120_000);
  const client = await connectMachine(db, id, secret, ctrl.signal).catch(
    (e: unknown) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      throw e;
    },
  );
  const onCtrlAbort = () => client.destroy();
  ctrl.signal.addEventListener("abort", onCtrlAbort, { once: true });
  if (ctrl.signal.aborted) client.destroy();
  try {
    return await new Promise<{ output: string; code: number | null }>(
      (resolve, reject) => {
        client.once("close", () =>
          reject(
            new WorkspaceError(
              502,
              ctrl.signal.aborted
                ? "command_timeout_or_cancelled"
                : "ssh_closed",
            ),
          ),
        );
        client.exec(
          `cd -- ${shellQuote(remotePath(root))} && (\n${command}\n)`,
          (err, stream) => {
            if (err) return reject(new WorkspaceError(502, "exec_failed"));
            // Keep head (32 KiB) + tail (96 KiB) ring buffer so verbose commands
            // (logs, builds, apt) preserve diagnostics instead of crashing with 413.
            const HEAD_LIMIT = 32 * 1024;
            const TAIL_LIMIT = 96 * 1024;
            const MAX_READ = 2 * 1024 * 1024;
            let totalBytes = 0;
            let headBytes = 0;
            const headChunks: Buffer[] = [];
            let tailBytes = 0;
            const tailChunks: Buffer[] = [];
            let truncated = false;
            const onData = (data: Buffer) => {
              totalBytes += data.length;
              if (!truncated && headBytes + data.length <= HEAD_LIMIT) {
                headChunks.push(data);
                headBytes += data.length;
                return;
              }
              if (!truncated && headBytes < HEAD_LIMIT) {
                const take = HEAD_LIMIT - headBytes;
                headChunks.push(data.subarray(0, take));
                headBytes += take;
                const rest = data.subarray(take);
                if (rest.length) {
                  tailChunks.push(rest);
                  tailBytes += rest.length;
                }
              } else {
                tailChunks.push(data);
                tailBytes += data.length;
              }
              while (tailBytes > TAIL_LIMIT && tailChunks.length > 1) {
                const dropped = tailChunks.shift()!;
                tailBytes -= dropped.length;
                truncated = true;
              }
              if (tailBytes > TAIL_LIMIT && tailChunks.length === 1) {
                tailChunks[0] = tailChunks[0].subarray(tailBytes - TAIL_LIMIT);
                tailBytes = tailChunks[0].length;
                truncated = true;
              }
              if (totalBytes > MAX_READ) {
                truncated = true;
                stream.close();
              }
            };
            stream.on("data", onData);
            stream.stderr.on("data", onData);
            stream.once("close", (code: number | null) => {
              if (!truncated) {
                resolve({
                  output: Buffer.concat([...headChunks, ...tailChunks]).toString("utf8"),
                  code,
                });
                return;
              }
              const headText = Buffer.concat(headChunks).toString("utf8");
              const tailText = Buffer.concat(tailChunks).toString("utf8");
              const omitted = Math.max(0, totalBytes - headBytes - tailBytes);
              resolve({
                output: `${headText}\n\n... [输出过大，已省略中间 ${Math.round(omitted / 1024)} KiB，保留开头与末尾诊断内容] ...\n\n${tailText}`,
                code,
              });
            });
            stream.once("error", () =>
              reject(new WorkspaceError(502, "exec_failed")),
            );
          },
        );
      },
    );
  } finally {
    clearTimeout(timer);
    ctrl.signal.removeEventListener("abort", onCtrlAbort);
    client.destroy();
    signal?.removeEventListener("abort", abort);
  }
}
