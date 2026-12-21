/**
 * AI vision/OCR extraction of attached exams (PDF or image): reads the latest (or a chosen)
 * attachment of an exam, asks the tenant's configured AI provider for strict JSON analytes and
 * optionally applies them to the exam (max 30 analytes, marks pending_review -> reviewed).
 * The runner is injectable so tests never call a real provider.
 */
import { assertConsent } from './patient.js';
import { assertOfficialEndpoint } from '../lib/ai-endpoint.js';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { agentSettingsSchema, resolveAi, strictSchema } from '@crm/agent-core';
import {
  and,
  desc,
  eq,
  examAnalytes,
  examAttachments,
  exams,
  sql,
  type DbOrTx,
} from '@crm/db';
import { z } from 'zod';
import { AppError, conflict, notFound } from '../errors.js';
import { logAccess, type AccessClient } from './access-logs.js';
import { assertDoctorPatient } from './clinical.js';
import { getAgentSettings, type ConnectorDeps } from './connectors.js';
import type { ServiceCtx } from './context.js';
import { getExamAttachment, readAttachmentBytes } from './exam-files.js';

export const EXAM_VISION_PROMPT_VERSION = 'exam-vision-v1';
export const EXAM_VISION_MAX_ANALYTES = 30;

export const examVisionAnalyteSchema = z.object({
  name: z.string().trim().min(1).max(100),
  label: z.string().trim().max(200).nullable().optional(),
  value: z.number().finite(),
  unit: z.string().trim().max(40).nullable().optional(),
  referenceMin: z.number().finite().nullable().optional(),
  referenceMax: z.number().finite().nullable().optional(),
  targetMin: z.number().finite().nullable().optional(),
  targetMax: z.number().finite().nullable().optional(),
  confidence: z.number().min(0).max(1).nullable().optional(),
});
export type ExamVisionAnalyte = z.infer<typeof examVisionAnalyteSchema>;

export const examVisionResultSchema = z.object({
  analytes: z.array(examVisionAnalyteSchema).max(100),
  notes: z.string().max(5000).nullable().optional(),
});
export type ExamVisionResult = z.infer<typeof examVisionResultSchema>;

export interface ExamVisionInput {
  tenantId: string;
  examId: string;
  attachmentId: string;
  fileName: string;
  mimeType: string;
  data: Buffer;
}

/** Injectable AI vision call (tests use a deterministic fake; production uses the tenant's provider). */
export type ExamVisionRunner = (input: ExamVisionInput) => Promise<ExamVisionResult>;

export const EXAM_VISION_SYSTEM_PROMPT = [
  'Você extrai dados de exames laboratoriais a partir de documentos PDF ou fotos enviados por uma clínica.',
  'Responda em português do Brasil apenas o JSON no formato pedido: analytes (lista de analitos com nome, label opcional, valor numérico, unidade, faixa de referência e faixa-alvo quando visíveis, confiança de 0 a 1) e notes (observações curtas).',
  'Regras obrigatórias:',
  '- Transcreva somente valores legíveis no documento; NUNCA invente valores ou faixas ausentes.',
  '- Não dê diagnóstico definitivo, não prescreva e não altere doses; quem decide é o profissional.',
  '- Se houver muitos analitos, inclua os mais relevantes (até 30).',
  `Versão do prompt: ${EXAM_VISION_PROMPT_VERSION}.`,
].join('\n');

function userPrompt(input: Pick<ExamVisionInput, 'fileName' | 'mimeType'>): string {
  return `Extraia os analitos do exame anexado (${input.fileName}, ${input.mimeType}). Responda apenas o JSON no schema pedido.`;
}

function extractOpenAIText(res: OpenAI.Responses.Response): string | null {
  let text: string | null = null;
  for (const item of res.output) {
    if (item.type !== 'message') continue;
    for (const c of item.content) {
      if (c.type === 'refusal') return null;
      if (c.type === 'output_text') text = (text ?? '') + c.text;
    }
  }
  return text;
}

function parseExtraction(text: string | null): ExamVisionResult {
  if (!text) throw new Error('exam vision: empty response');
  const parsed = examVisionResultSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error('exam vision: response does not match the schema');
  return parsed.data;
}

/** Production runner: uses the tenant's AI connector (OpenAI Responses API or Anthropic Messages). */
export function makeDefaultExamVisionRunner(ctx: ServiceCtx, connectors: ConnectorDeps): ExamVisionRunner {
  return async (input) => {
    const settings = agentSettingsSchema.parse(await getAgentSettings(ctx, connectors, input.tenantId));
    const ai = resolveAi(settings, {
      defaultProvider: connectors.defaultAiProvider ?? 'openai',
      platformOpenAIKey: connectors.platform.openaiApiKey,
    });
    if (!ai.apiKey) throw new Error('missing AI provider credentials');
    assertOfficialEndpoint(ai.baseUrl);
    const model = ai.modelSettings.turnModel ?? (ai.provider === 'openai' ? 'gpt-5.5' : 'claude-sonnet-5-5');
    const base64 = input.data.toString('base64');
    const isPdf = input.mimeType === 'application/pdf';
    const prompt = userPrompt(input);

    if (ai.provider === 'openai') {
      const client = new OpenAI({
        ...(ai.apiKey ? { apiKey: ai.apiKey } : {}),
      });
      const dataUrl = `data:${input.mimeType};base64,${base64}`;
      const media = isPdf
        ? { type: 'input_file' as const, filename: input.fileName, file_data: dataUrl }
        : { type: 'input_image' as const, image_url: dataUrl, detail: 'high' as const };
      const res = await client.responses.create({
        model,
        instructions: EXAM_VISION_SYSTEM_PROMPT,
        input: [{ role: 'user', content: [{ type: 'input_text' as const, text: prompt }, media] }],
        max_output_tokens: 2000,
        reasoning: { effort: 'low' },
        text: {
          format: {
            type: 'json_schema',
            name: 'exam_extraction',
            schema: strictSchema(z.toJSONSchema(examVisionResultSchema) as Record<string, unknown>),
            strict: true,
          },
        },
        store: false,
      });
      if (res.status === 'incomplete') throw new Error('exam vision: incomplete response');
      return parseExtraction(extractOpenAIText(res));
    }

    const client = new Anthropic({
      ...(ai.apiKey ? { apiKey: ai.apiKey } : {}),
    });
    const media = isPdf
      ? {
          type: 'document' as const,
          source: { type: 'base64' as const, media_type: 'application/pdf' as const, data: base64 },
          title: input.fileName,
        }
      : {
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: input.mimeType as 'image/png' | 'image/jpeg' | 'image/webp',
            data: base64,
          },
        };
    const res = await client.messages.create({
      model,
      max_tokens: 2000,
      system: EXAM_VISION_SYSTEM_PROMPT,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: z.toJSONSchema(examVisionResultSchema) as Record<string, unknown> } },
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, media] as never }],
    });
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') throw new Error('exam vision: incomplete response');
    const text = res.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? null;
    return parseExtraction(text);
  };
}

export interface ExamVisionDoctor {
  id: string;
  clinicalDirector?: boolean | undefined;
  ip?: string | undefined;
  userAgent?: string | null | undefined;
}

const clientOf = (doctor: ExamVisionDoctor): AccessClient => ({ userId: doctor.id, ip: doctor.ip, userAgent: doctor.userAgent ?? null });

export interface ExtractExamInput {
  attachmentId?: string | undefined;
  apply?: boolean | undefined;
}

/**
 * Extracts analytes from an attached exam. Throws 503 with a friendly message on any provider
 * failure (never echoes provider errors, which may contain keys or patient text).
 */
export async function extractExamWithAi(
  db: DbOrTx,
  runner: ExamVisionRunner,
  tenantId: string,
  doctor: ExamVisionDoctor,
  examId: string,
  input: ExtractExamInput = {},
) {
  const [exam] = await db
    .select({ id: exams.id, patientContactId: exams.patientContactId, status: exams.status })
    .from(exams)
    .where(and(eq(exams.tenantId, tenantId), eq(exams.id, examId)));
  if (!exam) throw notFound('Exame');
  await assertDoctorPatient(db, tenantId, doctor, exam.patientContactId);
  await assertConsent(db, tenantId, exam.patientContactId, 'sensitive_data');

  let attachmentId: string;
  if (input.attachmentId) {
    const attachment = await getExamAttachment(db, tenantId, input.attachmentId);
    if (attachment.examId !== examId) throw notFound('Anexo');
    attachmentId = attachment.id;
  } else {
    const [latest] = await db
      .select({ id: examAttachments.id })
      .from(examAttachments)
      .where(and(eq(examAttachments.tenantId, tenantId), eq(examAttachments.examId, examId)))
      .orderBy(desc(examAttachments.createdAt))
      .limit(1);
    if (!latest) throw new AppError('UNPROCESSABLE', 'Exame sem anexo para extração por IA');
    attachmentId = latest.id;
  }
  const attachment = await getExamAttachment(db, tenantId, attachmentId);
  const bytes = await readAttachmentBytes(attachment);

  let raw: ExamVisionResult;
  try {
    raw = await runner({
      tenantId,
      examId,
      attachmentId: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      data: bytes,
    });
  } catch {
    throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível extrair os dados do exame com IA agora. Verifique a configuração de IA em Configuração > Conectores.');
  }
  const parsed = examVisionResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AppError('SERVICE_UNAVAILABLE', 'Não foi possível extrair os dados do exame com IA agora. Verifique a configuração de IA em Configuração > Conectores.');
  }
  const analytes = parsed.data.analytes.slice(0, EXAM_VISION_MAX_ANALYTES).map((a) => ({
    name: a.name.trim().toLowerCase(),
    label: a.label?.trim() || null,
    value: a.value,
    unit: a.unit?.trim() || null,
    referenceMin: a.referenceMin ?? null,
    referenceMax: a.referenceMax ?? null,
    targetMin: a.targetMin ?? null,
    targetMax: a.targetMax ?? null,
    confidence: a.confidence ?? null,
  }));
  const notes = parsed.data.notes?.trim() || null;
  const apply = input.apply === true;

  if (apply) {
    if (analytes.length === 0) throw new AppError('UNPROCESSABLE', 'Nenhum analito extraído');
    await db.transaction(async (tx) => {
      // Serialize concurrent applies of the same exam.
      const [current] = await tx
        .select({ id: exams.id, status: exams.status })
        .from(exams)
        .where(and(eq(exams.tenantId, tenantId), eq(exams.id, examId)))
        .for('update');
      if (!current) throw notFound('Exame');
      const [existingAnalyte] = await tx
        .select({ id: examAnalytes.id })
        .from(examAnalytes)
        .where(and(eq(examAnalytes.tenantId, tenantId), eq(examAnalytes.examId, examId)))
        .limit(1);
      if (current.status === 'reviewed' || existingAnalyte) {
        throw conflict('Exame já possui analitos; descarte a extração ou use um exame novo');
      }
      await tx.insert(examAnalytes).values(
        analytes.map((a) => ({
          tenantId,
          examId,
          name: a.name,
          label: a.label,
          value: a.value,
          unit: a.unit,
          referenceMin: a.referenceMin,
          referenceMax: a.referenceMax,
          targetMin: a.targetMin,
          targetMax: a.targetMax,
        })),
      );
      await tx
        .update(exams)
        .set({ status: 'reviewed', updatedAt: sql`now()` })
        .where(and(eq(exams.tenantId, tenantId), eq(exams.id, examId)));
      await logAccess(tx, tenantId, clientOf(doctor), 'update', 'exam', examId);
    });
  }

  return { analytes, notes, attachmentId: attachment.id, applied: apply };
}
