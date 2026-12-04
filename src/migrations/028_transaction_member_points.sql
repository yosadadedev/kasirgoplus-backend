-- Member points a sale added to / took from the member (customers.loyalty_points), so deleting or
-- editing the sale can give them back. NULL = the sale changed no member (no member, or saved by
-- an app version before this column); such a sale leaves the member untouched when deleted.
-- Nullable without a default: adding the columns is a metadata-only change, no table rewrite.
ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS points_earned integer,
  ADD COLUMN IF NOT EXISTS points_redeemed integer;
