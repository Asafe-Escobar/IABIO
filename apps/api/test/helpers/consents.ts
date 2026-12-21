import { consents, type DbOrTx } from '@crm/db';

/** Fixture: the patient consented to AI on health data and voice (LGPD gate of the clinical AI). */
export async function grantAiConsents(db: DbOrTx, tenantId: string, contactId: string) {
  const now = new Date();
  await db
    .insert(consents)
    .values(['sensitive_data', 'voice_ai'].map((kind) => ({ tenantId, contactId, kind: kind as 'sensitive_data' | 'voice_ai', granted: true, grantedAt: now, source: 'portal' as const })))
    .onConflictDoNothing();
}
