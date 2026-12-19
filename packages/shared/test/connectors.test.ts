import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FAST_MODEL,
  DEFAULT_MAIN_MODEL,
  INTEGRATION_CONFIG_SCHEMAS,
  INTEGRATION_PROVIDERS,
  INTEGRATION_SECRET_KEYS,
  MCP_TOOL_MODES,
  anthropicConfigSchema,
  integrationSecretsSchema,
  mcpServerUrlSchema,
} from '../src/connectors.js';

describe('connectors', () => {
  it('every provider has a config schema and secret keys', () => {
    for (const p of INTEGRATION_PROVIDERS) {
      expect(INTEGRATION_CONFIG_SCHEMAS[p]).toBeDefined();
      expect(INTEGRATION_SECRET_KEYS[p].length).toBeGreaterThan(0);
      expect(INTEGRATION_CONFIG_SCHEMAS[p].safeParse({}).success).toBe(true);
    }
    expect(MCP_TOOL_MODES).toEqual(['read', 'action']);
  });

  it('anthropic defaults and Claude-only models', () => {
    expect(anthropicConfigSchema.parse({})).toEqual({
      keySource: 'platform',
      mainModel: DEFAULT_MAIN_MODEL,
      fastModel: DEFAULT_FAST_MODEL,
      effort: 'low',
      monthlySpendLimitUsd: null,
    });
    expect(anthropicConfigSchema.safeParse({ mainModel: 'gpt-4o' }).success).toBe(false);
    expect(anthropicConfigSchema.safeParse({ monthlySpendLimitUsd: -5 }).success).toBe(false);
  });

  it('secrets: only known keys', () => {
    expect(integrationSecretsSchema('meta').safeParse({ appSecret: 'x' }).success).toBe(true);
    expect(integrationSecretsSchema('meta').safeParse({ password: 'x' }).success).toBe(false);
    expect(integrationSecretsSchema('anthropic').safeParse({ apiKey: '' }).success).toBe(false);
  });

  it('MCP servers must be public HTTPS', () => {
    expect(mcpServerUrlSchema.safeParse('https://mcp.example.com/mcp').success).toBe(true);
    for (const u of [
      'http://mcp.example.com',
      'https://localhost:8080',
      'https://127.0.0.1/mcp',
      'https://10.0.0.5',
      'https://192.168.1.10',
      'https://172.20.0.1',
      'https://169.254.169.254/latest',
      'https://[::1]/',
      'https://erp.internal',
      'not a url',
    ]) {
      expect(mcpServerUrlSchema.safeParse(u).success, u).toBe(false);
    }
  });
});
