-- Name and Rupiah amount of each transaction-level discount of a sale (selected discounts, then
-- member points redeemed), e.g. [{"name":"Diskon Akhir Tahun","amount":10000}], so receipts and
-- reprints print the discount's own name instead of a generic label. Item discounts are not in it
-- (they live in items). NULL = saved by an app version before this column; receipts then print
-- the whole discount as one "Diskon" line.
-- Nullable without a default: adding the column is a metadata-only change, no table rewrite.
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS discount_details jsonb;
