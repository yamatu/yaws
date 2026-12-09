/**
 * Installs an MCP server straight from a git repository (a GitHub `.git` URL,
 * `git:github.com/user/repo` or `git@github.com:user/repo.git`): clones it under
 * the data directory, installs and builds it, and works out the stdio launch
 * command so the admin does not have to type `node /long/path/dist/index.js`.
 */
import fs from "node:fs";
import path from "node:path";
import { checkoutGit, parseExtensionSource, runNpm } from "./extensions.js";
import { newMcpId, type MCPServer } from "./mcp.js";
import { WorkspaceError } from "./ssh.js";

type Launch = { name: string; command: string; args: string[] };

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function nodeEntry(dir: string, pkg: Record<string, unknown>): string | null {
  const candidates: string[] = [];
  const name = typeof pkg.name === "string" ? pkg.name : "";
  if (typeof pkg.bin === "string") candidates.push(pkg.bin);
  else if (pkg.bin && typeof pkg.bin === "object") {
    const bins = pkg.bin as Record<string, unknown>;
    const own = bins[name.replace(/^@[^/]+\//, "")] ?? bins[name];
    if (typeof own === "string") candidates.push(own);
    for (const value of Object.values(bins)) if (typeof value === "string") candidates.push(value);
  }
  if (typeof pkg.main === "string") candidates.push(pkg.main);
  candidates.push("dist/index.js", "build/index.js", "index.js", "dist/index.mjs", "index.mjs");
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return null;
  }
  for (const candidate of candidates) {
    const file = path.resolve(dir, candidate);
    if (!fs.existsSync(file)) continue;
    try {
      const realFile = fs.realpathSync(file);
      if (realFile.startsWith(realDir + path.sep) && fs.statSync(realFile).isFile()) return realFile;
    } catch {
      continue;
    }
  }
  return null;
}

async function nodeLaunch(dir: string, pkg: Record<string, unknown>): Promise<Launch | null> {
  let entry = nodeEntry(dir, pkg);
  const scripts = (pkg.scripts ?? {}) as Record<string, unknown>;
  // TypeScript servers ship without their compiled output; `prepare` usually
  // builds during install, but not every repo wires that up.
  if (!entry && typeof scripts.build === "string") {
    await runNpm(["run", "build"], dir);
    entry = nodeEntry(dir, pkg);
  }
  if (!entry) return null;
  return {
    name: typeof pkg.name === "string" ? pkg.name : path.basename(dir),
    // The server's own node binary: no PATH lookup and no Windows shell, so a
    // checkout path with spaces survives.
    command: process.execPath,
    args: [entry],
  };
}

function pythonLaunch(dir: string): Launch | null {
  let text = "";
  try {
    text = fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8");
  } catch {
    return null;
  }
  const section = /^\[project\.scripts\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text);
  const script = section && /^\s*["']?([A-Za-z0-9._-]+)["']?\s*=/m.exec(section[1]);
  if (!script) return null;
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(text)?.[1] ?? script[1];
  return { name, command: "uv", args: ["--directory", dir, "run", script[1]] };
}

/** Finds how to start the MCP server that lives in `dir`. */
export async function detectMcpLaunch(dir: string): Promise<Launch> {
  const pkg = readJson(path.join(dir, "package.json"));
  const launch = (pkg && (await nodeLaunch(dir, pkg))) || pythonLaunch(dir);
  if (!launch) throw new WorkspaceError(400, "mcp_entry_not_found");
  return launch;
}

/** Clones the repository and returns a ready-to-save stdio server entry. */
export async function installMcpFromGit(root: string, raw: string): Promise<MCPServer> {
  const source = parseExtensionSource(raw.trim().replace(/^git\+/, ""));
  if (source.kind !== "git") throw new WorkspaceError(400, "mcp_source_invalid");
  const dir = await checkoutGit(root, source);
  const launch = await detectMcpLaunch(dir);
  return {
    id: newMcpId(),
    name: launch.name.slice(0, 60) || "MCP",
    enabled: true,
    transport: "stdio",
    command: launch.command,
    args: launch.args,
    env: {},
    url: "",
    headers: {},
  };
}
