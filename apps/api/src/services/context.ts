import type { Db } from '../db.js';
import type { JobPublisher } from '../lib/queue.js';
import type { RealtimeBus } from '../plugins/realtime.js';

/** Dependencies every service receives. Tenant is always an explicit argument, never ambient. */
export interface ServiceCtx {
  db: Db;
  publisher: JobPublisher;
  realtime: RealtimeBus;
}

/** Who triggered a change: a panel user, the AI (agent-worker) or the system (webhook, job). */
export type Actor = { type: 'human'; userId: string } | { type: 'ai' } | { type: 'system' };
