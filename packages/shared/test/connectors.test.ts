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
  openaiConfigSchema,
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

  it('anthropic defaults, any model id and an optional custom API base URL', () => {
    expect(anthropicConfigSchema.parse({})).toEqual({
      keySource: 'platform',
      mainModel: DEFAULT_MAIN_MODEL,
      fastModel: DEFAULT_FAST_MODEL,
      effort: 'low',
      monthlySpendLimitUsd: null,
    });
    // No vendor lock: any model id the configured endpoint accepts.
    expect(anthropicConfigSchema.parse({ mainModel: 'gpt-4o', fastModel: 'openrouter/x' })).toMatchObject({ mainModel: 'gpt-4o', fastModel: 'openrouter/x' });
    // Custom OpenAI-/Anthropic-compatible endpoint (trailing slash removed), own key only.
    expect(openaiConfigSchema.parse({ keySource: 'own', mainModel: 'llama3.1:8b', baseUrl: 'https://openrouter.ai/api/v1/' })).toMatchObject({
      mainModel: 'llama3.1:8b',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    expect(anthropicConfigSchema.parse({ baseUrl: null }).baseUrl).toBeNull();
    expect(openaiConfigSchema.parse({ baseUrl: null }).baseUrl).toBeNull();
    expect(anthropicConfigSchema.safeParse({ mainModel: '   ' }).success).toBe(false);
    expect(anthropicConfigSchema.safeParse({ baseUrl: 'ftp://example.com' }).success).toBe(false);
  });

  it('baseUrl: own key only; public HTTPS without credentials, query, fragment or internal host', () => {
    const own = (baseUrl: string) => openaiConfigSchema.safeParse({ keySource: 'own', baseUrl }).success;
    expect(own('https://api.groq.com/openai/v1')).toBe(true);
    expect(openaiConfigSchema.safeParse({ baseUrl: 'https://api.groq.com/openai/v1' }).success).toBe(false);
    expect(anthropicConfigSchema.safeParse({ keySource: 'platform', baseUrl: 'https://proxy.example.com' }).success).toBe(false);
    for (const bad of [
      'http://api.example.com/v1',
      'https://user:pass@api.example.com/v1',
      'https://api.example.com/v1?x=1',
      'https://api.example.com/v1#f',
      'https://localhost:11434/v1',
      'https://127.0.0.1/v1',
      'https://2130706433/v1',
      'https://10.0.0.5/v1',
      'https://169.254.169.254/latest',
      'https://[::1]/v1',
      'https://[fd00::1]/v1',
      'https://ollama.internal/v1',
      'https://gpu.local/v1',
      'https://intranet/v1',
    ]) {
      expect(own(bad), bad).toBe(false);
    }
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

describe('isPublicIpAddress', () => {
  it('accepts global unicast only', async () => {
    const { isPublicIpAddress } = await import('../src/connectors.js');
    for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '[2001:4860:4860::8888]']) expect(isPublicIpAddress(ip), ip).toBe(true);
    for (const ip of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '100.127.255.255', '127.0.0.1', '169.254.169.254', '172.31.0.1', '192.0.0.8',
      '192.0.2.1', '192.168.0.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '240.0.0.1',
      '255.255.255.255', '::', '::1', '[::1]', '::ffff:127.0.0.1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1',
      '2001:db8::1', '2001::1', '2002:7f00:1::', '64:ff9b::7f00:1', 'not-an-ip',
    ]) {
      expect(isPublicIpAddress(ip), ip).toBe(false);
    }
  });

  it('URL schema: public IPs and dotted public names pass; private names fail', () => {
    expect(mcpServerUrlSchema.safeParse('https://8.8.8.8/mcp').success).toBe(true);
    expect(mcpServerUrlSchema.safeParse('https://[2606:4700:4700::1111]/mcp').success).toBe(true);
    for (const u of ['https://intranet/mcp', 'https://erp.corp', 'https://foo.localhost', 'https://x.home.arpa', 'https://localhost./']) {
      expect(mcpServerUrlSchema.safeParse(u).success, u).toBe(false);
    }
  });
});
