-- Manual display order of products and categories, set by long-press-and-drag in Kelola Produk /
-- Kelola Kategori (same as KasirGo lite). Lists sort by priority DESC, then sort_order ASC, then
-- the old order (products: newest first; categories: name).
-- NULL or 0 = never ordered: such rows come before ordered ones (1..N), so data from before this
-- column, products made by an app version without it, and new items all show at the top of their
-- priority group.
-- Nullable without a default: adding the column is a metadata-only change, no table rewrite.
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS sort_order int;

ALTER TABLE categories
  ADD COLUMN IF NOT EXISTS sort_order int;
