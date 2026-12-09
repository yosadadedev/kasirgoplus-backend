import { Hono } from "hono";
import { cors } from "hono/cors";
import { ZodError } from "zod";
import { env } from "./env";
import { authRoutes } from "./routes/auth";
import { usersRoutes } from "./routes/users";
import { meRoutes } from "./routes/me";
import { categoriesRoutes } from "./routes/categories";
import { productImagePublicRoutes, productsRoutes } from "./routes/products";
import { powersyncRoutes } from "./routes/powersync";
import { businessSettingsQrisImagePublicRoutes, businessSettingsRoutes } from "./routes/businessSettings";
import { printerSettingsRoutes } from "./routes/printerSettings";
import { reportsRoutes } from "./routes/reports";
import { internalAdminRoutes } from "./routes/internalAdmin";
import { transactionsRoutes } from "./routes/transactions";
import { expensesRoutes } from "./routes/expenses";
import { startRecentSyncFlagsScheduler } from "./services/recentSyncFlags";
import { adminRoutes } from "./routes/admin";
import { startAdminGmvScheduler } from "./services/adminGmv";

const app = new Hono();

app.onError((err, c: any) => {
  if (err instanceof ZodError) {
    return c.json(
      {
        error: "VALIDATION_ERROR",
        issues: err.issues,
      },
      400,
    );
  }

  console.error(err);
  return c.json({ error: "INTERNAL_SERVER_ERROR" }, 500);
});

app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-Internal-Admin-Secret"],
  }),
);

app.get("/health", (c: any) => c.json({ ok: true }));

app.route("/v1/auth", authRoutes);
app.route("/v1/users", usersRoutes);
app.route("/v1/me", meRoutes);
app.route("/v1/categories", categoriesRoutes);
app.route("/v1/products", productImagePublicRoutes);
app.route("/v1/products", productsRoutes);
app.route("/v1/business-settings", businessSettingsQrisImagePublicRoutes);
app.route("/v1/business-settings", businessSettingsRoutes);
app.route("/v1/printer-settings", printerSettingsRoutes);
app.route("/v1/transactions", transactionsRoutes);
app.route("/v1/expenses", expensesRoutes);
app.route("/v1/reports", reportsRoutes);
app.route("/v1/powersync", powersyncRoutes);
app.route("/v1/internal-admin", internalAdminRoutes);
app.route("/v1/admin", adminRoutes);

startRecentSyncFlagsScheduler();
startAdminGmvScheduler();

export default {
  port: env.PORT,
  hostname: env.HOSTNAME,
  fetch: app.fetch,
};
