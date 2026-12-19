import { and, eq, sql } from 'drizzle-orm';
import type { ConsentSource } from '@crm/shared';
import type { Database } from './client.js';
import { contacts } from './schema/tables.js';

/**
 * The only way to undo an opt-out: an explicit new consent from the contact
 * (e.g. they asked to be contacted again). Ordinary UPDATEs are rejected by
 * the `contacts_keep_opt_out` trigger. Returns false if the contact was not found.
 */
export async function reactivateOptedOutContact(
  db: Database,
  params: { tenantId: string; contactId: string; consentSource: ConsentSource; legalBasis?: string },
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('crm.allow_opt_in', 'on', true)`);
    const rows = await tx
      .update(contacts)
      .set({
        optedOut: false,
        optedOutAt: null,
        consentContact: true,
        consentSource: params.consentSource,
        ...(params.legalBasis ? { legalBasis: params.legalBasis } : {}),
      })
      .where(and(eq(contacts.tenantId, params.tenantId), eq(contacts.id, params.contactId)))
      .returning({ id: contacts.id });
    return rows.length > 0;
  });
}
