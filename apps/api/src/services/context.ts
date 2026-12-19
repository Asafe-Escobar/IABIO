import type { UserRole } from '@crm/shared';
import type { Db } from '../db.js';
import type { Outbox } from '../lib/outbox.js';
import type { JobPublisher } from '../lib/queue.js';
import type { RealtimeBus } from '../plugins/realtime.js';

/** Dependencies every service receives. Tenant is always an explicit argument, never ambient. */
export interface ServiceCtx {
  db: Db;
  publisher: JobPublisher;
  /** Post-commit publisher of events written to outbox_events in the same transaction. */
  outbox: Outbox;
  /** PII_HASH_PEPPER: phone hash in LGPD erasure records. */
  piiHashPepper: string;
  realtime: RealtimeBus;
}

/** Who triggered a change: a panel user, the AI (agent-worker) or the system (webhook, job). */
export type Actor = { type: 'human'; userId: string; role: UserRole } | { type: 'ai' } | { type: 'system' };

/** Managers and admins may override ownership and reopen closed deals; agents may not. */
export const canOverride = (actor: Actor) => actor.type === 'human' && actor.role !== 'agent';
