import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  /** Base URL of apps/api (the worker only talks to /internal). */
  API_URL: z.url().default('http://127.0.0.1:3000'),
  INTERNAL_API_TOKEN: z.string().min(16),
  /** Default provider when the tenant has not chosen one. */
  AI_PROVIDER: z.enum(['openai', 'anthropic']).default('openai'),
  /** Platform OpenAI key (dev fallback); also used for embeddings (text-embedding-3-small, 1024 dims). */
  OPENAI_API_KEY: z.string().min(1).optional(),
  /** Wait for the lead to finish typing before answering (ms). */
  AGENT_DEBOUNCE_MS: z.coerce.number().int().min(0).max(60_000).optional(),
  AGENT_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  LOG_LEVEL: z.string().default('info'),
});
export type WorkerConfig = z.infer<typeof schema>;

/** The Anthropic SDK reads its own credentials (ANTHROPIC_API_KEY or an `ant auth login` profile). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  return schema.parse(env);
}
