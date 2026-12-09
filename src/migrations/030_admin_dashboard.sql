-- Platform admin dashboard (/v1/admin). Separate from tenant users on purpose: users.role 'admin'
-- is a store admin, and a platform admin must never be reachable through the tenant login.
--
-- Safety rules for this migration, because it touches the hot transactions table:
-- * No new table has a foreign key to tenants/users. Deleting a tenant (DELETE /v1/me) cascades
--   into transactions, the trigger below fires during that cascade, and an FK on the queue would
--   make the tenant delete fail.
-- * Every new table has a primary key: the PowerSync publication is FOR ALL TABLES, and a table
--   without a replica identity rejects UPDATE/DELETE while it is published.
-- * The trigger only appends to a queue (no unique key, no upsert), so it takes no row locks that
--   two devices of one store could fight over, and cannot deadlock. The admin job does the math.

-- The migration runner wraps this file in one transaction. CREATE TRIGGER on transactions needs a
-- brief lock; if a long query holds the table, give up after 5 s (re-run later) instead of queueing
-- every POS upload behind the migration.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS platform_admins (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  name text NOT NULL,
  password_hash text NOT NULL,
  totp_secret text,
  token_version integer NOT NULL DEFAULT 0,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS platform_admins_email_unique ON platform_admins (lower(email));

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id uuid,
  admin_email text,
  action text NOT NULL,
  target_tenant_id uuid,
  target_user_id uuid,
  reason text,
  metadata jsonb,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx ON admin_audit_log (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS admin_audit_log_tenant_idx ON admin_audit_log (target_tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_log_user_idx ON admin_audit_log (target_user_id, created_at DESC);

-- Keyset pagination for the admin store/user lists. Both tables hold one row per store/staff
-- member (small), so a plain CREATE INDEX finishes in milliseconds.
CREATE INDEX IF NOT EXISTS tenants_created_idx ON tenants (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS users_created_idx ON users (created_at DESC, id DESC);

-- GMV per store per day (Asia/Jakarta). Read by the dashboard instead of scanning transactions.
CREATE TABLE IF NOT EXISTS admin_daily_gmv (
  tenant_id uuid NOT NULL,
  day date NOT NULL,
  gmv bigint NOT NULL DEFAULT 0,
  tx_count integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, day)
);

CREATE INDEX IF NOT EXISTS admin_daily_gmv_day_idx ON admin_daily_gmv (day);

-- (store, day) pairs whose GMV must be recomputed. Drained by the backend every minute.
CREATE TABLE IF NOT EXISTS admin_gmv_dirty (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  day date NOT NULL
);

CREATE OR REPLACE FUNCTION admin_gmv_mark_dirty() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  new_day date;
  old_day date;
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO admin_gmv_dirty (tenant_id, day)
    VALUES (NEW.tenant_id, (NEW."timestamp" AT TIME ZONE 'Asia/Jakarta')::date);
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO admin_gmv_dirty (tenant_id, day)
    VALUES (OLD.tenant_id, (OLD."timestamp" AT TIME ZONE 'Asia/Jakarta')::date);
  ELSE
    new_day := (NEW."timestamp" AT TIME ZONE 'Asia/Jakarta')::date;
    old_day := (OLD."timestamp" AT TIME ZONE 'Asia/Jakarta')::date;
    INSERT INTO admin_gmv_dirty (tenant_id, day) VALUES (NEW.tenant_id, new_day);
    -- A backdated edit moves the sale to another day: the old day must shrink too.
    IF OLD.tenant_id IS DISTINCT FROM NEW.tenant_id OR old_day IS DISTINCT FROM new_day THEN
      INSERT INTO admin_gmv_dirty (tenant_id, day) VALUES (OLD.tenant_id, old_day);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS admin_gmv_dirty_ins_del ON transactions;
CREATE TRIGGER admin_gmv_dirty_ins_del
  AFTER INSERT OR DELETE ON transactions
  FOR EACH ROW EXECUTE FUNCTION admin_gmv_mark_dirty();

-- Only updates that can change GMV. The hourly sync-flag refresh (sync_recent_mobile) and
-- uploads that rewrite a row with the same values do not fire it.
DROP TRIGGER IF EXISTS admin_gmv_dirty_upd ON transactions;
CREATE TRIGGER admin_gmv_dirty_upd
  AFTER UPDATE ON transactions
  FOR EACH ROW
  WHEN (
    OLD.total IS DISTINCT FROM NEW.total
    OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
    OR OLD."timestamp" IS DISTINCT FROM NEW."timestamp"
    OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
  )
  EXECUTE FUNCTION admin_gmv_mark_dirty();
