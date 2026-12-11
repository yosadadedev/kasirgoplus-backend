/**
 * Batas jumlah produk aktif per toko, dicek saat upload PowerSync.
 *
 * App membatasi 5.000 (kasirgoplus-mobile/app/utils/productLimits.ts). Server sengaja lebih
 * longgar (10.000) supaya user normal tidak pernah tertolak saat sync; ini hanya penahan untuk
 * app yang dimodifikasi atau spam lewat API.
 *
 * Penolakan dilempar sebagai error ber-kode Postgres 23514 (check_violation), jadi ditangani jalur
 * yang sama dengan pelanggaran constraint lain di /powersync/upload: respons 409, HP membuang batch
 * itu dan menampilkan toast. Batch produk tidak membawa transaksi penjualan, jadi tidak ada
 * penjualan yang hilang.
 */
export const PRODUCT_LIMIT_PER_TENANT = 10_000;
export const PRODUCT_LIMIT_CONSTRAINT = "products_limit_per_tenant";

export class ProductLimitExceededError extends Error {
  readonly code = "23514";
  readonly constraint_name = PRODUCT_LIMIT_CONSTRAINT;
  readonly table_name = "products";

  constructor(limit: number) {
    super(`Product limit per tenant reached (${limit})`);
  }
}

type Tx = { unsafe: (query: string, params?: any[]) => Promise<any[]> };

/**
 * Penjaga untuk SATU batch upload (satu transaksi DB). Panggil untuk setiap PUT ke `products`
 * sebelum INSERT. PUT untuk produk yang sudah ada (upsert) dan produk yang dikirim sudah terhapus
 * tidak dihitung. Jumlah produk dihitung sekali per batch lalu ditambah per produk baru.
 */
export const createProductLimitGuard = (tx: Tx, tenantId: string, limit = PRODUCT_LIMIT_PER_TENANT) => {
  let activeCount: number | null = null;

  return async (productId: string, deletedAt: unknown) => {
    if (deletedAt !== undefined && deletedAt !== null) return;
    const existing = await tx.unsafe(`SELECT 1 FROM products WHERE id = $1 LIMIT 1`, [productId]);
    if (existing.length > 0) return;

    if (activeCount === null) {
      const [row] = await tx.unsafe(
        `SELECT count(*)::int AS c FROM products WHERE tenant_id = $1 AND deleted_at IS NULL`,
        [tenantId],
      );
      activeCount = Number(row?.c ?? 0) || 0;
    }
    if (activeCount >= limit) throw new ProductLimitExceededError(limit);
    activeCount += 1;
  };
};
