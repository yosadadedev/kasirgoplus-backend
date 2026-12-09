import type { Context } from "hono";
import { clientIp, type AdminUser } from "./auth";

export type AuditEntry = {
  action: string;
  targetTenantId?: string | null;
  targetUserId?: string | null;
  reason?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** Write inside the same transaction as the change, so an action is never done without a record. */
export const writeAudit = async (tx: any, c: Context, admin: AdminUser | null, entry: AuditEntry) => {
  await tx`
    INSERT INTO admin_audit_log (admin_id, admin_email, action, target_tenant_id, target_user_id, reason, metadata, ip)
    VALUES (
      ${admin?.id ?? null},
      ${admin?.email ?? null},
      ${entry.action},
      ${entry.targetTenantId ?? null},
      ${entry.targetUserId ?? null},
      ${entry.reason ?? null},
      ${entry.metadata ? tx.json(entry.metadata) : null},
      ${clientIp(c)}
    )
  `;
};
