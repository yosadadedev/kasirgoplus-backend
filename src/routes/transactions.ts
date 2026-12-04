import { Hono } from "hono";
import { sql } from "../db";
import { requireAuth } from "../middleware/auth";
import { requirePermission } from "../middleware/requirePermission";
import type { HonoVariables } from "../context";
import type { AuthUser } from "../context";

type TransactionRow = {
  id: string;
  items: any;
};

type DeletedTransactionRow = TransactionRow & {
  total: number | string | null;
  customer_phone: string | null;
  points_earned: number | null;
  points_redeemed: number | null;
};

// Gives a deleted sale's member points back: takes off the points it earned, returns the points
// it redeemed, and removes it from the member's purchase totals. Only for sales that recorded
// points (points_earned set); older sales never said what they changed, so they are left alone.
// Mirrors reverseMemberPoints in the app's store/transactionStore.ts.
export const reverseMemberPoints = async (tx: any, tenantId: string, userId: string, transaction: DeletedTransactionRow) => {
  if (transaction.points_earned == null || !transaction.customer_phone) return;
  const earned = Math.max(0, Number(transaction.points_earned) || 0);
  const redeemed = Math.max(0, Number(transaction.points_redeemed) || 0);
  const total = Math.max(0, Math.round(Number(transaction.total) || 0));
  await tx.unsafe(
    `
      UPDATE customers
      SET loyalty_points = GREATEST(0, loyalty_points - $1 + $2),
          total_spent = GREATEST(0, total_spent - $3),
          total_purchases = GREATEST(0, total_purchases - 1),
          updated_at = now(), updated_by = $4, updated_seq = updated_seq + 1
      WHERE tenant_id = $5 AND phone = $6 AND deleted_at IS NULL
    `,
    [earned, redeemed, total, userId, tenantId, transaction.customer_phone],
  );
};

// Any staff member with the route's permission (canDeleteTransactions / canEditTransactions)
// may act on any transaction in the tenant, matching the app, which lists them all. Limiting
// non-owners to their own rows made editing an owner's sale fail with NOT_FOUND.
const buildDeleteWhere = (id: string, authUser: AuthUser) => {
  const where: string[] = ["id = $1", "tenant_id = $2", "deleted_at IS NULL"];
  const params: any[] = [id, authUser.tenantId];

  return { where, params };
};

const parseTransactionItems = (rawItems: unknown): any[] => {
  if (typeof rawItems === "string") {
    try {
      const parsed = JSON.parse(rawItems);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  return Array.isArray(rawItems) ? rawItems : [];
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Manual cart items (ongkir, bungkus, ...) carry ids like "manual_xxx" and have no product row;
// passing them to the uuid `products.id` column made Postgres reject the whole delete.
const getItemProductId = (item: any): string | null => {
  if (item?.product?.isManual) return null;
  const rawProductId = item?.product?.id;
  if (rawProductId === undefined || rawProductId === null) return null;
  const productId = String(rawProductId).trim();
  return UUID_PATTERN.test(productId) ? productId : null;
};

const getItemQuantityBase = (item: any): number => {
  const rawQuantity = Number(item?.quantityBase ?? item?.quantity ?? 0);
  if (!Number.isFinite(rawQuantity) || rawQuantity <= 0) return 0;
  return rawQuantity;
};

// How much stock to give back per product when a transaction is deleted. A sale clamps
// stock at 0, so the cart quantity can exceed what was actually taken off; a product with sale
// movements in Riwayat Stok gets back what they really deducted (a clamped line still has its
// movement, with 0). A product with no sale movement in the transaction falls back to its item
// quantities, as before (transactions from before Riwayat Stok, app < 1.4.0, have none), except
// items whose product had unlimited stock when sold (the item's product snapshot holds the
// stock at that time). Mirrors getStockToRestore in the app's store/transactionStore.ts.
export const getStockToRestore = async (
  tx: any,
  tenantId: string,
  transaction: TransactionRow,
): Promise<{ productId: string; quantityBase: number }[]> => {
  const saleRows = (await tx.unsafe(
    `
      SELECT product_id::text AS product_id, SUM(quantity_change) AS change
      FROM stock_movements
      WHERE tenant_id = $1 AND reference_id = $2 AND type = 'sale' AND deleted_at IS NULL
      GROUP BY product_id
    `,
    [tenantId, transaction.id],
  )) as { product_id: string | null; change: string | number | null }[];

  // Per product: stock to give back. Products with a movement are settled by it, even at 0.
  const restore = new Map<string, number>();
  for (const row of saleRows) {
    const change = Number(row.change ?? 0);
    if (!row.product_id || !Number.isFinite(change)) continue;
    restore.set(row.product_id.toLowerCase(), -change);
  }
  const hasMovement = new Set(restore.keys());

  for (const item of parseTransactionItems(transaction.items)) {
    if (Number(item?.product?.stock) < 0) continue;
    // Lowercased like Postgres prints uuids, so it matches the movement keys above.
    const productId = getItemProductId(item)?.toLowerCase();
    const quantityBase = getItemQuantityBase(item);
    if (!productId || quantityBase <= 0 || hasMovement.has(productId)) continue;
    restore.set(productId, (restore.get(productId) ?? 0) + quantityBase);
  }

  return [...restore]
    .map(([productId, quantityBase]) => ({ productId, quantityBase }))
    .filter((r) => r.quantityBase > 0);
};

export const transactionsRoutes = new Hono<{ Variables: HonoVariables }>()
  .use("*", requireAuth)
  .delete("/:id", requirePermission("canDeleteTransactions"), async (c: any) => {
    const authUser = c.get("authUser")!;
    const id = c.req.param("id");
    const { where, params } = buildDeleteWhere(id, authUser);

    const deleted = await sql.begin(async (tx: any) => {
      const rows = (await tx.unsafe(
        `
          UPDATE transactions
          SET deleted_at = now(), updated_at = now(), updated_by = $${params.length + 1}, updated_seq = updated_seq + 1
          WHERE ${where.join(" AND ")}
          RETURNING id, items, total, customer_phone, points_earned, points_redeemed
        `,
        [...params, authUser.id],
      )) as DeletedTransactionRow[];

      const transaction = rows[0];
      if (!transaction) return null;

      await reverseMemberPoints(tx, authUser.tenantId, authUser.id, transaction);

      for (const { productId, quantityBase } of await getStockToRestore(tx, authUser.tenantId, transaction)) {
        const updatedProducts = (await tx.unsafe(
          `
            UPDATE products
            SET stock = GREATEST(0, COALESCE(stock, 0) + $1), updated_at = now(), updated_by = $2, updated_seq = updated_seq + 1
            WHERE id = $3 AND tenant_id = $4 AND deleted_at IS NULL
              -- stock < 0 means unlimited stock; leave it alone (matches the app's local delete).
              AND COALESCE(stock, 0) >= 0
            RETURNING stock
          `,
          [quantityBase, authUser.id, productId, authUser.tenantId],
        )) as { stock: number }[];

        // Record the restore in Riwayat Stok, like the app's local delete does.
        const stockAfter = updatedProducts[0]?.stock;
        if (typeof stockAfter === "number") {
          await tx.unsafe(
            `
              INSERT INTO stock_movements (
                id, tenant_id, product_id, type, quantity_change, stock_before, stock_after,
                reference_id, created_by, updated_by
              ) VALUES (gen_random_uuid()::text, $1, $2, 'restore', $3, $4, $5, $6, $7, $7)
            `,
            [authUser.tenantId, productId, quantityBase, stockAfter - quantityBase, stockAfter, transaction.id, authUser.id],
          );
        }
      }

      return transaction;
    });

    if (!deleted) {
      return c.json({ error: "NOT_FOUND" }, 404);
    }

    return c.json({ ok: true });
  })
  // Editing a transaction that is no longer on the device (older than the mobile sync
  // window): the app restores stock and writes the edited copy locally, so the server
  // only soft-deletes the original. Restoring stock here too would be overwritten by the
  // app's absolute stock upload (or counted twice).
  .post("/:id/supersede", requirePermission("canEditTransactions"), async (c: any) => {
    const authUser = c.get("authUser")!;
    const id = c.req.param("id");
    const { where, params } = buildDeleteWhere(id, authUser);

    const rows = (await sql.unsafe(
      `
        UPDATE transactions
        SET deleted_at = now(), updated_at = now(), updated_by = $${params.length + 1}, updated_seq = updated_seq + 1
        WHERE ${where.join(" AND ")}
        RETURNING id
      `,
      [...params, authUser.id],
    )) as { id: string }[];

    if (rows.length === 0) {
      // A retry after a lost response finds the row already deleted; treat it as done so
      // the app can still save the edited copy instead of dropping the sale.
      const retried = (await sql`
        SELECT id FROM transactions
        WHERE id = ${id} AND tenant_id = ${authUser.tenantId} AND updated_by = ${authUser.id}
          AND deleted_at > now() - interval '5 minutes'
        LIMIT 1
      `) as unknown as { id: string }[];
      if (retried.length > 0) return c.json({ ok: true });
      return c.json({ error: "NOT_FOUND" }, 404);
    }

    return c.json({ ok: true });
  });
