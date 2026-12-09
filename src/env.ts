import { z } from "zod";

// z.coerce.boolean() turns any non-empty string into true, so RETURN_RESET_TOKEN=false parsed as true.
// Only "true"/"1"/"yes"/"on" count as true; anything else (including "false") is false.
const envBoolean = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v !== "string") return undefined;
  const s = v.trim().toLowerCase();
  if (!s) return undefined;
  return s === "true" || s === "1" || s === "yes" || s === "on";
}, z.boolean().optional());

const EnvSchema = z.object({
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(16),
  INTERNAL_ADMIN_SECRET: z.string().min(16).optional(),
  // Platform admin dashboard (/v1/admin). Unset = the admin API answers 503 and nothing else changes.
  // Must differ from JWT_SECRET: tenant tokens are verified with JWT_SECRET without an audience check.
  ADMIN_JWT_SECRET: z.string().optional(),
  // RevenueCat subscription metrics on the admin dashboard. All optional: unset = the card is hidden.
  // Secret API key v2 with permission charts_metrics:overview:read. Never sent to the browser.
  REVENUECAT_API_KEY: z.string().optional(),
  REVENUECAT_PROJECT_ID: z.string().optional(),
  REVENUECAT_CURRENCY: z.string().optional(),
  REVENUECAT_REVENUE_SINCE: z.string().optional(),
  R2_BUCKET: z.string().min(1).optional(),
  R2_ACCOUNT_ID: z.string().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  R2_PUBLIC_BASE_URL: z.string().url().optional(),
  PUBLIC_API_BASE_URL: z.string().url().optional(),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
  REFRESH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
  PASSWORD_RESET_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(60 * 30),
  // Returns the reset OTP in the API response: local development only, never in production.
  RETURN_RESET_TOKEN: envBoolean.default(false),
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM: z.string().optional(),
  SMTP_DEBUG: envBoolean,
  POWERSYNC_JWT_AUDIENCE: z.string().min(1).default("powersync"),
  POWERSYNC_JWT_KID: z.string().min(1).default("kasirgo-hs256"),
  HOSTNAME: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(8787),
});

const parsedEnv = EnvSchema.parse({
  DATABASE_URL: Bun.env.DATABASE_URL,
  JWT_SECRET: Bun.env.JWT_SECRET,
    INTERNAL_ADMIN_SECRET: Bun.env.INTERNAL_ADMIN_SECRET,
  ADMIN_JWT_SECRET: Bun.env.ADMIN_JWT_SECRET || undefined,
  REVENUECAT_API_KEY: Bun.env.REVENUECAT_API_KEY?.trim() || undefined,
  REVENUECAT_PROJECT_ID: Bun.env.REVENUECAT_PROJECT_ID?.trim() || undefined,
  REVENUECAT_CURRENCY: Bun.env.REVENUECAT_CURRENCY?.trim().toUpperCase() || undefined,
  REVENUECAT_REVENUE_SINCE: Bun.env.REVENUECAT_REVENUE_SINCE?.trim() || undefined,
  R2_BUCKET: Bun.env.R2_BUCKET,
  R2_ACCOUNT_ID: Bun.env.R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID: Bun.env.R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY: Bun.env.R2_SECRET_ACCESS_KEY,
  R2_PUBLIC_BASE_URL: Bun.env.R2_PUBLIC_BASE_URL,
  PUBLIC_API_BASE_URL: Bun.env.PUBLIC_API_BASE_URL,
  ACCESS_TOKEN_TTL_SECONDS: Bun.env.ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS: Bun.env.REFRESH_TOKEN_TTL_SECONDS,
  PASSWORD_RESET_TOKEN_TTL_SECONDS: Bun.env.PASSWORD_RESET_TOKEN_TTL_SECONDS,
  RETURN_RESET_TOKEN: Bun.env.RETURN_RESET_TOKEN,
  RESEND_API_KEY: Bun.env.RESEND_API_KEY,
  RESEND_FROM: Bun.env.RESEND_FROM,
  SMTP_DEBUG: Bun.env.SMTP_DEBUG,
  POWERSYNC_JWT_AUDIENCE: Bun.env.POWERSYNC_JWT_AUDIENCE,
  POWERSYNC_JWT_KID: Bun.env.POWERSYNC_JWT_KID,
  HOSTNAME: Bun.env.HOSTNAME,
  PORT: Bun.env.PORT,
});

// A bad admin secret is never fatal for the POS: the admin API just stays off.
if (parsedEnv.ADMIN_JWT_SECRET) {
  if (parsedEnv.ADMIN_JWT_SECRET.length < 32) {
    console.error("[admin] ADMIN_JWT_SECRET needs at least 32 characters; admin API disabled");
    parsedEnv.ADMIN_JWT_SECRET = undefined;
  } else if (parsedEnv.ADMIN_JWT_SECRET === parsedEnv.JWT_SECRET) {
    console.error("[admin] ADMIN_JWT_SECRET must differ from JWT_SECRET; admin API disabled");
    parsedEnv.ADMIN_JWT_SECRET = undefined;
  }
}

export const env = parsedEnv;
