/** audit_log writes (append-only): super admin entries/actions and user administration. */
import { auditLog, type DbOrTx } from '@crm/db';

export interface AuditEntry {
  tenantId?: string | null | undefined;
  platformAdminId?: string | null | undefined;
  userId?: string | null | undefined;
  action: string;
  targetType?: string | null | undefined;
  targetId?: string | null | undefined;
  method?: string | null | undefined;
  path?: string | null | undefined;
  statusCode?: number | null | undefined;
  ip?: string | null | undefined;
  userAgent?: string | null | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export async function audit(db: DbOrTx, e: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    tenantId: e.tenantId ?? null,
    platformAdminId: e.platformAdminId ?? null,
    userId: e.userId ?? null,
    action: e.action,
    targetType: e.targetType ?? null,
    targetId: e.targetId ?? null,
    method: e.method ?? null,
    path: e.path ?? null,
    statusCode: e.statusCode ?? null,
    ip: e.ip ?? null,
    userAgent: e.userAgent?.slice(0, 500) ?? null,
    metadata: e.metadata ?? {},
  });
}
