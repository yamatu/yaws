import type { NextFunction, Request, Response } from "express";
import { TOKEN_TTL_SEC, verifyToken, type JwtUser } from "./auth.js";
import { memo, type Db } from "./db.js";

declare module "express-serve-static-core" {
  interface Request { user?: JwtUser; }
}

export type AuthedRequest = Request & { user: JwtUser };

export const SESSION_COOKIE = "yaws_session";

export function readCookie(req: Request, name: string): string | null {
  const header = req.header("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    if (!raw) return null;
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

export function setSessionCookie(
  res: Response,
  req: Request,
  token: string,
  persist: boolean,
  maxAgeSec: number = TOKEN_TTL_SEC,
) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (req.secure) parts.push("Secure");
  if (persist && maxAgeSec > 0) parts.push(`Max-Age=${Math.floor(maxAgeSec)}`);
  res.append("Set-Cookie", parts.join("; "));
}

export function clearSessionCookie(res: Response, req: Request) {
  const parts = [
    `${SESSION_COOKIE}=`,
    "Path=/api",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (req.secure) parts.push("Secure");
  res.append("Set-Cookie", parts.join("; "));
}

export function currentUser(db: Db, token: string, secret: string): JwtUser {
  const user = verifyToken(token, secret);
  const row = memo(
    db,
    "SELECT id, username, role, auth_version as version FROM users WHERE id = ?",
  ).get(user.id) as JwtUser | undefined;
  if (!row || row.version !== (user.version ?? 0)) throw new Error("invalid_token");
  return {
    ...row,
    persist: user.persist,
    iat: user.iat,
    exp: user.exp,
  };
}

export function authMiddleware(jwtSecret: string, db: Db) {
  return (req: Request, res: Response, next: NextFunction) => {
    const auth = req.header("authorization") ?? "";
    const m = auth.match(/^Bearer (.+)$/);
    if (!m) return res.status(401).json({ error: "missing_token" });
    try {
      const user = currentUser(db, m[1], jwtSecret);
      (req as AuthedRequest).user = user;
      next();
    } catch {
      return res.status(401).json({ error: "invalid_token" });
    }
  };
}

