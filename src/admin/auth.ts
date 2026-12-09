import type { Context, Next } from "hono";
import { SignJWT, jwtVerify } from "jose";
import { env } from "../env";
import { adminSql } from "../dbAdmin";

// Admin tokens are signed with ADMIN_JWT_SECRET, never JWT_SECRET: tenant tokens are verified
// with JWT_SECRET and no audience check, so a shared secret would let one pass as the other.
const ADMIN_AUDIENCE = "kasirgo-admin";
const ADMIN_ISSUER = "kasirgo-admin";
export const ADMIN_TOKEN_TTL_SECONDS = 8 * 60 * 60;

export type AdminUser = { id: string; email: string; name: string };
export type AdminVariables = { admin: AdminUser };

const secretKey = () => new TextEncoder().encode(env.ADMIN_JWT_SECRET!);

export const isAdminEnabled = () => Boolean(env.ADMIN_JWT_SECRET);

export const signAdminToken = async (adminId: string, tokenVersion: number) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ ver: tokenVersion })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setSubject(adminId)
    .setAudience(ADMIN_AUDIENCE)
    .setIssuer(ADMIN_ISSUER)
    .setIssuedAt(now)
    .setExpirationTime(now + ADMIN_TOKEN_TTL_SECONDS)
    .sign(secretKey());
};

const getBearer = (c: Context) => {
  const header = c.req.header("Authorization") || "";
  const [type, token] = header.split(" ");
  if (type?.toLowerCase() !== "bearer" || !token) return null;
  return token.trim();
};

/** 503 while ADMIN_JWT_SECRET is unset, so the admin API is off by default. */
export const requireAdminEnabled = async (c: Context, next: Next) => {
  if (!isAdminEnabled()) return c.json({ error: "ADMIN_DISABLED" }, 503);
  await next();
};

export const requireAdmin = async (c: Context<{ Variables: AdminVariables }>, next: Next) => {
  const token = getBearer(c);
  if (!token) return c.json({ error: "UNAUTHORIZED" }, 401);
  let sub: string;
  let ver: number;
  try {
    const { payload } = await jwtVerify(token, secretKey(), {
      audience: ADMIN_AUDIENCE,
      issuer: ADMIN_ISSUER,
      algorithms: ["HS256"],
    });
    sub = String(payload.sub);
    ver = Number((payload as any).ver);
  } catch {
    return c.json({ error: "UNAUTHORIZED" }, 401);
  }
  // Primary-key lookup: "log out everywhere" bumps token_version and kills every older token.
  const rows = (await adminSql`
    SELECT id, email, name, token_version FROM platform_admins WHERE id = ${sub} LIMIT 1
  `) as unknown as { id: string; email: string; name: string; token_version: number }[];
  const admin = rows[0];
  if (!admin || admin.token_version !== ver) return c.json({ error: "UNAUTHORIZED" }, 401);
  c.set("admin", { id: admin.id, email: admin.email, name: admin.name });
  await next();
};

export const clientIp = (c: Context) => {
  const cf = c.req.header("cf-connecting-ip");
  if (cf) return cf.trim();
  const xff = c.req.header("x-forwarded-for");
  if (xff) return xff.split(",")[0]!.trim();
  return c.req.header("x-real-ip")?.trim() || null;
};
