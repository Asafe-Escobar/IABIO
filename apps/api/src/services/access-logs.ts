/**
 * LGPD access audit (AGENTS.md §11) in `access_logs`: who viewed, exported, took over, wrote to
 * or deleted which resource. Ids only, never content. Append-only (DB trigger).
 * Write it in the same transaction as the action whenever there is one.
 */
import { accessLogs, type DbOrTx } from '@crm/db';
import type { AccessLogAction, AccessLogResourceType } from '@crm/shared';

/** Who is acting and from where (from the authenticated request). */
export interface AccessClient {
  userId: string;
  ip?: string | null | undefined;
  userAgent?: string | null | undefined;
}

export async function logAccess(
  db: DbOrTx,
  tenantId: string,
  client: AccessClient,
  action: AccessLogAction,
  resourceType: AccessLogResourceType,
  resourceId: string | null,
): Promise<void> {
  await db.insert(accessLogs).values({
    tenantId,
    userId: client.userId,
    action,
    resourceType,
    resourceId,
    ip: client.ip ?? null,
    userAgent: client.userAgent?.slice(0, 512) ?? null,
  });
}
