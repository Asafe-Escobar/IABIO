import { EVENTS, QUEUES } from '@crm/shared';
import { UnrecoverableError, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import type { FastifyBaseLogger } from 'fastify';
import { processLeadForm, PermanentJobError, type LeadFormDeps } from './lead-forms.js';

export interface Workers {
  close(): Promise<void>;
}

/** Workers owned by the API process: lead forms from the `webhooks` queue. */
export function startWorkers(opts: { redisUrl: string; deps: LeadFormDeps; log: FastifyBaseLogger; concurrency?: number }): Workers {
  const connection = new Redis(opts.redisUrl, { maxRetriesPerRequest: null });
  connection.on('error', (err) => opts.log.error({ err: err.message }, 'redis error'));
  const worker = new Worker(
    QUEUES.webhooks,
    async (job) => {
      if (job.name !== EVENTS.leadFormReceived) return { skipped: `unknown job ${job.name}` };
      try {
        const out = await processLeadForm(opts.deps, job.data);
        if (out.status === 'skipped') {
          opts.log.warn({ jobId: job.id, reason: out.reason }, 'lead form skipped');
          return { status: out.status, reason: out.reason };
        }
        const { result } = out;
        return {
          status: out.status,
          contactId: result.contact.id,
          opportunityId: result.opportunity.id,
          duplicate: result.duplicate,
          touchId: result.touch?.id ?? null,
        };
      } catch (err) {
        if (err instanceof PermanentJobError) throw new UnrecoverableError(err.message);
        throw err;
      }
    },
    { connection, concurrency: opts.concurrency ?? 5 },
  );
  worker.on('failed', (job, err) => opts.log.error({ jobId: job?.id, queue: QUEUES.webhooks, err: err.message }, 'job failed'));
  worker.on('error', (err) => opts.log.error({ err: err.message }, 'worker error'));
  return {
    async close() {
      await worker.close();
      connection.disconnect();
    },
  };
}
