/**
 * SessionStore (5.2 / 3.4): Baileys auth state in `whatsapp_sessions`, every
 * value AES-256-GCM encrypted with SESSION_ENCRYPTION_KEY and bound (AAD) to
 * its tenant, instance and key name. Never on local disk.
 */
import { and, eq, sql, whatsappSessions, type DbOrTx } from '@crm/db';
import { decryptSecret, encryptSecret, type EncryptionKey } from '@crm/shared';
import type { AuthKV } from '@crm/whatsapp-provider';

const aad = (tenantId: string, instanceId: string, name: string) => `${tenantId}:wa-session:${instanceId}:${name}`;

export function pgAuthKV(db: DbOrTx, keys: EncryptionKey[], tenantId: string, instanceId: string): AuthKV {
  const where = and(eq(whatsappSessions.tenantId, tenantId), eq(whatsappSessions.instanceId, instanceId));
  return {
    async readCreds() {
      const [row] = await db.select({ c: whatsappSessions.encryptedCreds }).from(whatsappSessions).where(where);
      return row ? decryptSecret(row.c, aad(tenantId, instanceId, 'creds'), keys) : null;
    },
    async writeCreds(json) {
      const encryptedCreds = encryptSecret(json, aad(tenantId, instanceId, 'creds'), keys);
      await db
        .insert(whatsappSessions)
        .values({ tenantId, instanceId, encryptedCreds })
        .onConflictDoUpdate({ target: whatsappSessions.instanceId, set: { encryptedCreds, updatedAt: new Date() } });
    },
    async readKeys(names) {
      const [row] = await db.select({ k: whatsappSessions.encryptedKeys }).from(whatsappSessions).where(where);
      const out: Record<string, string | undefined> = {};
      for (const n of names) {
        const env = row?.k[n];
        out[n] = env ? decryptSecret(env, aad(tenantId, instanceId, n), keys) : undefined;
      }
      return out;
    },
    async writeKeys(entries) {
      const set: Record<string, string> = {};
      const del: string[] = [];
      for (const [n, v] of Object.entries(entries)) {
        if (v === null) del.push(n);
        else set[n] = encryptSecret(v, aad(tenantId, instanceId, n), keys);
      }
      await db
        .update(whatsappSessions)
        .set({
          encryptedKeys: sql`(${whatsappSessions.encryptedKeys} - ${del}::text[]) || ${JSON.stringify(set)}::jsonb`,
          updatedAt: new Date(),
        })
        .where(where);
    },
  };
}

/** Drops a session (logout / ban): pairing again starts from scratch. */
export async function deleteSession(db: DbOrTx, tenantId: string, instanceId: string): Promise<void> {
  await db.delete(whatsappSessions).where(and(eq(whatsappSessions.tenantId, tenantId), eq(whatsappSessions.instanceId, instanceId)));
}
