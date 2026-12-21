/**
 * AI clinical analysis: reads the patient's integrated map (all professionals: appointments,
 * SOAP notes, body composition, exams, allergies, prescriptions, check-ins, reports) and asks
 * the tenant's configured AI provider for a structured decision-support analysis. The result is
 * stored with provenance (who asked, specialty, focus, prompt version, model, tokens) and is
 * decision support only: the professional validates every conclusion.
 *
 * Private doctor notes are NOT sent to the model and phone/e-mail are never included.
 */
import {
  agentSettingsSchema,
  createAiProvider,
  resolveAi,
} from '@crm/agent-core';
import {
  allergies,
  and,
  appointments,
  bodyMeasurements,
  checkIns,
  clinicalAiAnalyses,
  clinicalNotes,
  contacts,
  desc,
  eq,
  evolutionReadings,
  exams,
  examAnalytes,
  inArray,
  patientReports,
  prescriptions,
  users,
  type DbOrTx,
} from '@crm/db';
import {
  CLINICAL_AI_PROMPT_VERSION,
  clinicalAiAnalysisSchema,
  clinicalSpecialtyOf,
  classifyAnalyte,
  type ClinicalAiAnalysis,
  type ClinicalSpecialty,
} from '@crm/shared';
import { z } from 'zod';
import { AppError } from '../errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { assertDoctorPatient } from './clinical.js';
import { getAgentSettings, type ConnectorDeps } from './connectors.js';
import type { ServiceCtx } from './context.js';

export interface ClinicalAiRunnerInput {
  tenantId: string;
  system: string;
  user: string;
}

export interface ClinicalAiRunnerResult {
  analysis: ClinicalAiAnalysis;
  model: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

/** Injectable AI call (tests use a deterministic fake; production uses the tenant's provider). */
export type ClinicalAiRunner = (input: ClinicalAiRunnerInput) => Promise<ClinicalAiRunnerResult>;

export const CLINICAL_AI_SYSTEM_PROMPT = [
  'Você é um assistente de apoio à decisão clínica de uma clínica multiprofissional (médico, nutricionista, enfermeiro).',
  'Receba o mapa integrado do paciente (consultas, prontuários SOAP de toda a equipe, composição corporal, exames com faixa de referência e faixa-alvo, alergias, receitas, check-ins semanais e relatórios) e produza uma análise estruturada em português do Brasil.',
  'Regras obrigatórias:',
  '- Apoie a análise dos dados; NUNCA dê diagnóstico definitivo, NUNCA prescreva nem altere doses. Quem decide é o profissional.',
  '- Use somente os valores presentes no resumo; se faltar dado, diga o que falta em vez de inventar.',
  '- Conecte as especialidades: correlacione sono/adesão/treino com composição corporal, marcadores e alertas; destaque exames fora da meta ou críticos e possíveis conflitos com alergias/receitas.',
  '- Aponte tendências (melhora/piora/estabilidade) com os números que as sustentam.',
  '- Sugira perguntas objetivas para a próxima consulta e próximos passos seguros (repetir exame, orientar, encaminhar).',
  '- Responda apenas o JSON no formato pedido, sem texto fora dele.',
  `Versão do prompt: ${CLINICAL_AI_PROMPT_VERSION}.`,
].join('\n');

/** Production runner: the tenant's own AI configuration (provider, key, model, base URL). */
export function makeDefaultClinicalAiRunner(ctx: ServiceCtx, connectors: ConnectorDeps): ClinicalAiRunner {
  return async ({ tenantId, system, user }) => {
    const settings = agentSettingsSchema.parse(await getAgentSettings(ctx, connectors, tenantId));
    const ai = resolveAi(settings, {
      defaultProvider: connectors.defaultAiProvider ?? 'openai',
      platformOpenAIKey: connectors.platform.openaiApiKey,
    });
    const client = createAiProvider(ai.provider, ai.apiKey, ai.baseUrl);
    const started = Date.now();
    const res = await client.structured({
      model: ai.modelSettings.turnModel ?? (ai.provider === 'openai' ? 'gpt-5.4-mini' : 'claude-haiku-5-5'),
      system,
      user,
      schema: z.toJSONSchema(clinicalAiAnalysisSchema) as Record<string, unknown>,
      name: 'clinical_analysis',
      effort: 'low',
      maxTokens: 1600,
    });
    if (res.stop !== 'ok' || !res.text) throw new Error(`clinical analysis incomplete (${res.stop})`);
    const parsed = clinicalAiAnalysisSchema.safeParse(JSON.parse(res.text));
    if (!parsed.success) throw new Error('clinical analysis: response does not match the schema');
    return {
      analysis: parsed.data,
      model: res.model,
      tokensIn: res.usage.inputTokens,
      tokensOut: res.usage.outputTokens,
      latencyMs: Date.now() - started,
    };
  };
}

const clip = (s: string | null | undefined, max = 500) => {
  if (!s) return '';
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
const day = (d: Date) => d.toISOString().slice(0, 10);

/** Builds the compact clinical context sent to the model (no private notes, no phone/e-mail). */
export async function buildClinicalContext(db: DbOrTx, tenantId: string, patientContactId: string): Promise<string> {
  const [contact] = await db.select({ id: contacts.id, name: contacts.name }).from(contacts).where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, patientContactId)));
  if (!contact) throw new AppError('NOT_FOUND', 'Paciente não encontrado');
  const [appts, notes, measures, examRows, allergyRows, rxRows, checkRows, reportRows] = await Promise.all([
    db
      .select({ a: appointments, professional: users.name, specialty: users.clinicalSpecialty })
      .from(appointments)
      .leftJoin(users, and(eq(users.tenantId, appointments.tenantId), eq(users.id, appointments.doctorUserId)))
      .where(and(eq(appointments.tenantId, tenantId), eq(appointments.contactId, patientContactId)))
      .orderBy(desc(appointments.scheduledAt))
      .limit(12),
    db
      .select({ n: clinicalNotes, specialty: users.clinicalSpecialty })
      .from(clinicalNotes)
      .leftJoin(users, and(eq(users.tenantId, clinicalNotes.tenantId), eq(users.id, clinicalNotes.doctorUserId)))
      .where(and(eq(clinicalNotes.tenantId, tenantId), eq(clinicalNotes.patientContactId, patientContactId)))
      .orderBy(desc(clinicalNotes.createdAt))
      .limit(12),
    db.select().from(bodyMeasurements).where(and(eq(bodyMeasurements.tenantId, tenantId), eq(bodyMeasurements.patientContactId, patientContactId))).orderBy(desc(bodyMeasurements.measuredAt)).limit(12),
    db.select().from(exams).where(and(eq(exams.tenantId, tenantId), eq(exams.patientContactId, patientContactId))).orderBy(desc(exams.collectedAt)).limit(8),
    db.select().from(allergies).where(and(eq(allergies.tenantId, tenantId), eq(allergies.patientContactId, patientContactId))),
    db.select().from(prescriptions).where(and(eq(prescriptions.tenantId, tenantId), eq(prescriptions.patientContactId, patientContactId))).orderBy(desc(prescriptions.createdAt)).limit(12),
    db.select().from(checkIns).where(and(eq(checkIns.tenantId, tenantId), eq(checkIns.patientContactId, patientContactId))).orderBy(desc(checkIns.weekStart)).limit(10),
    db.select({ title: patientReports.title, status: patientReports.status, focus90Days: patientReports.focus90Days, publishedAt: patientReports.publishedAt }).from(patientReports).where(and(eq(patientReports.tenantId, tenantId), eq(patientReports.patientContactId, patientContactId))).orderBy(desc(patientReports.createdAt)).limit(6),
  ]);
  const examIds = examRows.map((e) => e.id);
  const analytes = examIds.length
    ? await db.select().from(examAnalytes).where(and(eq(examAnalytes.tenantId, tenantId), inArray(examAnalytes.examId, examIds))).orderBy(examAnalytes.name)
    : [];

  const lines: string[] = [];
  lines.push(`PACIENTE: ${contact.name ?? 'sem nome'} (sem telefone/e-mail por minimização de dados)`);
  lines.push('\n== CONSULTAS ==');
  if (!appts.length) lines.push('(nenhuma)');
  for (const r of appts) lines.push(`- ${day(r.a.scheduledAt)} ${r.a.type} (${r.a.durationMinutes} min) status=${r.a.status} profissional=${r.professional ?? '—'} (${r.specialty ?? '—'}) especialidade=${r.a.specialty ?? '—'}`);

  lines.push('\n== PRONTUÁRIOS SOAP (equipe multiprofissional) ==');
  if (!notes.length) lines.push('(nenhum)');
  for (const r of notes) {
    const n = r.n;
    lines.push(
      `- ${day(n.createdAt)} ${n.status} por ${clinicalSpecialtyOf(r.specialty)}${n.icdCodes.length ? ` CID=${n.icdCodes.join(',')}` : ''} | S: ${clip(n.subjective, 300)} | O: ${clip(n.objective, 300)} | A: ${clip(n.assessment, 300)} | P: ${clip(n.plan, 300)}`,
    );
  }

  lines.push('\n== COMPOSIÇÃO CORPORAL ==');
  if (!measures.length) lines.push('(nenhuma)');
  for (const m of measures) {
    lines.push(`- ${day(m.measuredAt)} origem=${m.source} peso=${m.weightKg ?? '—'}kg gordura=${m.bodyFatPct ?? '—'}% massaMagra=${m.leanMassKg ?? '—'}kg musculoEsqueletico=${m.skeletalMuscleKg ?? '—'}kg visceral=${m.visceralFat ?? '—'} TMB=${m.bmrKcal ?? '—'}kcal`);
  }

  lines.push('\n== EXAMES ==');
  if (!examRows.length) lines.push('(nenhum)');
  for (const e of examRows) {
    const list = analytes.filter((a) => a.examId === e.id);
    const parts = list.map((a) => {
      const c = classifyAnalyte({ value: a.value, referenceMin: a.referenceMin, referenceMax: a.referenceMax, targetMin: a.targetMin, targetMax: a.targetMax });
      const ref = a.referenceMin != null || a.referenceMax != null ? `${a.referenceMin ?? '…'}–${a.referenceMax ?? '…'}` : '—';
      const tgt = a.targetMin != null || a.targetMax != null ? `${a.targetMin ?? '…'}–${a.targetMax ?? '…'}` : '—';
      return `${a.label ?? a.name}=${a.value}${a.unit ?? ''} (ref ${ref}; meta ${tgt}) [${c.status}${c.critical ? ', CRÍTICO' : ''}]`;
    });
    lines.push(`- ${day(e.collectedAt)} ${e.labName ?? 'exame'} status=${e.status} origem=${e.source}${parts.length ? `: ${parts.join('; ')}` : ' (sem analitos)'}`);
  }

  lines.push('\n== ALERGIAS ==');
  lines.push(allergyRows.length ? allergyRows.map((a) => `- ${a.substance} (${a.severity})`).join('\n') : '(nenhuma)');

  lines.push('\n== RECEITAS ==');
  if (!rxRows.length) lines.push('(nenhuma)');
  for (const p of rxRows) {
    lines.push(`- ${day(p.createdAt)} ${p.kind} status=${p.status}: ${p.items.map((i) => `${i.name}${i.dose ? ` ${i.dose}` : ''}`).join('; ')}${p.safetyAlerts.length ? ` | alertas: ${p.safetyAlerts.map((a) => `${a.severity}:${a.code}`).join(', ')}` : ''}`);
  }

  lines.push('\n== CHECK-INS SEMANAIS (1..5; estresse 5 = pior) ==');
  if (!checkRows.length) lines.push('(nenhum)');
  for (const c of checkRows) lines.push(`- semana ${day(c.weekStart)} energia=${c.energy} sono=${c.sleep} estresse=${c.stress} recuperacao=${c.recovery} adesao=${c.adherence} alerta=${c.alertLevel}${c.notes ? ` | ${clip(c.notes, 200)}` : ''}`);

  lines.push('\n== RELATÓRIOS ==');
  if (!reportRows.length) lines.push('(nenhum)');
  for (const r of reportRows) lines.push(`- ${r.title} (${r.status})${r.focus90Days ? ` foco90d=${clip(r.focus90Days, 200)}` : ''}`);

  const text = lines.join('\n');
  return text.length > 16_000 ? `${text.slice(0, 16_000)}\n[...resumo truncado]` : text;
}

export interface ClinicalAiDoctor {
  id: string;
  clinicalDirector?: boolean | undefined;
  specialty?: ClinicalSpecialty | undefined;
  ip?: string | undefined;
  userAgent?: string | null | undefined;
}

/**
 * Generates and stores an AI analysis of the integrated patient map. `runner` is injected
 * (tenant provider in production, deterministic fake in tests).
 */
export async function runClinicalAiAnalysis(
  db: DbOrTx,
  runner: ClinicalAiRunner,
  tenantId: string,
  doctor: ClinicalAiDoctor,
  patientContactId: string,
  input: { focus?: string | undefined },
) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  const context = await buildClinicalContext(db, tenantId, patientContactId);
  const focus = input.focus?.trim() || 'Análise geral integrada: tendências, alertas, correlações entre especialidades, perguntas para a próxima consulta e próximos passos.';
  let result: ClinicalAiRunnerResult;
  try {
    result = await runner({ tenantId, system: CLINICAL_AI_SYSTEM_PROMPT, user: `MAPA INTEGRADO DO PACIENTE:\n${context}\n\nFOCO SOLICITADO PELO PROFISSIONAL: ${focus}` });
  } catch {
    // Never surface provider raw errors (they may echo keys or patient text).
    throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível gerar a análise com IA agora. Verifique a chave e os créditos do provedor de IA em Configuração > Conectores.');
  }
  const [row] = await db
    .insert(clinicalAiAnalyses)
    .values({
      tenantId,
      patientContactId,
      requestedBy: doctor.id,
      requestedSpecialty: doctor.specialty ?? null,
      focus,
      promptVersion: CLINICAL_AI_PROMPT_VERSION,
      model: result.model,
      analysis: result.analysis,
      tokensIn: result.tokensIn,
      tokensOut: result.tokensOut,
      latencyMs: result.latencyMs,
    })
    .returning();
  const client: AccessClient = { userId: doctor.id, ip: doctor.ip, userAgent: doctor.userAgent ?? null };
  await logAccess(db, tenantId, client, 'update', 'clinical_ai_analysis', row!.id);
  return row!;
}

export async function listClinicalAiAnalyses(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, patientContactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  return db
    .select()
    .from(clinicalAiAnalyses)
    .where(and(eq(clinicalAiAnalyses.tenantId, tenantId), eq(clinicalAiAnalyses.patientContactId, patientContactId)))
    .orderBy(desc(clinicalAiAnalyses.createdAt))
    .limit(20);
}

// ---------------------------------------------------------------------------
// Generic text AI runner (data chat, team chat suggestions, evolution readings)
// ---------------------------------------------------------------------------
export const textAiAnswerSchema = z.object({
  answer: z.string(),
  sources: z.array(z.string()),
  followUps: z.array(z.string()),
});
export type TextAiAnswer = z.infer<typeof textAiAnswerSchema>;

export interface TextAiRunnerResult extends TextAiAnswer {
  model: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
}

export type TextAiRunner = (input: { tenantId: string; system: string; user: string }) => Promise<TextAiRunnerResult>;

/** Production text runner: the tenant's own AI configuration, strict JSON answer schema. */
export function makeDefaultTextAiRunner(ctx: ServiceCtx, connectors: ConnectorDeps): TextAiRunner {
  return async ({ tenantId, system, user }) => {
    const settings = agentSettingsSchema.parse(await getAgentSettings(ctx, connectors, tenantId));
    const ai = resolveAi(settings, { defaultProvider: connectors.defaultAiProvider ?? 'openai', platformOpenAIKey: connectors.platform.openaiApiKey });
    const client = createAiProvider(ai.provider, ai.apiKey, ai.baseUrl);
    const started = Date.now();
    const res = await client.structured({
      model: ai.modelSettings.turnModel ?? (ai.provider === 'openai' ? 'gpt-5.4-mini' : 'claude-haiku-5-5'),
      system,
      user,
      schema: z.toJSONSchema(textAiAnswerSchema) as Record<string, unknown>,
      name: 'text_answer',
      effort: 'low',
      maxTokens: 1200,
    });
    if (res.stop !== 'ok' || !res.text) throw new Error(`text ai incomplete (${res.stop})`);
    const parsed = textAiAnswerSchema.safeParse(JSON.parse(res.text));
    if (!parsed.success) throw new Error('text ai: response does not match the schema');
    return { ...parsed.data, model: res.model, tokensIn: res.usage.inputTokens, tokensOut: res.usage.outputTokens, latencyMs: Date.now() - started };
  };
}

// ---------------------------------------------------------------------------
// Patient evolution readings (AI reads the evolution trail: check-ins, measures, exams, notes)
// ---------------------------------------------------------------------------
export const EVOLUTION_PROMPT_VERSION = 'evolution-reading-v1';
export const EVOLUTION_SYSTEM_PROMPT = [
  'Você acompanha a trilha de evolução de um paciente de uma clínica multiprofissional (médico, nutricionista, enfermeiro, fisioterapeuta).',
  'Leia o mapa integrado (consultas, prontuários de toda a equipe, composição corporal, exames, alergias, receitas, check-ins semanais e relatórios) e escreva a leitura de evolução mais recente.',
  'Responda em português do Brasil, apenas o JSON pedido. Regras:',
  '- summary: leitura objetiva da evolução desde o início do acompanhamento (o que melhorou, o que piorou, o que está estável), com os números que sustentam.',
  '- trends: lista curta das tendências (ex.: peso, gordura corporal, ferritina, sono, adesão).',
  '- alerts: o que exige atenção agora (nível info, warning ou critical).',
  '- suggestedQuestions: perguntas para a equipe fazer na próxima consulta.',
  '- nextSteps: próximos passos seguros e mensuráveis. NUNCA diagnostique nem prescreva; não invente dados ausentes.',
  `Versão do prompt: ${EVOLUTION_PROMPT_VERSION}.`,
].join('\n');

export async function generateEvolutionReading(
  db: DbOrTx,
  runner: ClinicalAiRunner,
  tenantId: string,
  patientContactId: string,
  source: 'check_in' | 'exam' | 'measurement' | 'manual',
  triggeredBy?: string | null,
) {
  const context = await buildClinicalContext(db, tenantId, patientContactId);
  const result = await runner({
    tenantId,
    system: EVOLUTION_SYSTEM_PROMPT,
    user: `MAPA INTEGRADO DO PACIENTE (trilha de evolução):\n${context}\n\nGere a leitura de evolução (origem do gatilho: ${source}).`,
  });
  const [row] = await db
    .insert(evolutionReadings)
    .values({ tenantId, patientContactId, source, triggeredBy: triggeredBy ?? null, promptVersion: EVOLUTION_PROMPT_VERSION, model: result.model, analysis: result.analysis, tokensIn: result.tokensIn, tokensOut: result.tokensOut })
    .returning();
  return row!;
}

/** Best-effort hook for write paths (e.g. after a check-in): AI/provider failure never breaks the patient action. */
export async function tryGenerateEvolutionReading(db: DbOrTx, runner: ClinicalAiRunner, tenantId: string, patientContactId: string, source: 'check_in' | 'exam' | 'measurement' | 'manual', triggeredBy?: string | null) {
  try {
    return await generateEvolutionReading(db, runner, tenantId, patientContactId, source, triggeredBy);
  } catch {
    return null;
  }
}

export async function listEvolutionReadings(db: DbOrTx, tenantId: string, doctor: { id: string; clinicalDirector?: boolean | undefined }, patientContactId: string) {
  await assertDoctorPatient(db, tenantId, doctor, patientContactId);
  return db
    .select()
    .from(evolutionReadings)
    .where(and(eq(evolutionReadings.tenantId, tenantId), eq(evolutionReadings.patientContactId, patientContactId)))
    .orderBy(desc(evolutionReadings.createdAt))
    .limit(20);
}
