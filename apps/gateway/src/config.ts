import { parseEncryptionKey, type EncryptionKey } from '@crm/shared';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.string().default('info'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://127.0.0.1:6379'),
  API_URL: z.url().default('http://127.0.0.1:3001'),
  INTERNAL_API_TOKEN: z.string().min(16),
  /** Token for the gateway's own routes (internal network only). */
  GATEWAY_TOKEN: z.string().min(32),
  GATEWAY_HOST: z.string().default('0.0.0.0'),
  GATEWAY_PORT: z.coerce.number().int().default(3002),
  SESSION_ENCRYPTION_KEY: z.string().min(1),
});

export type GatewayConfig = z.infer<typeof schema> & { sessionKeys: EncryptionKey[] };

/** Fails fast on a missing/invalid env (session key included). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const c = schema.parse(env);
  return { ...c, sessionKeys: [parseEncryptionKey(c.SESSION_ENCRYPTION_KEY, 'SESSION_ENCRYPTION_KEY')] };
}
