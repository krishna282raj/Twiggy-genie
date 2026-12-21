import crypto from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { query } from "../db";

// ---------- passwords (scrypt, no native deps) ----------
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(expected, actual);
}

// ---------- bearer tokens ----------
const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** Creates an opaque token for a user. Only its hash is stored. */
export async function issueToken(userId: string): Promise<string> {
  const token = "tw_" + crypto.randomBytes(32).toString("base64url");
  await query("INSERT INTO tokens (token_hash, user_id) VALUES ($1, $2)", [sha256(token), userId]);
  return token;
}

export interface AuthUser {
  id: string;
  email: string | null;
  name: string;
  city: string;
  address: string;
  lat: number;
  lng: number;
  diet: "veg" | "eggetarian" | "jain" | "nonveg";
  allergens: string[];
  budget: number;
}

export async function userFromToken(token: string): Promise<AuthUser | null> {
  const rows = await query<AuthUser>(
    `SELECT u.id, u.email, u.name, u.city, u.address, u.lat, u.lng, u.diet, u.allergens, u.budget
       FROM tokens t JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = $1`,
    [sha256(token)],
  );
  return rows[0] ?? null;
}

export function bearerFrom(req: Request): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request { user?: AuthUser }
  }
}

/** Express middleware: requires a valid bearer token and attaches req.user. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = bearerFrom(req);
    if (!token) return res.status(401).json({ error: "missing_bearer_token" });
    const user = await userFromToken(token);
    if (!user) return res.status(401).json({ error: "invalid_token" });
    req.user = user;
    next();
  } catch (e) {
    next(e);
  }
}
