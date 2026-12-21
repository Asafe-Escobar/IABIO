import { createFakeMailer } from '../../src/lib/mailer.js';
import os from 'node:os';
import path from 'node:path';
import { hashPassword, tenants, users } from '@crm/db';
import { createSeededTestDb, type TestDb } from '@crm/db/testing';
import type { UserRole } from '@crm/shared';
import { FakeEmbedder } from '@crm/agent-core';
import { buildApp, type App } from '../../src/app.js';
import type { ClinicalAiRunner, ClinicalAiRunnerInput } from '../../src/services/clinical-ai.js';
import type { ExamVisionInput, ExamVisionRunner } from '../../src/services/exam-vision.js';
import type { AudioTranscriptionInput, AudioTranscriptionRunner } from '../../src/services/audio-transcription.js';
import { createMemoryPublisher, type RecordedJob } from '../../src/lib/queue.js';
import { REALTIME_PAYLOADS, type RealtimeEvent } from '../../src/plugins/realtime.js';
import type { ServiceCtx } from '../../src/services/context.js';
import { testConfig } from './config.js';
import { createFakeGateway, type FakeGateway } from './gateway.js';
import { createPgTestDb } from './pg.js';

export interface TestUser {
  id: string;
  tenantId: string;
  role: UserRole;
  token: string;
  auth: { authorization: string };
}

export interface TestEnv {
  app: App;
  db: TestDb['db'];
  jobs: RecordedJob[];
  /** Fake WhatsApp gateway (sends land in gateway.sent). */
  gateway: FakeGateway;
  emitted: { tenantId: string; event: RealtimeEvent; payload: unknown }[];
  ctx: ServiceCtx;
  tenantId: string;
  admin: TestUser;
  /** Every call made to the fake clinical AI runner (system/user/output/tenantId). */
  clinicalAiCalls: ClinicalAiRunnerInput[];
  /** Every call made to the fake exam vision runner. */
  examVisionCalls: ExamVisionInput[];
  /** Every call made to the fake audio transcription runner. */
  audioTranscriptionCalls: AudioTranscriptionInput[];
  /** Fake mailer: every e-mail sent (links carry the tokens). */
  mailer: ReturnType<typeof createFakeMailer>;
  /** Creates a user (and optionally a new tenant) and returns it with a token. */
  user(role: UserRole, opts?: { tenantId?: string }): Promise<TestUser>;
  newTenant(slug: string): Promise<string>;
  close(): Promise<void>;
}

let seq = 0;
process.env.STORAGE_DIR = process.env.STORAGE_DIR ?? path.join(os.tmpdir(), 'crm-api-test-storage');

export interface TestEnvRunners {
  clinicalAi?: ClinicalAiRunner;
  /** `null` disables the fake so the production default runner is exercised (e.g. missing key -> 503). */
  examVision?: ExamVisionRunner | null;
  audioTranscription?: AudioTranscriptionRunner | null;
}

export async function createTestEnv(configOverrides: Record<string, string> = {}, runnerOverrides: TestEnvRunners = {}): Promise<TestEnv> {
  // DATABASE_URL_TEST set: real Postgres via postgres-js (catches driver differences PGlite hides)
  const pgUrl = process.env.DATABASE_URL_TEST;
  const tdb = pgUrl
    ? await createPgTestDb(pgUrl, { adminPassword: 'admin-password-123' })
    : await createSeededTestDb({ adminPassword: 'admin-password-123' });
  const publisher = createMemoryPublisher();
  const gateway = createFakeGateway();
  const embedder = new FakeEmbedder();
  const clinicalAiCalls: ClinicalAiRunnerInput[] = [];
  const defaultClinicalAi: ClinicalAiRunner = async (input) => {
    clinicalAiCalls.push(input);
    if (input.output === 'pre_consult_summary') {
      return {
        analysis: {
          objective: 'Resumo pré-consulta de teste: revisar adesão e exames.',
          relevantHistory: ['Peso em queda de 74,2 kg para 72,5 kg'],
          allergiesMedications: ['Sem alergias conhecidas', 'Vitamina D 2000 UI'],
          pendingExams: ['Ferritina abaixo da meta'],
          attentionPoints: ['Reforçar adesão ao plano alimentar'],
        },
        model: 'fake-clinical-ai',
        tokensIn: 100,
        tokensOut: 50,
        latencyMs: 10,
      };
    }
    return {
      analysis: {
        summary: 'Resumo integrado de teste: paciente estável, com pontos de atenção.',
        trends: ['Peso em queda de 74,2 kg para 72,5 kg'],
        alerts: [{ level: 'warning', text: 'Ferritina abaixo da meta' }],
        suggestedQuestions: ['Como está a adesão ao plano alimentar?'],
        nextSteps: ['Repetir ferritina em 8 semanas'],
      },
      model: 'fake-clinical-ai',
      tokensIn: 120,
      tokensOut: 60,
      latencyMs: 12,
    };
  };
  const examVisionCalls: ExamVisionInput[] = [];
  const defaultExamVision: ExamVisionRunner = async (input) => {
    examVisionCalls.push(input);
    return {
      analytes: [
        { name: 'ferritina', label: 'Ferritina', value: 45, unit: 'ng/mL', referenceMin: 15, referenceMax: 150, targetMin: 50, targetMax: 200, confidence: 0.92 },
        { name: 'vitamina_d', label: 'Vitamina D', value: 35, unit: 'ng/mL', referenceMin: 30, referenceMax: 100, targetMin: 40, targetMax: 60, confidence: 0.88 },
      ],
      notes: 'Extração simulada de teste',
    };
  };
  const audioTranscriptionCalls: AudioTranscriptionInput[] = [];
  const defaultAudioTranscription: AudioTranscriptionRunner = async (input) => {
    audioTranscriptionCalls.push(input);
    return { text: 'Transcrição simulada do ditado clínico.', model: 'fake-transcription' };
  };
  const clinicalAi = runnerOverrides.clinicalAi ?? defaultClinicalAi;
  const examVision = runnerOverrides.examVision === null ? undefined : (runnerOverrides.examVision ?? defaultExamVision);
  const audioTranscription =
    runnerOverrides.audioTranscription === null ? undefined : (runnerOverrides.audioTranscription ?? defaultAudioTranscription);
  const textAi = async () => ({
    answer: 'Resposta de teste com base nos dados: a clínica tem 3 profissionais clínicos ativos.',
    sources: ['equipe ativa'],
    followUps: ['Quantas consultas esta semana?'],
    model: 'fake-text-ai',
    tokensIn: 80,
    tokensOut: 30,
    latencyMs: 8,
  });
  const mailer = createFakeMailer();
  const app = await buildApp({ config: testConfig(configOverrides), db: tdb.db, publisher, gateway, embedderFor: async () => embedder, clinicalAi, textAi, examVision, audioTranscription, mailer, healthChecks: { db: async () => true } });
  await app.ready();

  // record realtime emissions without needing a socket client
  const emitted: TestEnv['emitted'] = [];
  // every real emit must match its DTO (otherwise production drops it)
  const assertDto = (event: RealtimeEvent, payload: unknown) => {
    const check = REALTIME_PAYLOADS[event]?.safeParse(payload);
    if (check && !check.success) throw new Error(`realtime ${event} payload does not match its DTO: ${check.error.message}`);
  };
  const original = app.realtime.emitToTenant;
  app.realtime.emitToTenant = (tenantId, event, payload) => {
    assertDto(event, payload);
    emitted.push({ tenantId, event, payload });
    original(tenantId, event, payload);
  };
  const originalUser = app.realtime.emitToUser;
  app.realtime.emitToUser = (userId, event, payload) => {
    assertDto(event, payload);
    originalUser(userId, event, payload);
  };

  const mk = (id: string, tenantId: string, role: UserRole): TestUser => {
    const token = app.signAccessToken({ id, tenantId, role });
    return { id, tenantId, role, token, auth: { authorization: `Bearer ${token}` } };
  };
  const passwordHash = await hashPassword('user-password-123');

  const env: TestEnv = {
    app,
    db: tdb.db,
    jobs: publisher.jobs,
    gateway,
    emitted,
    ctx: { db: tdb.db, publisher, outbox: app.outbox, realtime: app.realtime, piiHashPepper: testConfig(configOverrides).PII_HASH_PEPPER },
    tenantId: tdb.seed.tenantId,
    clinicalAiCalls,
    examVisionCalls,
    audioTranscriptionCalls,
    mailer,
    admin: mk(tdb.seed.adminUserId, tdb.seed.tenantId, 'admin'),
    async user(role, opts = {}) {
      const tenantId = opts.tenantId ?? tdb.seed.tenantId;
      const n = ++seq;
      const [u] = await tdb.db
        .insert(users)
        .values({ tenantId, name: `User ${n}`, email: `user${n}-${role}@example.com`, passwordHash, role })
        .returning();
      if (!u) throw new Error('user insert failed');
      return mk(u.id, tenantId, role);
    },
    async newTenant(slug) {
      const [t] = await tdb.db.insert(tenants).values({ name: slug, slug }).returning();
      if (!t) throw new Error('tenant insert failed');
      return t.id;
    },
    async close() {
      await app.close();
      await tdb.close();
    },
  };
  return env;
}
