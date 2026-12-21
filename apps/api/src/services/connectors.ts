/**
 * Connectors (docs/onboarding-and-connectors.md 2): per-tenant integrations with
 * encrypted secrets and MCP servers/tools.
 *
 * Secrets: stored only as AES-256-GCM envelopes (`@crm/shared` crypto, AAD bound
 * to tenant + provider / `mcp:<serverId>`). Nothing here returns a secret to the
 * panel: views carry `last4` (null for short secrets) and the change date. Every
 * change and every test writes `access_logs` in the same transaction. Test errors
 * are our own messages, scrubbed of secret values before they are stored.
 */
import { aiProviderOf, handoffTriggersOf, type AiProvider } from './onboarding.js';
import { randomUUID } from 'node:crypto';
import {
  agentRuns,
  and,
  eq,
  inArray,
  mcpServers,
  mcpServerTools,
  sql,
  tenantIntegrations,
  tenants,
  type DbOrTx,
} from '@crm/db';
import {
  decryptSecret,
  decryptSecrets,
  encryptSecret,
  encryptSecrets,
  INTEGRATION_CONFIG_SCHEMAS,
  INTEGRATION_GROUPS,
  INTEGRATION_PROVIDERS,
  INTEGRATION_SECRET_KEYS,
  integrationAad,
  secretLast4,
  type EncryptionKey,
  type IntegrationProvider,
  type McpToolMode,
  type SecretHints,
} from '@crm/shared';
import { z } from 'zod';
import { AppError, conflict, notFound } from '../errors.js';
import { scrubSecrets, type ConnectionResult, type ConnectionTester } from '../lib/connection-tests.js';
import type { McpClient, McpToolInfo } from '../lib/mcp-client.js';
import { SafeHttpError } from '../lib/safe-http.js';
import { PG, pgErrorCode } from '../lib/pg-errors.js';
import { rowsOf } from '../lib/db-rows.js';
import { logAccess, type AccessClient } from './access-logs.js';
import type { ServiceCtx } from './context.js';

/**
 * Stored AI connector config. Configs saved before the base URL rules (https to a public host,
 * only with the tenant's own key) keep working without their base URL, never with it.
 */
function aiConfigOf<P extends 'openai' | 'anthropic'>(provider: P, raw: unknown) {
  const schema = INTEGRATION_CONFIG_SCHEMAS[provider];
  const r = schema.safeParse(raw ?? {});
  if (r.success) return r.data;
  const { baseUrl: _invalid, ...rest } = (raw ?? {}) as Record<string, unknown>;
  return schema.parse(rest);
}

export interface ConnectorDeps {
  keys: EncryptionKey[];
  tester: ConnectionTester;
  mcp: McpClient;
  platform: { anthropicApiKey?: string | undefined; openaiApiKey?: string | undefined; metaGraphVersion: string };
  /** Env AI_PROVIDER: provider of tenants that did not choose one. */
  defaultAiProvider?: AiProvider | undefined;
}

type IntegrationRow = typeof tenantIntegrations.$inferSelect;
type McpServerRow = typeof mcpServers.$inferSelect;
type McpToolRow = typeof mcpServerTools.$inferSelect;

const mcpAad = (tenantId: string, serverId: string) => integrationAad(tenantId, `mcp:${serverId}`);

function validationError(err: z.ZodError, prefix: string): AppError {
  // Paths and messages only: never the received values (they may be secrets).
  return new AppError(
    'VALIDATION_ERROR',
    'Dados inválidos',
    err.issues.map((i) => ({ path: [prefix, ...i.path.map(String)].join('.'), message: i.message })),
  );
}

// ---------------------------------------------------------------------------
// integrations
// ---------------------------------------------------------------------------
export function integrationView(provider: IntegrationProvider, row: IntegrationRow | undefined) {
  const hints: SecretHints = row?.secretHints ?? {};
  const config = row ? row.config : INTEGRATION_CONFIG_SCHEMAS[provider].parse({});
  return {
    provider,
    group: INTEGRATION_GROUPS[provider],
    configured: !!row,
    enabled: row?.enabled ?? false,
    config: config as Record<string, unknown>,
    secrets: (INTEGRATION_SECRET_KEYS[provider] as readonly string[]).map((key) => ({
      key,
      set: !!hints[key],
      last4: hints[key]?.last4 ?? null,
      updatedAt: hints[key]?.updatedAt ?? null,
    })),
    lastTestStatus: row?.lastTestStatus ?? 'untested',
    lastTestedAt: row?.lastTestedAt ?? null,
    lastTestError: row?.lastTestError ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function listIntegrations(db: DbOrTx, tenantId: string) {
  const rows = await db.select().from(tenantIntegrations).where(eq(tenantIntegrations.tenantId, tenantId));
  return INTEGRATION_PROVIDERS.map((p) => integrationView(p, rows.find((r) => r.provider === p)));
}

async function integrationRow(db: DbOrTx, tenantId: string, provider: IntegrationProvider, lock = false) {
  const q = db
    .select()
    .from(tenantIntegrations)
    .where(and(eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.provider, provider)));
  const [row] = lock ? await q.for('update') : await q;
  return row;
}

/** Transcription connector of the tenant: provider/language from config, apiKey from encrypted secrets (null = not configured). */
export async function getTranscriptionConfig(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string) {
  const row = await integrationRow(ctx.db, tenantId, 'transcription');
  if (!row || !row.enabled) return { provider: 'deepgram' as const, language: 'pt-BR', apiKey: null };
  const config = INTEGRATION_CONFIG_SCHEMAS.transcription.parse(row.config ?? {});
  const secrets = readSecrets(row, deps.keys);
  return { provider: config.provider, language: config.language, apiKey: secrets.apiKey ?? null };
}

/** OpenAI key for a tenant: its own (connector enabled, keySource own), else the platform's. */
export async function openaiKeyFor(db: DbOrTx, keys: EncryptionKey[], tenantId: string, platformKey: string | undefined): Promise<string | undefined> {
  const row = await integrationRow(db, tenantId, 'openai');
  if (row?.enabled && aiConfigOf('openai', row.config).keySource === 'own') return readSecrets(row, keys).apiKey ?? platformKey;
  return platformKey;
}

function readSecrets(row: IntegrationRow | undefined, keys: EncryptionKey[]): Record<string, string> {
  if (!row?.secretsCiphertext) return {};
  try {
    return decryptSecrets(row.secretsCiphertext, integrationAad(row.tenantId, row.provider), keys);
  } catch {
    throw new AppError('INTERNAL_ERROR', 'Não foi possível ler as credenciais guardadas deste conector');
  }
}

export interface IntegrationInput {
  enabled?: boolean | undefined;
  config?: Record<string, unknown> | undefined;
  /** Secret name → new value, or null to remove it. Missing names keep their value. */
  secrets?: Record<string, string | null> | undefined;
}

export async function saveIntegration(
  ctx: ServiceCtx,
  deps: ConnectorDeps,
  tenantId: string,
  provider: IntegrationProvider,
  input: IntegrationInput,
  client: AccessClient,
) {
  const allowed = INTEGRATION_SECRET_KEYS[provider] as readonly string[];
  const unknown = Object.keys(input.secrets ?? {}).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    throw new AppError('VALIDATION_ERROR', 'Credencial desconhecida para este conector', unknown.map((k) => ({ path: `secrets.${k}`, message: 'unknown secret' })));
  }
  return ctx.db.transaction(async (tx) => {
    const row = await integrationRow(tx, tenantId, provider, true);
    const parsed = INTEGRATION_CONFIG_SCHEMAS[provider].safeParse({ ...(row?.config ?? {}), ...(input.config ?? {}) });
    if (!parsed.success) throw validationError(parsed.error, 'config');
    const config = parsed.data as Record<string, unknown>;

    const secrets = readSecrets(row, deps.keys);
    const hints: SecretHints = { ...(row?.secretHints ?? {}) };
    const now = new Date().toISOString();
    let secretsChanged = false;
    for (const [key, value] of Object.entries(input.secrets ?? {})) {
      if (value === null) {
        if (key in secrets) secretsChanged = true;
        delete secrets[key];
        delete hints[key];
      } else {
        const v = value.trim();
        if (!v) throw new AppError('VALIDATION_ERROR', 'Credencial vazia', [{ path: `secrets.${key}`, message: 'empty' }]);
        if (secrets[key] !== v) secretsChanged = true;
        secrets[key] = v;
        hints[key] = { last4: secretLast4(v), updatedAt: now };
      }
    }
    if ((provider === 'anthropic' || provider === 'openai') && (config as { keySource?: string }).keySource === 'own' && !secrets.apiKey) {
      const name = provider === 'openai' ? 'OpenAI' : 'Anthropic';
      throw new AppError('VALIDATION_ERROR', `Chave própria escolhida: informe a chave da ${name}`, [{ path: 'secrets.apiKey', message: 'required' }]);
    }
    const hasSecrets = Object.keys(secrets).length > 0;
    const ciphertext = hasSecrets ? encryptSecrets(secrets, integrationAad(tenantId, provider), deps.keys) : null;
    const configChanged = JSON.stringify(row?.config ?? null) !== JSON.stringify(config);
    // A new credential or setting invalidates the last test result.
    const resetTest = !row || secretsChanged || configChanged;
    const values = {
      enabled: input.enabled ?? row?.enabled ?? true,
      config,
      secretsCiphertext: ciphertext,
      secretHints: hasSecrets ? hints : {},
      updatedBy: client.userId,
      updatedAt: sql`now()`,
      ...(resetTest ? { lastTestStatus: 'untested' as const, lastTestedAt: null, lastTestError: null } : {}),
    };
    const [saved] = row
      ? await tx.update(tenantIntegrations).set(values).where(eq(tenantIntegrations.id, row.id)).returning()
      : await tx.insert(tenantIntegrations).values({ tenantId, provider, ...values }).returning();
    if (!saved) throw new AppError('INTERNAL_ERROR', 'integration save failed');
    await logAccess(tx, tenantId, client, 'update', 'integration', saved.id);
    return integrationView(provider, saved);
  });
}

export async function deleteIntegration(ctx: ServiceCtx, tenantId: string, provider: IntegrationProvider, client: AccessClient) {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .delete(tenantIntegrations)
      .where(and(eq(tenantIntegrations.tenantId, tenantId), eq(tenantIntegrations.provider, provider)))
      .returning({ id: tenantIntegrations.id });
    if (!row) throw notFound('Conector');
    await logAccess(tx, tenantId, client, 'delete', 'integration', row.id);
  });
}

export async function testIntegration(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string, provider: IntegrationProvider, client: AccessClient) {
  const row = await integrationRow(ctx.db, tenantId, provider);
  if (!row) throw notFound('Conector');
  const secrets = readSecrets(row, deps.keys);
  const related: Partial<Record<IntegrationProvider, Record<string, string>>> = {};
  if (provider === 'google_calendar') related.google_ads = readSecrets(await integrationRow(ctx.db, tenantId, 'google_ads'), deps.keys);
  let result: ConnectionResult;
  try {
    result = await deps.tester({ provider, config: row.config, secrets, platform: deps.platform, related });
  } catch {
    result = { ok: false, error: 'Erro inesperado ao testar a conexão' };
  }
  const allSecrets = [...Object.values(secrets), ...Object.values(related.google_ads ?? {}), deps.platform.anthropicApiKey ?? '', deps.platform.openaiApiKey ?? ''];
  const error = result.ok ? null : scrubSecrets(result.error, allSecrets);
  return ctx.db.transaction(async (tx) => {
    const [saved] = await tx
      .update(tenantIntegrations)
      .set({ lastTestStatus: result.ok ? 'ok' : 'error', lastTestedAt: sql`now()`, lastTestError: error, updatedAt: sql`now()` })
      .where(eq(tenantIntegrations.id, row.id))
      .returning();
    await logAccess(tx, tenantId, client, 'update', 'integration', row.id);
    return integrationView(provider, saved ?? row);
  });
}

// ---------------------------------------------------------------------------
// MCP servers
// ---------------------------------------------------------------------------
function toolView(t: McpToolRow) {
  return {
    id: t.id,
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema ?? null,
    mode: t.mode,
    enabled: t.enabled,
    available: t.available,
    enabledAt: t.enabledAt,
    discoveredAt: t.discoveredAt,
  };
}

function serverView(s: McpServerRow, tools: McpToolRow[]) {
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    description: s.description,
    enabled: s.enabled,
    token: { set: !!s.tokenCiphertext, last4: s.tokenLast4, updatedAt: s.tokenUpdatedAt },
    lastTestStatus: s.lastTestStatus,
    lastTestedAt: s.lastTestedAt,
    lastTestError: s.lastTestError,
    lastDiscoveredAt: s.lastDiscoveredAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    tools: tools.filter((t) => t.serverId === s.id).sort((a, b) => a.name.localeCompare(b.name)).map(toolView),
  };
}
export type McpServerView = ReturnType<typeof serverView>;

export async function listMcpServers(db: DbOrTx, tenantId: string) {
  const [servers, tools] = await Promise.all([
    db.select().from(mcpServers).where(eq(mcpServers.tenantId, tenantId)).orderBy(mcpServers.name),
    db.select().from(mcpServerTools).where(eq(mcpServerTools.tenantId, tenantId)),
  ]);
  return servers.map((s) => serverView(s, tools));
}

async function loadServer(db: DbOrTx, tenantId: string, id: string, lock = false) {
  const q = db.select().from(mcpServers).where(and(eq(mcpServers.tenantId, tenantId), eq(mcpServers.id, id)));
  const [row] = lock ? await q.for('update') : await q;
  if (!row) throw notFound('Servidor MCP');
  return row;
}

async function serverWithTools(db: DbOrTx, tenantId: string, id: string) {
  const s = await loadServer(db, tenantId, id);
  const tools = await db.select().from(mcpServerTools).where(and(eq(mcpServerTools.tenantId, tenantId), eq(mcpServerTools.serverId, id)));
  return serverView(s, tools);
}

function tokenColumns(tenantId: string, serverId: string, token: string | null, keys: EncryptionKey[]) {
  if (token === null) return { tokenCiphertext: null, tokenLast4: null, tokenUpdatedAt: null };
  const v = token.trim();
  if (!v) throw new AppError('VALIDATION_ERROR', 'Token vazio', [{ path: 'token', message: 'empty' }]);
  return { tokenCiphertext: encryptSecret(v, mcpAad(tenantId, serverId), keys), tokenLast4: secretLast4(v), tokenUpdatedAt: sql`now()` };
}

function mapMcpWriteError(err: unknown): never {
  if (pgErrorCode(err) === PG.uniqueViolation) throw conflict('Já existe um servidor MCP com esse nome');
  throw err;
}

export interface McpServerInput {
  name: string;
  url: string;
  description?: string | null | undefined;
  token?: string | null | undefined;
}

export async function createMcpServer(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string, input: McpServerInput, client: AccessClient) {
  const id = randomUUID();
  try {
    return await ctx.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(mcpServers)
        .values({
          id,
          tenantId,
          name: input.name.trim(),
          url: input.url,
          description: input.description?.trim() || null,
          enabled: false,
          createdBy: client.userId,
          ...(input.token ? tokenColumns(tenantId, id, input.token, deps.keys) : {}),
        })
        .returning();
      if (!row) throw new AppError('INTERNAL_ERROR', 'mcp server insert failed');
      await logAccess(tx, tenantId, client, 'update', 'mcp_server', id);
      return serverView(row, []);
    });
  } catch (err) {
    mapMcpWriteError(err);
  }
}

export interface McpServerPatch {
  name?: string | undefined;
  url?: string | undefined;
  description?: string | null | undefined;
  /** New token, or null to remove it. */
  token?: string | null | undefined;
  enabled?: boolean | undefined;
}

export async function updateMcpServer(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string, id: string, patch: McpServerPatch, client: AccessClient) {
  try {
    return await ctx.db.transaction(async (tx) => {
      const cur = await loadServer(tx, tenantId, id, true);
      const urlChanged = patch.url !== undefined && patch.url !== cur.url;
      const tokenChanged = patch.token !== undefined;
      await tx
        .update(mcpServers)
        .set({
          ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
          ...(patch.url !== undefined ? { url: patch.url } : {}),
          ...(patch.description !== undefined ? { description: patch.description?.trim() || null } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(tokenChanged ? tokenColumns(tenantId, id, patch.token ?? null, deps.keys) : {}),
          ...(urlChanged || tokenChanged ? { lastTestStatus: 'untested' as const, lastTestedAt: null, lastTestError: null } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(mcpServers.id, id));
      if (urlChanged) {
        // Another URL may be another server: its tools must be discovered and enabled again.
        await tx
          .update(mcpServerTools)
          .set({ enabled: false, available: false, enabledBy: null, enabledAt: null, updatedAt: sql`now()` })
          .where(and(eq(mcpServerTools.tenantId, tenantId), eq(mcpServerTools.serverId, id)));
      }
      await logAccess(tx, tenantId, client, 'update', 'mcp_server', id);
      return serverWithTools(tx, tenantId, id);
    });
  } catch (err) {
    mapMcpWriteError(err);
  }
}

export async function deleteMcpServer(ctx: ServiceCtx, tenantId: string, id: string, client: AccessClient) {
  await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .delete(mcpServers)
      .where(and(eq(mcpServers.tenantId, tenantId), eq(mcpServers.id, id)))
      .returning({ id: mcpServers.id });
    if (!row) throw notFound('Servidor MCP');
    await logAccess(tx, tenantId, client, 'delete', 'mcp_server', id);
  });
}

function serverToken(s: McpServerRow, keys: EncryptionKey[]): string | null {
  if (!s.tokenCiphertext) return null;
  try {
    return decryptSecret(s.tokenCiphertext, mcpAad(s.tenantId, s.id), keys);
  } catch {
    throw new AppError('INTERNAL_ERROR', 'Não foi possível ler o token guardado deste servidor');
  }
}

async function fetchTools(deps: ConnectorDeps, s: McpServerRow): Promise<{ ok: true; tools: McpToolInfo[] } | { ok: false; error: string }> {
  const token = serverToken(s, deps.keys);
  try {
    return { ok: true, tools: await deps.mcp.listTools(s.url, token) };
  } catch (err) {
    const msg = err instanceof SafeHttpError ? err.message : 'Falha ao falar com o servidor MCP';
    return { ok: false, error: scrubSecrets(msg, token ? [token] : []) };
  }
}

async function recordServerTest(tx: DbOrTx, s: McpServerRow, result: { ok: boolean; error?: string }, discovered: boolean) {
  await tx
    .update(mcpServers)
    .set({
      lastTestStatus: result.ok ? 'ok' : 'error',
      lastTestedAt: sql`now()`,
      lastTestError: result.ok ? null : (result.error ?? 'erro'),
      ...(discovered ? { lastDiscoveredAt: sql`now()` } : {}),
      updatedAt: sql`now()`,
    })
    .where(eq(mcpServers.id, s.id));
}

/** Connects (initialize + tools/list) and records the result; tools are not changed. */
export async function testMcpServer(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string, id: string, client: AccessClient) {
  const s = await loadServer(ctx.db, tenantId, id);
  const r = await fetchTools(deps, s);
  return ctx.db.transaction(async (tx) => {
    await recordServerTest(tx, s, r.ok ? { ok: true } : r, false);
    await logAccess(tx, tenantId, client, 'update', 'mcp_server', id);
    return serverWithTools(tx, tenantId, id);
  });
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Lists the server's tools and syncs `mcp_server_tools`: new tools start disabled
 * in `action` mode; a tool whose description or schema changed is disabled again
 * (the admin re-reviews it); tools no longer listed become unavailable and off.
 */
export async function discoverMcpTools(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string, id: string, client: AccessClient) {
  const s = await loadServer(ctx.db, tenantId, id);
  const r = await fetchTools(deps, s);
  if (!r.ok) {
    await ctx.db.transaction(async (tx) => {
      await recordServerTest(tx, s, r, false);
      await logAccess(tx, tenantId, client, 'update', 'mcp_server', id);
    });
    throw new AppError('UNPROCESSABLE', `Não foi possível descobrir as ferramentas: ${r.error}`);
  }
  return ctx.db.transaction(async (tx) => {
    await loadServer(tx, tenantId, id, true);
    const existing = await tx.select().from(mcpServerTools).where(and(eq(mcpServerTools.tenantId, tenantId), eq(mcpServerTools.serverId, id)));
    const summary = { added: 0, changed: 0, removed: 0 };
    for (const t of r.tools) {
      const cur = existing.find((e) => e.name === t.name);
      if (!cur) {
        await tx.insert(mcpServerTools).values({ tenantId, serverId: id, name: t.name, description: t.description, inputSchema: t.inputSchema });
        summary.added++;
      } else if (!sameJson(cur.description, t.description) || !sameJson(cur.inputSchema, t.inputSchema)) {
        await tx
          .update(mcpServerTools)
          .set({
            description: t.description,
            inputSchema: t.inputSchema,
            available: true,
            enabled: false,
            enabledBy: null,
            enabledAt: null,
            discoveredAt: sql`now()`,
            updatedAt: sql`now()`,
          })
          .where(eq(mcpServerTools.id, cur.id));
        summary.changed++;
      } else if (!cur.available) {
        await tx.update(mcpServerTools).set({ available: true, discoveredAt: sql`now()`, updatedAt: sql`now()` }).where(eq(mcpServerTools.id, cur.id));
      }
    }
    const gone = existing.filter((e) => e.available && !r.tools.some((t) => t.name === e.name)).map((e) => e.id);
    if (gone.length) {
      await tx
        .update(mcpServerTools)
        .set({ available: false, enabled: false, enabledBy: null, enabledAt: null, updatedAt: sql`now()` })
        .where(inArray(mcpServerTools.id, gone));
      summary.removed = gone.length;
    }
    await recordServerTest(tx, s, { ok: true }, true);
    await logAccess(tx, tenantId, client, 'update', 'mcp_server', id);
    return { server: await serverWithTools(tx, tenantId, id), ...summary };
  });
}

export async function updateMcpTool(
  ctx: ServiceCtx,
  tenantId: string,
  serverId: string,
  toolId: string,
  patch: { enabled?: boolean | undefined; mode?: McpToolMode | undefined },
  client: AccessClient,
) {
  return ctx.db.transaction(async (tx) => {
    await loadServer(tx, tenantId, serverId, true);
    const [tool] = await tx
      .select()
      .from(mcpServerTools)
      .where(and(eq(mcpServerTools.tenantId, tenantId), eq(mcpServerTools.serverId, serverId), eq(mcpServerTools.id, toolId)))
      .for('update');
    if (!tool) throw notFound('Ferramenta');
    if (patch.enabled && !tool.available) throw conflict('Ferramenta indisponível no servidor: descubra as ferramentas de novo');
    const enabling = patch.enabled === true && !tool.enabled;
    const disabling = patch.enabled === false;
    await tx
      .update(mcpServerTools)
      .set({
        ...(patch.mode ? { mode: patch.mode } : {}),
        ...(enabling ? { enabled: true, enabledBy: client.userId, enabledAt: sql`now()` } : {}),
        ...(disabling ? { enabled: false, enabledBy: null, enabledAt: null } : {}),
        updatedAt: sql`now()`,
      })
      .where(eq(mcpServerTools.id, toolId));
    await logAccess(tx, tenantId, client, 'update', 'mcp_server', serverId);
    return serverWithTools(tx, tenantId, serverId);
  });
}

// ---------------------------------------------------------------------------
// agent-worker settings (internal; carries decrypted secrets — never for the panel)
// ---------------------------------------------------------------------------
export async function getAgentSettings(ctx: ServiceCtx, deps: ConnectorDeps, tenantId: string) {
  const [tenant] = await ctx.db
    .select({ aiEnabled: tenants.aiEnabled, status: tenants.status, timezone: tenants.timezone, handoffThreshold: tenants.handoffThreshold, agentConfig: tenants.agentConfig })
    .from(tenants)
    .where(eq(tenants.id, tenantId));
  if (!tenant) throw notFound('Tenant');
  const [rows, servers, tools, [spend]] = await Promise.all([
    ctx.db
      .select()
      .from(tenantIntegrations)
      .where(and(eq(tenantIntegrations.tenantId, tenantId), inArray(tenantIntegrations.provider, ['anthropic', 'openai', 'voyage']))),
    ctx.db
      .select()
      .from(mcpServers)
      .where(and(eq(mcpServers.tenantId, tenantId), eq(mcpServers.enabled, true)))
      .orderBy(mcpServers.name),
    ctx.db
      .select()
      .from(mcpServerTools)
      .where(and(eq(mcpServerTools.tenantId, tenantId), eq(mcpServerTools.enabled, true), eq(mcpServerTools.available, true))),
    // Spend of the current calendar month in the tenant's time zone.
    ctx.db
      .select({ usd: sql<string>`coalesce(sum(${agentRuns.costUsd}), 0)` })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.tenantId, tenantId),
          sql`${agentRuns.createdAt} >= (date_trunc('month', now() at time zone ${tenant.timezone}) at time zone ${tenant.timezone})`,
        ),
      ),
  ]);
  const anthropicRow = rows.find((r) => r.provider === 'anthropic' && r.enabled);
  const openaiRow = rows.find((r) => r.provider === 'openai' && r.enabled);
  const voyageRow = rows.find((r) => r.provider === 'voyage' && r.enabled);
  const anthropic = aiConfigOf('anthropic', anthropicRow?.config);
  const anthropicSecrets = readSecrets(anthropicRow, deps.keys);
  const openai = aiConfigOf('openai', openaiRow?.config);
  const openaiSecrets = readSecrets(openaiRow, deps.keys);
  const voyage = voyageRow ? INTEGRATION_CONFIG_SCHEMAS.voyage.parse(voyageRow.config) : null;
  const provider = aiProviderOf(tenant.agentConfig) ?? deps.defaultAiProvider ?? 'openai';
  const monthSpendUsd = Number(spend?.usd ?? 0) + (await sandboxSpendThisMonth(ctx.db, tenantId));
  return {
    // Suspended institution: the agent stops.
    aiEnabled: tenant.aiEnabled && tenant.status === 'active',
    /** Provider of the agent's turns: the tenant's choice, else env AI_PROVIDER. */
    provider,
    /** Cap and spend of the month for the active provider (top level since the OpenAI switch). */
    monthlySpendLimitUsd: provider === 'openai' ? openai.monthlySpendLimitUsd : anthropic.monthlySpendLimitUsd,
    monthSpendUsd,
    openai: {
      keySource: openai.keySource,
      apiKey: openai.keySource === 'own' ? (openaiSecrets.apiKey ?? null) : null,
      mainModel: openai.mainModel,
      fastModel: openai.fastModel,
      // A custom endpoint only with the tenant's own key (never the platform key).
      baseUrl: openai.keySource === 'own' ? (openai.baseUrl ?? null) : null,
      effort: openai.effort,
    },
    handoffThreshold: tenant.handoffThreshold,
    /** Situations that trigger handoff_to_human besides the score (false = the agent must not hand off for it). */
    handoffTriggers: handoffTriggersOf(tenant.agentConfig),
    anthropic: {
      keySource: anthropic.keySource,
      apiKey: anthropic.keySource === 'own' ? (anthropicSecrets.apiKey ?? null) : null,
      mainModel: anthropic.mainModel,
      fastModel: anthropic.fastModel,
      baseUrl: anthropic.keySource === 'own' ? (anthropic.baseUrl ?? null) : null,
      effort: anthropic.effort,
      monthlySpendLimitUsd: anthropic.monthlySpendLimitUsd,
      monthSpendUsd,
    },
    voyage: voyage ? { apiKey: readSecrets(voyageRow, deps.keys).apiKey ?? null, model: voyage.model } : null,
    mcpServers: servers.map((s) => ({
      id: s.id,
      name: s.name,
      url: s.url,
      token: serverToken(s, deps.keys),
      description: s.description,
      tools: tools
        .filter((t) => t.serverId === s.id)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((t) => ({ name: t.name, mode: t.mode })),
    })),
  };
}

/**
 * Spend of "Testar o agente" / "Sugestão da IA" (no agent_run: there is no real turn), kept in
 * tenants.agent_config.sandboxSpend = { month: 'YYYY-MM' (tenant time zone), usd } so it counts
 * toward the monthly cap.
 */
const sandboxMonth = sql`to_char(now() at time zone tenants.timezone, 'YYYY-MM')`;

export async function sandboxSpendThisMonth(db: DbOrTx, tenantId: string): Promise<number> {
  const res = await db.execute(sql`
    select case when agent_config->'sandboxSpend'->>'month' = ${sandboxMonth}
                then (agent_config->'sandboxSpend'->>'usd')::numeric else 0 end as usd
    from tenants where id = ${tenantId}`);
  return Number(rowsOf<{ usd: string | number }>(res)[0]?.usd ?? 0);
}

export async function addSandboxSpend(db: DbOrTx, tenantId: string, usd: number) {
  if (!(usd > 0)) return;
  await db.execute(sql`
    update tenants set agent_config = jsonb_set(agent_config, '{sandboxSpend}', jsonb_build_object(
      'month', ${sandboxMonth},
      'usd', case when agent_config->'sandboxSpend'->>'month' = ${sandboxMonth}
                  then (agent_config->'sandboxSpend'->>'usd')::numeric else 0 end + ${usd}))
    where id = ${tenantId}`);
}
