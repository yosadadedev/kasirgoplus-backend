import { Hono } from "hono";
import { z } from "zod";
import { adminSql } from "../dbAdmin";
import { env } from "../env";
import { sha256Hex } from "../auth/crypto";
import { hashSecret, verifySecret } from "../auth/password";
import {
  ADMIN_TOKEN_TTL_SECONDS,
  requireAdmin,
  requireAdminEnabled,
  signAdminToken,
  type AdminVariables,
} from "../admin/auth";
import { writeAudit } from "../admin/audit";
import { verifyTotp } from "../admin/totp";
import { GMV_TIMEZONE, queueTenantRecalc, syncGmv } from "../services/adminGmv";
import { getMailer, getMailFrom } from "../services/mailer";
import { getRevenueCatOverview } from "../services/revenuecat";

// Platform admin API. Every query here runs on adminSql (2 connections, 5 s timeout), reads GMV
// from the admin_daily_gmv rollup, and never scans transactions across stores.

type AppEnv = { Variables: AdminVariables };

const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCK_MINUTES = 15;
const PAGE_SIZE_MAX = 100;
const CACHE_TTL_MS = 60 * 1000;

// ---------- helpers ----------

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));

const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format tanggal YYYY-MM-DD");
const UuidSchema = z.string().uuid();
const ReasonSchema = z.string().trim().min(3, "Alasan minimal 3 karakter").max(300);

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;

const encodeCursor = (createdAt: Date | string, id: string) =>
  Buffer.from(`${new Date(createdAt).toISOString()}|${id}`).toString("base64url");

const decodeCursor = (cursor?: string) => {
  if (!cursor) return null;
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    if (!ts || !id || Number.isNaN(Date.parse(ts)) || !UuidSchema.safeParse(id).success) return null;
    return { ts, id };
  } catch {
    return null;
  }
};

const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

// Small in-memory cache for the dashboard aggregates. One admin, one process: no Redis needed.
const cache = new Map<string, { expires: number; value: unknown }>();
const cached = async <T>(key: string, fresh: boolean, load: () => Promise<T>) => {
  const hit = cache.get(key);
  if (!fresh && hit && hit.expires > Date.now()) return { value: hit.value as T, cachedAt: hit.expires - CACHE_TTL_MS };
  const value = await load();
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, value });
  if (cache.size > 200) {
    for (const [k, v] of cache) if (v.expires <= Date.now()) cache.delete(k);
  }
  return { value, cachedAt: Date.now() };
};
const clearCache = () => cache.clear();

const toAudit = (r: any) => ({
  id: String(r.id),
  adminEmail: r.admin_email ?? null,
  action: r.action as string,
  userId: r.target_user_id ?? null,
  reason: r.reason ?? null,
  metadata: r.metadata ?? null,
  createdAt: r.created_at,
});

const generateOtp6 = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return String(new DataView(bytes.buffer).getUint32(0, true) % 1_000_000).padStart(6, "0");
};

// A bcrypt hash of a random string: compared against when the email is unknown, so a wrong
// email takes as long as a wrong password.
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashSecret(crypto.randomUUID()));

type UserRow = {
  id: string;
  tenant_id: string;
  email: string;
  name: string;
  phone: string | null;
  role: string;
  status: string;
};

const loadUser = async (id: string) => {
  const rows = (await adminSql`
    SELECT id, tenant_id, email, name, phone, role, status FROM users WHERE id = ${id} LIMIT 1
  `) as unknown as UserRow[];
  return rows[0] ?? null;
};

// ---------- schemas ----------

const LoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(200),
  otp: z.string().trim().min(6).max(8),
});

const ListQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).optional().default(50),
});

const TenantListQuerySchema = ListQuerySchema.extend({
  activity: z.enum(["all", "active30", "inactive30"]).optional().default("all"),
});

const UserListQuerySchema = ListQuerySchema.extend({
  role: z.enum(["owner", "admin", "cashier"]).optional(),
  status: z.enum(["active", "disabled"]).optional(),
});

const RangeQuerySchema = z
  .object({
    from: DateSchema,
    to: DateSchema,
    tenantId: UuidSchema.optional(),
    fresh: z.string().optional(),
  })
  .refine((v) => v.from <= v.to, { message: "from harus <= to", path: ["from"] })
  .refine((v) => daysBetween(v.from, v.to) <= 400, { message: "Rentang maksimal 400 hari", path: ["to"] });

const TopTenantsQuerySchema = z
  .object({
    from: DateSchema,
    to: DateSchema,
    limit: z.coerce.number().int().min(1).max(50).optional().default(10),
    fresh: z.string().optional(),
  })
  .refine((v) => v.from <= v.to, { message: "from harus <= to", path: ["from"] })
  .refine((v) => daysBetween(v.from, v.to) <= 400, { message: "Rentang maksimal 400 hari", path: ["to"] });

const MonthlyQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(36).optional().default(12),
  fresh: z.string().optional(),
});

const AuditQuerySchema = z.object({
  cursor: z.string().max(50).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).optional().default(50),
  action: z.string().trim().max(60).optional(),
  tenantId: UuidSchema.optional(),
  userId: UuidSchema.optional(),
});

const SetPasswordSchema = z.object({
  newPassword: z.string().min(8, "Password minimal 8 karakter").max(200),
  revokeSessions: z.boolean().optional().default(true),
  reason: ReasonSchema,
});

const OptionalReasonSchema = z.object({ reason: ReasonSchema.optional() });

const RevokeSessionsSchema = z.object({
  sessionId: UuidSchema.optional(),
  reason: ReasonSchema.optional(),
});

const SetStatusSchema = z.object({
  status: z.enum(["active", "disabled"]),
  reason: ReasonSchema,
});

// ---------- routes ----------

export const adminRoutes = new Hono<AppEnv>();

adminRoutes.use("*", requireAdminEnabled);

// --- auth (public) ---

adminRoutes.post("/auth/login", async (c) => {
  const input = LoginSchema.parse(await c.req.json().catch(() => ({})));
  const email = input.email.toLowerCase();

  const rows = (await adminSql`
    SELECT id, email, name, password_hash, totp_secret, token_version, failed_attempts, locked_until
    FROM platform_admins
    WHERE lower(email) = ${email}
    LIMIT 1
  `) as unknown as {
    id: string;
    email: string;
    name: string;
    password_hash: string;
    totp_secret: string | null;
    token_version: number;
    failed_attempts: number;
    locked_until: string | null;
  }[];
  const admin = rows[0];

  if (!admin) {
    await verifySecret(input.password, await getDummyHash());
    return c.json({ error: "INVALID_CREDENTIALS" }, 401);
  }

  const lockedUntil = admin.locked_until ? new Date(admin.locked_until).getTime() : 0;
  if (lockedUntil > Date.now()) {
    return c.json({ error: "TOO_MANY_ATTEMPTS", retryAfterSeconds: Math.ceil((lockedUntil - Date.now()) / 1000) }, 429);
  }

  const passwordOk = await verifySecret(input.password, admin.password_hash);
  const otpOk = Boolean(admin.totp_secret) && verifyTotp(admin.totp_secret!, input.otp);

  if (!passwordOk || !otpOk) {
    await adminSql.begin(async (tx: any) => {
      await tx`
        UPDATE platform_admins
        SET
          failed_attempts = CASE WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1 ELSE failed_attempts + 1 END,
          locked_until = CASE
            WHEN (CASE WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1 ELSE failed_attempts + 1 END) >= ${LOGIN_MAX_ATTEMPTS}
              THEN now() + ${LOGIN_LOCK_MINUTES}::int * interval '1 minute'
            WHEN locked_until IS NOT NULL AND locked_until <= now() THEN NULL
            ELSE locked_until
          END,
          updated_at = now()
        WHERE id = ${admin.id}
      `;
      await writeAudit(tx, c, { id: admin.id, email: admin.email, name: admin.name }, {
        action: "auth.login_failed",
        metadata: { passwordOk, otpOk },
      });
    });
    return c.json({ error: "INVALID_CREDENTIALS" }, 401);
  }

  await adminSql.begin(async (tx: any) => {
    await tx`
      UPDATE platform_admins
      SET failed_attempts = 0, locked_until = NULL, last_login_at = now(), updated_at = now()
      WHERE id = ${admin.id}
    `;
    await writeAudit(tx, c, { id: admin.id, email: admin.email, name: admin.name }, { action: "auth.login" });
  });

  const token = await signAdminToken(admin.id, admin.token_version);
  return c.json({
    token,
    expiresInSeconds: ADMIN_TOKEN_TTL_SECONDS,
    admin: { id: admin.id, email: admin.email, name: admin.name },
  });
});

// --- everything below needs an admin token ---

adminRoutes.use("*", async (c, next) => {
  if (c.req.path.endsWith("/auth/login")) return next();
  return requireAdmin(c, next);
});

adminRoutes.get("/auth/me", (c) => c.json({ admin: c.get("admin") }));

adminRoutes.post("/auth/logout-all", async (c) => {
  const admin = c.get("admin");
  await adminSql.begin(async (tx: any) => {
    await tx`UPDATE platform_admins SET token_version = token_version + 1, updated_at = now() WHERE id = ${admin.id}`;
    await writeAudit(tx, c, admin, { action: "auth.logout_all" });
  });
  return c.json({ ok: true });
});

// --- overview ---

adminRoutes.get("/overview", async (c) => {
  const fresh = c.req.query("fresh") === "1";
  const result = await cached("overview", fresh, async () => {
    const [row] = (await adminSql`
      WITH d AS (
        SELECT
          (now() AT TIME ZONE ${GMV_TIMEZONE})::date AS today,
          date_trunc('month', (now() AT TIME ZONE ${GMV_TIMEZONE}))::date AS month_start
      ),
      g AS (
        SELECT
          COALESCE(SUM(gmv) FILTER (WHERE day = d.today), 0) AS gmv_today,
          COALESCE(SUM(tx_count) FILTER (WHERE day = d.today), 0) AS tx_today,
          COALESCE(SUM(gmv) FILTER (WHERE day = d.today - 1), 0) AS gmv_yesterday,
          COALESCE(SUM(tx_count) FILTER (WHERE day = d.today - 1), 0) AS tx_yesterday,
          COALESCE(SUM(gmv) FILTER (WHERE day > d.today - 7), 0) AS gmv_7d,
          COALESCE(SUM(tx_count) FILTER (WHERE day > d.today - 7), 0) AS tx_7d,
          COALESCE(SUM(gmv) FILTER (WHERE day > d.today - 30), 0) AS gmv_30d,
          COALESCE(SUM(tx_count) FILTER (WHERE day > d.today - 30), 0) AS tx_30d,
          COALESCE(SUM(gmv) FILTER (WHERE day >= d.month_start), 0) AS gmv_mtd,
          COALESCE(SUM(gmv) FILTER (
            WHERE day >= (d.month_start - interval '1 month')::date
              AND day <= ((d.month_start - interval '1 month')::date + (d.today - d.month_start))
          ), 0) AS gmv_prev_mtd,
          COALESCE(SUM(gmv) FILTER (WHERE day >= (d.month_start - interval '1 month')::date AND day < d.month_start), 0) AS gmv_prev_month,
          COUNT(DISTINCT tenant_id) FILTER (WHERE day = d.today) AS active_today,
          COUNT(DISTINCT tenant_id) FILTER (WHERE day > d.today - 7) AS active_7d,
          COUNT(DISTINCT tenant_id) FILTER (WHERE day > d.today - 30) AS active_30d
        FROM admin_daily_gmv, d
        WHERE day >= LEAST(d.today - 30, (d.month_start - interval '1 month')::date)
      )
      SELECT
        g.*,
        to_char(d.today, 'YYYY-MM-DD') AS today,
        (SELECT count(*) FROM tenants) AS tenants_total,
        (SELECT count(*) FROM tenants WHERE created_at >= (d.today::timestamp AT TIME ZONE ${GMV_TIMEZONE})) AS tenants_new_today,
        (SELECT count(*) FROM tenants WHERE created_at >= ((d.today - 6)::timestamp AT TIME ZONE ${GMV_TIMEZONE})) AS tenants_new_7d,
        (SELECT count(*) FROM tenants WHERE created_at >= ((d.today - 29)::timestamp AT TIME ZONE ${GMV_TIMEZONE})) AS tenants_new_30d,
        (SELECT count(*) FROM users) AS users_total,
        (SELECT count(*) FROM users WHERE status = 'active') AS users_active,
        (SELECT count(*) FROM admin_gmv_dirty) AS gmv_queue,
        (SELECT max(updated_at) FROM admin_daily_gmv) AS gmv_updated_at
      FROM g, d
    `) as any[];
    return {
      today: row.today,
      tenants: {
        total: n(row.tenants_total),
        newToday: n(row.tenants_new_today),
        new7d: n(row.tenants_new_7d),
        new30d: n(row.tenants_new_30d),
        activeToday: n(row.active_today),
        active7d: n(row.active_7d),
        active30d: n(row.active_30d),
      },
      users: { total: n(row.users_total), active: n(row.users_active) },
      gmv: {
        today: n(row.gmv_today),
        yesterday: n(row.gmv_yesterday),
        last7d: n(row.gmv_7d),
        last30d: n(row.gmv_30d),
        monthToDate: n(row.gmv_mtd),
        prevMonthToDate: n(row.gmv_prev_mtd),
        prevMonth: n(row.gmv_prev_month),
      },
      transactions: {
        today: n(row.tx_today),
        yesterday: n(row.tx_yesterday),
        last7d: n(row.tx_7d),
        last30d: n(row.tx_30d),
      },
      gmvSync: { queued: n(row.gmv_queue), updatedAt: row.gmv_updated_at },
    };
  });
  return c.json({ ...result.value, cachedAt: new Date(result.cachedAt).toISOString() });
});

// --- GMV ---

// Brings admin_daily_gmv up to date with the transactions queued since the last call. The
// dashboard calls this when a GMV page opens or "Muat ulang" is pressed; there is no timer.
adminRoutes.post("/gmv/sync", async (c) => {
  const result = await syncGmv();
  if (result.consumed > 0) clearCache();
  return c.json(result);
});

adminRoutes.get("/gmv/daily", async (c) => {
  const input = RangeQuerySchema.parse(c.req.query());
  const key = `gmv-daily:${input.from}:${input.to}:${input.tenantId ?? ""}`;
  const result = await cached(key, input.fresh === "1", async () => {
    const rows = (await adminSql`
      SELECT
        to_char(s.day, 'YYYY-MM-DD') AS day,
        COALESCE(SUM(g.gmv), 0) AS gmv,
        COALESCE(SUM(g.tx_count), 0) AS tx_count,
        COUNT(g.tenant_id) AS active_tenants
      FROM generate_series(${input.from}::date, ${input.to}::date, interval '1 day') AS s(day)
      LEFT JOIN admin_daily_gmv g
        ON g.day = s.day::date
        ${input.tenantId ? adminSql`AND g.tenant_id = ${input.tenantId}` : adminSql``}
      GROUP BY s.day
      ORDER BY s.day
    `) as any[];
    return rows.map((r) => ({
      day: r.day as string,
      gmv: n(r.gmv),
      txCount: n(r.tx_count),
      activeTenants: n(r.active_tenants),
    }));
  });
  return c.json({ items: result.value, cachedAt: new Date(result.cachedAt).toISOString() });
});

adminRoutes.get("/gmv/monthly", async (c) => {
  const input = MonthlyQuerySchema.parse(c.req.query());
  const result = await cached(`gmv-monthly:${input.months}`, input.fresh === "1", async () => {
    const rows = (await adminSql`
      WITH m AS (
        SELECT generate_series(
          date_trunc('month', (now() AT TIME ZONE ${GMV_TIMEZONE}))::date - ((${input.months}::int - 1) * interval '1 month'),
          date_trunc('month', (now() AT TIME ZONE ${GMV_TIMEZONE}))::date,
          interval '1 month'
        )::date AS month
      )
      , agg AS (
        SELECT
          date_trunc('month', day)::date AS month,
          SUM(gmv) AS gmv,
          SUM(tx_count) AS tx_count,
          COUNT(DISTINCT tenant_id) AS active_tenants
        FROM admin_daily_gmv
        WHERE day >= (SELECT min(month) FROM m)
        GROUP BY 1
      )
      SELECT
        to_char(m.month, 'YYYY-MM') AS month,
        COALESCE(agg.gmv, 0) AS gmv,
        COALESCE(agg.tx_count, 0) AS tx_count,
        COALESCE(agg.active_tenants, 0) AS active_tenants
      FROM m
      LEFT JOIN agg ON agg.month = m.month
      ORDER BY m.month
    `) as any[];
    return rows.map((r) => ({
      month: r.month as string,
      gmv: n(r.gmv),
      txCount: n(r.tx_count),
      activeTenants: n(r.active_tenants),
    }));
  });
  return c.json({ items: result.value, cachedAt: new Date(result.cachedAt).toISOString() });
});

adminRoutes.get("/gmv/top-tenants", async (c) => {
  const input = TopTenantsQuerySchema.parse(c.req.query());
  const key = `gmv-top:${input.from}:${input.to}:${input.limit}`;
  const result = await cached(key, input.fresh === "1", async () => {
    const rows = (await adminSql`
      SELECT g.tenant_id, t.name, SUM(g.gmv) AS gmv, SUM(g.tx_count) AS tx_count, COUNT(*) AS active_days
      FROM admin_daily_gmv g
      JOIN tenants t ON t.id = g.tenant_id
      WHERE g.day BETWEEN ${input.from}::date AND ${input.to}::date
      GROUP BY g.tenant_id, t.name
      ORDER BY SUM(g.gmv) DESC
      LIMIT ${input.limit}
    `) as any[];
    return rows.map((r) => ({
      tenantId: r.tenant_id as string,
      name: r.name as string,
      gmv: n(r.gmv),
      txCount: n(r.tx_count),
      activeDays: n(r.active_days),
    }));
  });
  return c.json({ items: result.value, cachedAt: new Date(result.cachedAt).toISOString() });
});

// --- subscriptions (RevenueCat) ---

adminRoutes.get("/revenuecat/overview", async (c) => {
  return c.json(await getRevenueCatOverview(c.req.query("fresh") === "1"));
});

// --- stores ---

adminRoutes.get("/tenants", async (c) => {
  const input = TenantListQuerySchema.parse(c.req.query());
  const cursor = decodeCursor(input.cursor);
  const q = input.q || null;
  const pattern = q ? likePattern(q) : null;
  const qIsUuid = q ? UuidSchema.safeParse(q).success : false;

  // Pick the page first (LIMIT inside the CTE), then compute the per-store numbers for those rows
  // only. The lateral lookups all hit an index on tenant_id.
  const rows = (await adminSql`
    WITH d AS (SELECT (now() AT TIME ZONE ${GMV_TIMEZONE})::date AS today),
    page AS (
      SELECT t.id, t.name, t.plan, t.status, t.created_at
      FROM tenants t, d
      WHERE TRUE
        ${cursor ? adminSql`AND (t.created_at, t.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)` : adminSql``}
        ${
          q
            ? qIsUuid
              ? adminSql`AND t.id = ${q}::uuid`
              : adminSql`AND (
                  t.name ILIKE ${pattern}
                  OR EXISTS (
                    SELECT 1 FROM users u
                    WHERE u.tenant_id = t.id
                      AND (u.email ILIKE ${pattern} OR u.name ILIKE ${pattern} OR u.phone ILIKE ${pattern})
                  )
                )`
            : adminSql``
        }
        ${
          input.activity === "active30"
            ? adminSql`AND EXISTS (SELECT 1 FROM admin_daily_gmv g WHERE g.tenant_id = t.id AND g.day > d.today - 30)`
            : input.activity === "inactive30"
              ? adminSql`AND NOT EXISTS (SELECT 1 FROM admin_daily_gmv g WHERE g.tenant_id = t.id AND g.day > d.today - 30)`
              : adminSql``
        }
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ${input.limit + 1}
    )
    SELECT
      p.*,
      o.email AS owner_email,
      o.name AS owner_name,
      o.phone AS owner_phone,
      uc.user_count,
      g30.gmv_30d,
      g30.tx_30d,
      lt.last_tx_day
    FROM page p
    CROSS JOIN d
    LEFT JOIN LATERAL (
      SELECT email, name, phone FROM users
      WHERE tenant_id = p.id AND role = 'owner'
      ORDER BY created_at
      LIMIT 1
    ) o ON TRUE
    LEFT JOIN LATERAL (SELECT count(*) AS user_count FROM users WHERE tenant_id = p.id) uc ON TRUE
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(gmv), 0) AS gmv_30d, COALESCE(SUM(tx_count), 0) AS tx_30d
      FROM admin_daily_gmv WHERE tenant_id = p.id AND day > d.today - 30
    ) g30 ON TRUE
    LEFT JOIN LATERAL (
      SELECT to_char(max(day), 'YYYY-MM-DD') AS last_tx_day FROM admin_daily_gmv WHERE tenant_id = p.id
    ) lt ON TRUE
    ORDER BY p.created_at DESC, p.id DESC
  `) as any[];

  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit).map((r) => ({
    id: r.id as string,
    name: r.name as string,
    plan: r.plan as string,
    status: r.status as string,
    createdAt: r.created_at,
    owner: r.owner_email ? { email: r.owner_email, name: r.owner_name, phone: r.owner_phone } : null,
    userCount: n(r.user_count),
    gmv30d: n(r.gmv_30d),
    tx30d: n(r.tx_30d),
    lastTxDay: (r.last_tx_day as string | null) ?? null,
  }));
  const last = items[items.length - 1];
  return c.json({ items, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null });
});

adminRoutes.get("/tenants/:id", async (c) => {
  const id = UuidSchema.parse(c.req.param("id"));
  const tenantRows = (await adminSql`
    SELECT id, name, plan, status, created_at, updated_at FROM tenants WHERE id = ${id} LIMIT 1
  `) as any[];
  const tenant = tenantRows[0];
  if (!tenant) return c.json({ error: "NOT_FOUND" }, 404);

  const [users, sessions, gmvRows, counts, business, audit] = await Promise.all([
    adminSql`
      SELECT u.id, u.email, u.name, u.phone, u.role, u.status, u.created_at, u.last_login_at,
        u.delete_locked_until,
        (SELECT count(*) FROM device_sessions s WHERE s.user_id = u.id AND s.revoked_at IS NULL) AS active_sessions
      FROM users u
      WHERE u.tenant_id = ${id}
      ORDER BY CASE u.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.created_at
    `,
    adminSql`
      SELECT s.id, s.user_id, u.name AS user_name, s.device_id, s.created_at, s.last_seen_at
      FROM device_sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.tenant_id = ${id} AND s.revoked_at IS NULL
      ORDER BY s.last_seen_at DESC
      LIMIT 50
    `,
    adminSql`
      WITH d AS (SELECT (now() AT TIME ZONE ${GMV_TIMEZONE})::date AS today)
      SELECT
        COALESCE(SUM(gmv), 0) AS gmv_all,
        COALESCE(SUM(tx_count), 0) AS tx_all,
        COALESCE(SUM(gmv) FILTER (WHERE day > d.today - 30), 0) AS gmv_30d,
        COALESCE(SUM(tx_count) FILTER (WHERE day > d.today - 30), 0) AS tx_30d,
        COALESCE(SUM(gmv) FILTER (WHERE day > d.today - 7), 0) AS gmv_7d,
        to_char(min(day), 'YYYY-MM-DD') AS first_day,
        to_char(max(day), 'YYYY-MM-DD') AS last_day,
        count(*) AS active_days
      FROM admin_daily_gmv, d
      WHERE tenant_id = ${id}
    `,
    adminSql`
      SELECT
        (SELECT count(*) FROM products WHERE tenant_id = ${id} AND deleted_at IS NULL) AS products,
        (SELECT count(*) FROM customers WHERE tenant_id = ${id} AND deleted_at IS NULL) AS customers
    `,
    adminSql`
      SELECT business_name, business_address, business_phone, business_email, business_city
      FROM business_settings
      WHERE tenant_id = ${id} AND deleted_at IS NULL
      LIMIT 1
    `,
    adminSql`
      SELECT id, admin_email, action, target_user_id, reason, metadata, created_at
      FROM admin_audit_log
      WHERE target_tenant_id = ${id}
      ORDER BY created_at DESC
      LIMIT 20
    `,
  ]);

  const g = (gmvRows as any[])[0] ?? {};
  const cnt = (counts as any[])[0] ?? {};

  return c.json({
    tenant: {
      id: tenant.id,
      name: tenant.name,
      plan: tenant.plan,
      status: tenant.status,
      createdAt: tenant.created_at,
      updatedAt: tenant.updated_at,
    },
    business: (business as any[])[0]
      ? {
          name: (business as any[])[0].business_name,
          address: (business as any[])[0].business_address,
          phone: (business as any[])[0].business_phone,
          email: (business as any[])[0].business_email,
          city: (business as any[])[0].business_city,
        }
      : null,
    users: (users as any[]).map((u) => ({
      id: u.id,
      email: u.email,
      name: u.name,
      phone: u.phone,
      role: u.role,
      status: u.status,
      createdAt: u.created_at,
      lastLoginAt: u.last_login_at,
      deleteLockedUntil: u.delete_locked_until,
      activeSessions: n(u.active_sessions),
    })),
    sessions: (sessions as any[]).map((s) => ({
      id: s.id,
      userId: s.user_id,
      userName: s.user_name,
      deviceId: s.device_id,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
    })),
    gmv: {
      allTime: n(g.gmv_all),
      txAllTime: n(g.tx_all),
      last30d: n(g.gmv_30d),
      tx30d: n(g.tx_30d),
      last7d: n(g.gmv_7d),
      firstDay: g.first_day ?? null,
      lastDay: g.last_day ?? null,
      activeDays: n(g.active_days),
    },
    counts: { products: n(cnt.products), customers: n(cnt.customers) },
    audit: (audit as any[]).map(toAudit),
  });
});

adminRoutes.post("/tenants/:id/recalculate-gmv", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const exists = (await adminSql`SELECT 1 FROM tenants WHERE id = ${id}`) as any[];
  if (!exists.length) return c.json({ error: "NOT_FOUND" }, 404);
  const queued = await adminSql.begin(async (tx: any) => {
    const count = await queueTenantRecalc(tx, id);
    await writeAudit(tx, c, admin, { action: "tenant.recalculate_gmv", targetTenantId: id, metadata: { queued: count } });
    return count;
  });
  clearCache();
  return c.json({ ok: true, queuedDays: queued });
});

// --- users ---

adminRoutes.get("/users", async (c) => {
  const input = UserListQuerySchema.parse(c.req.query());
  const cursor = decodeCursor(input.cursor);
  const q = input.q || null;
  const pattern = q ? likePattern(q) : null;
  const qIsUuid = q ? UuidSchema.safeParse(q).success : false;

  const rows = (await adminSql`
    SELECT u.id, u.tenant_id, t.name AS tenant_name, u.email, u.name, u.phone, u.role, u.status,
      u.created_at, u.last_login_at
    FROM users u
    JOIN tenants t ON t.id = u.tenant_id
    WHERE TRUE
      ${cursor ? adminSql`AND (u.created_at, u.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)` : adminSql``}
      ${input.role ? adminSql`AND u.role = ${input.role}` : adminSql``}
      ${input.status ? adminSql`AND u.status = ${input.status}` : adminSql``}
      ${
        q
          ? qIsUuid
            ? adminSql`AND (u.id = ${q}::uuid OR u.tenant_id = ${q}::uuid)`
            : adminSql`AND (u.email ILIKE ${pattern} OR u.name ILIKE ${pattern} OR u.phone ILIKE ${pattern} OR t.name ILIKE ${pattern})`
          : adminSql``
      }
    ORDER BY u.created_at DESC, u.id DESC
    LIMIT ${input.limit + 1}
  `) as any[];

  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit).map((r) => ({
    id: r.id as string,
    tenantId: r.tenant_id as string,
    tenantName: r.tenant_name as string,
    email: r.email as string,
    name: r.name as string,
    phone: r.phone as string | null,
    role: r.role as string,
    status: r.status as string,
    createdAt: r.created_at,
    lastLoginAt: r.last_login_at,
  }));
  const last = items[items.length - 1];
  return c.json({ items, nextCursor: hasMore && last ? encodeCursor(last.createdAt, last.id) : null });
});

adminRoutes.get("/users/:id", async (c) => {
  const id = UuidSchema.parse(c.req.param("id"));
  const rows = (await adminSql`
    SELECT u.id, u.tenant_id, t.name AS tenant_name, u.email, u.name, u.phone, u.role, u.status,
      u.created_at, u.updated_at, u.last_login_at, u.delete_failed_attempts, u.delete_locked_until,
      (u.password_hash IS NOT NULL) AS has_password,
      (u.pin_hash IS NOT NULL) AS has_pin
    FROM users u
    JOIN tenants t ON t.id = u.tenant_id
    WHERE u.id = ${id}
    LIMIT 1
  `) as any[];
  const u = rows[0];
  if (!u) return c.json({ error: "NOT_FOUND" }, 404);

  const [sessions, resets, audit, sameEmail] = await Promise.all([
    adminSql`
      SELECT id, device_id, created_at, last_seen_at, revoked_at
      FROM device_sessions
      WHERE user_id = ${id}
      ORDER BY (revoked_at IS NULL) DESC, last_seen_at DESC
      LIMIT 30
    `,
    adminSql`
      SELECT id, created_at, expires_at, used_at
      FROM password_reset_tokens
      WHERE user_id = ${id}
      ORDER BY created_at DESC
      LIMIT 10
    `,
    adminSql`
      SELECT id, admin_email, action, reason, metadata, created_at
      FROM admin_audit_log
      WHERE target_user_id = ${id}
      ORDER BY created_at DESC
      LIMIT 20
    `,
    // Login looks users up by email alone (LIMIT 1): the same email in another store is a problem.
    adminSql`
      SELECT u.id, u.tenant_id, t.name AS tenant_name, u.role, u.status
      FROM users u JOIN tenants t ON t.id = u.tenant_id
      WHERE lower(u.email) = lower(${u.email}) AND u.id <> ${id}
      LIMIT 10
    `,
  ]);

  return c.json({
    user: {
      id: u.id,
      tenantId: u.tenant_id,
      tenantName: u.tenant_name,
      email: u.email,
      name: u.name,
      phone: u.phone,
      role: u.role,
      status: u.status,
      createdAt: u.created_at,
      updatedAt: u.updated_at,
      lastLoginAt: u.last_login_at,
      deleteFailedAttempts: n(u.delete_failed_attempts),
      deleteLockedUntil: u.delete_locked_until,
      hasPassword: Boolean(u.has_password),
      hasPin: Boolean(u.has_pin),
    },
    sessions: (sessions as any[]).map((s) => ({
      id: s.id,
      deviceId: s.device_id,
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      revokedAt: s.revoked_at,
    })),
    passwordResets: (resets as any[]).map((r) => ({
      id: r.id,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
      usedAt: r.used_at,
    })),
    duplicateEmail: (sameEmail as any[]).map((d) => ({
      id: d.id,
      tenantId: d.tenant_id,
      tenantName: d.tenant_name,
      role: d.role,
      status: d.status,
    })),
    audit: (audit as any[]).map(toAudit),
  });
});

adminRoutes.post("/users/:id/send-reset-otp", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const input = OptionalReasonSchema.parse(await c.req.json().catch(() => ({})));
  const user = await loadUser(id);
  if (!user) return c.json({ error: "NOT_FOUND" }, 404);
  if (user.status !== "active") return c.json({ error: "USER_DISABLED" }, 409);

  const mailer = getMailer();
  if (!mailer) return c.json({ error: "EMAIL_NOT_CONFIGURED" }, 503);

  // Same token format as POST /v1/auth/request-password-reset, so the app's
  // "Lupa Password" screen accepts it unchanged.
  const otp = generateOtp6();
  const tokenHash = await sha256Hex(otp);
  const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TOKEN_TTL_SECONDS * 1000);

  await adminSql.begin(async (tx: any) => {
    await tx`
      INSERT INTO password_reset_tokens (tenant_id, user_id, token_hash, expires_at)
      VALUES (${user.tenant_id}, ${user.id}, ${tokenHash}, ${expiresAt})
    `;
    await writeAudit(tx, c, admin, {
      action: "user.send_reset_otp",
      targetTenantId: user.tenant_id,
      targetUserId: user.id,
      reason: input.reason ?? null,
      metadata: { email: user.email },
    });
  });

  const { error } = await mailer.emails.send({
    from: getMailFrom(),
    to: user.email,
    subject: "Kode OTP Reset Password KasirGo+",
    text:
      "Berikut Kode OTP (6 digit) untuk reset password KasirGo+:\n\n" +
      `${otp}\n\n` +
      `OTP ini berlaku ${Math.floor(env.PASSWORD_RESET_TOKEN_TTL_SECONDS / 60)} menit.\n\n` +
      "Buka aplikasi KasirGo+, pilih Lupa Password, lalu masukkan kode ini.\n" +
      "Jika Anda tidak merasa meminta reset password, abaikan email ini.",
  });
  if (error) {
    console.error(JSON.stringify({ event: "admin.sendResetOtp.failed", userId: user.id, message: error.message }));
    return c.json({ error: "EMAIL_SEND_FAILED", message: error.message }, 502);
  }
  return c.json({ ok: true, email: user.email, expiresAt: expiresAt.toISOString() });
});

adminRoutes.post("/users/:id/set-password", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const input = SetPasswordSchema.parse(await c.req.json().catch(() => ({})));
  const user = await loadUser(id);
  if (!user) return c.json({ error: "NOT_FOUND" }, 404);

  const passwordHash = await hashSecret(input.newPassword);
  const revoked = await adminSql.begin(async (tx: any) => {
    await tx`UPDATE users SET password_hash = ${passwordHash}, updated_at = now() WHERE id = ${user.id}`;
    let count = 0;
    if (input.revokeSessions) {
      const r = await tx`
        UPDATE device_sessions SET revoked_at = now()
        WHERE user_id = ${user.id} AND revoked_at IS NULL
        RETURNING id
      `;
      count = r.length;
    }
    await writeAudit(tx, c, admin, {
      action: "user.set_password",
      targetTenantId: user.tenant_id,
      targetUserId: user.id,
      reason: input.reason,
      metadata: { revokeSessions: input.revokeSessions, sessionsRevoked: count },
    });
    return count;
  });
  return c.json({ ok: true, sessionsRevoked: revoked });
});

adminRoutes.post("/users/:id/revoke-sessions", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const input = RevokeSessionsSchema.parse(await c.req.json().catch(() => ({})));
  const user = await loadUser(id);
  if (!user) return c.json({ error: "NOT_FOUND" }, 404);

  const revoked = await adminSql.begin(async (tx: any) => {
    const r = await tx`
      UPDATE device_sessions SET revoked_at = now()
      WHERE user_id = ${user.id} AND revoked_at IS NULL
        ${input.sessionId ? tx`AND id = ${input.sessionId}` : tx``}
      RETURNING id
    `;
    await writeAudit(tx, c, admin, {
      action: input.sessionId ? "user.revoke_session" : "user.revoke_all_sessions",
      targetTenantId: user.tenant_id,
      targetUserId: user.id,
      reason: input.reason ?? null,
      metadata: { sessionId: input.sessionId ?? null, sessionsRevoked: r.length },
    });
    return r.length as number;
  });
  return c.json({ ok: true, sessionsRevoked: revoked });
});

adminRoutes.post("/users/:id/unlock-delete", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const input = OptionalReasonSchema.parse(await c.req.json().catch(() => ({})));
  const user = await loadUser(id);
  if (!user) return c.json({ error: "NOT_FOUND" }, 404);

  await adminSql.begin(async (tx: any) => {
    await tx`
      UPDATE users SET delete_failed_attempts = 0, delete_locked_until = NULL, updated_at = now()
      WHERE id = ${user.id}
    `;
    await writeAudit(tx, c, admin, {
      action: "user.unlock_delete",
      targetTenantId: user.tenant_id,
      targetUserId: user.id,
      reason: input.reason ?? null,
    });
  });
  return c.json({ ok: true });
});

adminRoutes.post("/users/:id/status", async (c) => {
  const admin = c.get("admin");
  const id = UuidSchema.parse(c.req.param("id"));
  const input = SetStatusSchema.parse(await c.req.json().catch(() => ({})));
  const user = await loadUser(id);
  if (!user) return c.json({ error: "NOT_FOUND" }, 404);

  const revoked = await adminSql.begin(async (tx: any) => {
    // Same values the store owner's own cashier screen uses (active / disabled).
    await tx`UPDATE users SET status = ${input.status}, updated_at = now() WHERE id = ${user.id}`;
    let count = 0;
    if (input.status === "disabled") {
      const r = await tx`
        UPDATE device_sessions SET revoked_at = now()
        WHERE user_id = ${user.id} AND revoked_at IS NULL
        RETURNING id
      `;
      count = r.length;
    }
    await writeAudit(tx, c, admin, {
      action: input.status === "disabled" ? "user.disable" : "user.enable",
      targetTenantId: user.tenant_id,
      targetUserId: user.id,
      reason: input.reason,
      metadata: { previousStatus: user.status, sessionsRevoked: count },
    });
    return count;
  });
  clearCache();
  return c.json({ ok: true, status: input.status, sessionsRevoked: revoked });
});

// --- audit log ---

adminRoutes.get("/audit", async (c) => {
  const input = AuditQuerySchema.parse(c.req.query());
  const cursorId = input.cursor && /^\d+$/.test(input.cursor) ? input.cursor : null;
  const rows = (await adminSql`
    SELECT a.id, a.admin_email, a.action, a.target_tenant_id, t.name AS tenant_name,
      a.target_user_id, u.email AS user_email, a.reason, a.metadata, a.ip, a.created_at
    FROM admin_audit_log a
    LEFT JOIN tenants t ON t.id = a.target_tenant_id
    LEFT JOIN users u ON u.id = a.target_user_id
    WHERE TRUE
      ${cursorId ? adminSql`AND a.id < ${cursorId}::bigint` : adminSql``}
      ${input.action ? adminSql`AND a.action = ${input.action}` : adminSql``}
      ${input.tenantId ? adminSql`AND a.target_tenant_id = ${input.tenantId}` : adminSql``}
      ${input.userId ? adminSql`AND a.target_user_id = ${input.userId}` : adminSql``}
    ORDER BY a.id DESC
    LIMIT ${input.limit + 1}
  `) as any[];
  const hasMore = rows.length > input.limit;
  const items = rows.slice(0, input.limit).map((r) => ({
    id: String(r.id),
    adminEmail: r.admin_email,
    action: r.action,
    tenantId: r.target_tenant_id,
    tenantName: r.tenant_name,
    userId: r.target_user_id,
    userEmail: r.user_email,
    reason: r.reason,
    metadata: r.metadata,
    ip: r.ip,
    createdAt: r.created_at,
  }));
  const last = items[items.length - 1];
  return c.json({ items, nextCursor: hasMore && last ? last.id : null });
});
