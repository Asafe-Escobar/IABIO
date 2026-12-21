/**
 * agent-worker: consumes message.received (inbound-messages), runs debounced AI turns (agent-turns)
 * and post-turn memory extraction (memory). Sends only through the API's /internal routes.
 */
import { createLogger, installConnectionErrorGuards, QUEUES } from '@crm/shared';
import { DelayedError, Queue, Worker, type Job, type JobsOptions } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { tracerFromEnv } from '@crm/agent-core';
import { loadConfig } from './config.js';
import { CachedTenantRuntimes } from './runtime.js';
import { HttpAgentApi } from './http-api.js';
import {
  ConversationBusyError,
  handleAgentTurn,
  handleMemoryExtract,
  handleMessageReceived,
  handleOnboardingSubmitted,
  handleLearningMine,
  handleLearningScan,
  handleFollowup,
  handleRemindersScan,
  LEARNING_SCAN_JOB,
  OUTREACH_QUEUE,
  REMINDERS_SCAN_EVERY_MS,
  REMINDERS_SCAN_JOB,
  type ConversationLock,
  type JobDeps,
  type Scheduler,
} from './jobs.js';

/** Jobs carry phone numbers and message text: keep them briefly (LGPD, docs/contracts.md). */
const JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 3_000 },
  removeOnComplete: { age: 3600, count: 1000 },
  removeOnFail: { age: 24 * 3600 },
};

export function redisLock(redis: Redis): ConversationLock {
  return {
    async acquire(conversationId, ttlMs) {
      const token = randomUUID();
      const ok = await redis.set(`agent-lock:${conversationId}`, token, 'PX', ttlMs, 'NX');
      return ok === 'OK' ? token : null;
    },
    async release(conversationId, token) {
      // Delete only our own lock.
      await redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        `agent-lock:${conversationId}`,
        token,
      );
    },
  };
}

async function main() {
  const config = loadConfig();
  const log = createLogger('agent-worker', { level: config.LOG_LEVEL });
  // Redis/ioredis connection drops are transient; never let an escaped one kill the worker.
  installConnectionErrorGuards(log);
  const connection = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  connection.on('error', (err) => log.error({ err: err.message }, 'redis error'));
  const queues = new Map<string, Queue>();
  const queue = (name: string) => {
    let q = queues.get(name);
    if (!q) {
      q = new Queue(name, { connection, defaultJobOptions: JOB_OPTIONS });
      // BullMQ Workers and Queues emit `error` on connection failures; an unhandled
      // EventEmitter `error` would crash the process.
      q.on('error', (err) => log.error({ queue: name, err: err.message }, 'queue error'));
      queues.set(name, q);
    }
    return q;
  };
  const scheduler: Scheduler = {
    async schedule(name, jobName, data, opts) {
      await queue(name).add(jobName, data, { jobId: opts.jobId, ...(opts.delayMs ? { delay: opts.delayMs } : {}) });
    },
  };

  const api = new HttpAgentApi({ baseUrl: config.API_URL, token: config.INTERNAL_API_TOKEN });
  const deps: JobDeps = {
    api,
    runtimes: new CachedTenantRuntimes({
      api,
      defaultProvider: config.AI_PROVIDER,
      ...(config.OPENAI_API_KEY ? { platformOpenAIKey: config.OPENAI_API_KEY } : {}),
    }),
    scheduler,
    lock: redisLock(connection),
    log,
    ...((t) => (t ? { tracer: t } : {}))(tracerFromEnv(process.env)),
    ...(config.AGENT_DEBOUNCE_MS !== undefined ? { debounceMs: config.AGENT_DEBOUNCE_MS } : {}),
  };

  const turnWorker = new Worker(
    QUEUES.agent,
    async (job: Job, token?: string) => {
      try {
        return await handleAgentTurn(deps, job.data);
      } catch (err) {
        if (err instanceof ConversationBusyError && token) {
          await job.moveToDelayed(Date.now() + 3_000, token);
          throw new DelayedError();
        }
        throw err;
      }
    },
    { connection, concurrency: config.AGENT_CONCURRENCY },
  );
  const workers = [
    new Worker(QUEUES.inbound, (job) => handleMessageReceived(deps, job.data), { connection, concurrency: 16 }),
    turnWorker,
    new Worker(QUEUES.memory, (job) => handleMemoryExtract(deps, job.data), { connection, concurrency: 4 }),
    new Worker(QUEUES.onboarding, (job) => handleOnboardingSubmitted(deps, job.data), { connection, concurrency: 2 }),
    new Worker(OUTREACH_QUEUE, (job) => (job.name === REMINDERS_SCAN_JOB ? handleRemindersScan(deps) : handleFollowup(deps, job.data)), {
      connection,
      concurrency: 4,
    }),
    new Worker(QUEUES.learning, (job) => (job.name === LEARNING_SCAN_JOB ? handleLearningScan(deps) : handleLearningMine(deps, job.data)), {
      connection,
      concurrency: 2,
    }),
  ];
  // Daily at 03:00 (Sao Paulo): mine each tenant's previous day.
  await queue(OUTREACH_QUEUE).upsertJobScheduler(REMINDERS_SCAN_JOB, { every: REMINDERS_SCAN_EVERY_MS }, { name: REMINDERS_SCAN_JOB });
  await queue(QUEUES.learning).upsertJobScheduler(LEARNING_SCAN_JOB, { pattern: '0 3 * * *', tz: 'America/Sao_Paulo' }, { name: LEARNING_SCAN_JOB });
  for (const w of workers) {
    w.on('failed', (job, err) => log.error({ queue: w.name, jobId: job?.id, err: err.message }, 'job failed'));
    w.on('error', (err) => log.error({ queue: w.name, err: err.message }, 'worker error'));
  }
  log.info({ queues: workers.map((w) => w.name) }, 'agent-worker started');

  const shutdown = async () => {
    log.info('shutting down');
    await Promise.all(workers.map((w) => w.close()));
    await Promise.all([...queues.values()].map((q) => q.close()));
    connection.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
