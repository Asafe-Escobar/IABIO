import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { PIPELINE_STAGES, USER_ROLES } from '@crm/shared';
import * as schema from '../src/schema/index.js';

const tables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => v instanceof PgTable);
const byName = new Map(tables.map((t) => [getTableConfig(t).name, t]));

const SECTION_8_TABLES = [
  'tenants',
  'users',
  'whatsapp_instances',
  'gateway_webhook_events',
  'contacts',
  'opportunities',
  'attributions',
  'conversations',
  'messages',
  'qualifications',
  'agent_runs',
  'handoffs',
  'followups',
  'knowledge_docs',
  'knowledge_chunks',
  'conversion_events',
  'access_logs',
  'lead_touches',
  'outbox_events',
  'data_subject_requests',
];

/** Platform tables: not tenant-scoped (audit_log has a nullable tenant_id). */
const PLATFORM_TABLES = new Set(['platform_admins', 'audit_log']);

describe('schema conventions', () => {
  it('has every table of AGENTS.md section 8', () => {
    for (const name of SECTION_8_TABLES) expect(byName.has(name), name).toBe(true);
  });

  it.each(tables.map((t) => [getTableConfig(t).name, t] as const))('%s has id/tenant_id/created_at/updated_at', (name, table) => {
    const cols = new Map(getTableConfig(table).columns.map((c) => [c.name, c]));
    const id = cols.get('id');
    expect(id?.getSQLType()).toBe('uuid');
    expect(id?.primary).toBe(true);
    expect(cols.get('created_at')?.notNull).toBe(true);
    expect(cols.get('updated_at')?.notNull).toBe(true);
    if (name !== 'tenants' && !PLATFORM_TABLES.has(name)) {
      expect(cols.get('tenant_id')?.getSQLType()).toBe('uuid');
      expect(cols.get('tenant_id')?.notNull).toBe(true);
    }
  });

  it('every tenant-scoped table references tenants', () => {
    for (const table of tables) {
      const cfg = getTableConfig(table);
      if (cfg.name === 'tenants' || cfg.name === 'platform_admins') continue;
      const refsTenants = cfg.foreignKeys.some((fk) => {
        const ref = fk.reference();
        return getTableConfig(ref.foreignTable).name === 'tenants' && ref.columns[0]?.name === 'tenant_id';
      });
      expect(refsTenants, cfg.name).toBe(true);
    }
  });

  it('child → parent foreign keys are composite with tenant_id', () => {
    for (const table of tables) {
      const cfg = getTableConfig(table);
      for (const fk of cfg.foreignKeys) {
        const ref = fk.reference();
        const parentName = getTableConfig(ref.foreignTable).name;
        if (parentName === 'tenants' || PLATFORM_TABLES.has(parentName)) continue;
        expect(ref.columns.map((c) => c.name)[0], `${cfg.name} → ${getTableConfig(ref.foreignTable).name}`).toBe('tenant_id');
        const target = ref.foreignColumns.map((c) => c.name);
        expect(target[0]).toBe('tenant_id');
        // The referenced columns are exactly a unique constraint of the parent.
        const parent = getTableConfig(ref.foreignTable);
        const uniques = parent.uniqueConstraints.map((u) => u.columns.map((c) => c.name).join(','));
        expect(uniques, `${cfg.name} → ${parent.name}(${target.join(',')})`).toContain(target.join(','));
      }
    }
  });

  it('contacts.phone_e164 is unique per tenant', () => {
    const idx = getTableConfig(schema.contacts).indexes.find((i) => i.config.name === 'contacts_tenant_phone_key');
    expect(idx?.config.unique).toBe(true);
    expect(idx?.config.columns.map((c) => ('name' in c ? c.name : ''))).toEqual(['tenant_id', 'phone_e164']);
  });

  it('knowledge_chunks.embedding is a pgvector column', () => {
    const col = getTableConfig(schema.knowledgeChunks).columns.find((c) => c.name === 'embedding');
    expect(col?.getSQLType()).toBe(`vector(${schema.EMBEDDING_DIMENSIONS})`);
  });

  it('pg enums mirror shared enums', () => {
    expect(schema.pipelineStageEnum.enumValues).toEqual([...PIPELINE_STAGES]);
    expect(schema.userRoleEnum.enumValues).toEqual([...USER_ROLES]);
  });
});
