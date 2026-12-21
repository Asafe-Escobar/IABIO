import { Queue, type JobsOptions } from 'bullmq';
import { Redis } from 'ioredis';

export interface PublishOptions {
  /** Deterministic id → BullMQ ignores duplicates (webhook idempotency). Must not contain ':'. */
  jobId?: string;
  delayMs?: number;
  /** Set by the outbox relay: its transaction, for publishers that also write (gateway relay). */
  tx?: import('@crm/db').DbOrTx;
}

/** What the API needs from the queue layer. BullMQ in production, a recorder in tests. */
export interface JobPublisher {
  publish(queue: string, name: string, data: unknown, opts?: PublishOptions): Promise<{ jobId: string }>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 2_000 },
  removeOnComplete: { age: 24 * 3600, count: 10_000 },
  removeOnFail: { age: 7 * 24 * 3600 },
};

export const safeJobId = (...parts: string[]) => parts.map((p) => p.replace(/[^A-Za-z0-9_.-]/g, '_')).join('__');

export function createBullPublisher(redisUrl: string, onError?: (err: Error) => void): JobPublisher {
  const connection = new Redis(redisUrl, { maxRetriesPerRequest: null, lazyConnect: true });
  // BullMQ re-emits Redis errors on its Queue objects; without a listener an `error` event
  // would throw and kill the process on a Redis blip.
  const report = (err: Error) => onError?.(err);
  connection.on('error', report);
  const queues = new Map<string, Queue>();
  const get = (name: string) => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(name, { connection, defaultJobOptions: DEFAULT_JOB_OPTIONS });
      q.on('error', report);
      queues.set(name, q);
    }
    return q;
  };

  return {
    async publish(queue, name, data, opts = {}) {
      const job = await get(queue).add(name, data, {
        ...(opts.jobId ? { jobId: opts.jobId } : {}),
        ...(opts.delayMs ? { delay: opts.delayMs } : {}),
      });
      return { jobId: job.id ?? opts.jobId ?? '' };
    },
    async ping() {
      try {
        return (await connection.ping()) === 'PONG';
      } catch {
        return false;
      }
    },
    async close() {
      await Promise.all([...queues.values()].map((q) => q.close()));
      connection.disconnect();
    },
  };
}

export interface RecordedJob {
  queue: string;
  name: string;
  data: unknown;
  opts: PublishOptions;
}

/** In-memory publisher for tests: records jobs and dedups by jobId like BullMQ does. */
export function createMemoryPublisher(): JobPublisher & { jobs: RecordedJob[] } {
  const jobs: RecordedJob[] = [];
  let seq = 0;
  return {
    jobs,
    async publish(queue, name, data, opts = {}) {
      if (opts.jobId && jobs.some((j) => j.queue === queue && j.opts.jobId === opts.jobId)) return { jobId: opts.jobId };
      jobs.push({ queue, name, data, opts });
      return { jobId: opts.jobId ?? String(++seq) };
    },
    async ping() {
      return true;
    },
    async close() {},
  };
}
