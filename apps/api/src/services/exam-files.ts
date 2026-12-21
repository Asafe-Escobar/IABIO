/**
 * Exam documents/photos: metadata in `exam_attachments`, bytes in the server storage directory
 * (STORAGE_DIR env, default ./storage under the process cwd). Files are private: downloads go
 * through authenticated sector-guarded routes, never a static path.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { and, eq, examAttachments, exams, inArray, type DbOrTx } from '@crm/db';
import { AppError, notFound } from '../errors.js';

export const EXAM_FILE_MAX_BYTES = 10 * 1024 * 1024;
/** Allowed types: PDF documents and common photo formats (exams, bioimpedance/DEXA printouts). */
export const EXAM_FILE_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'] as const;

export interface UploadFileInput {
  filename: string;
  mimetype: string;
  data: Buffer;
}

export interface ExamAttachmentMeta {
  id: string;
  examId: string;
  patientContactId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
}

const metaColumns = {
  id: examAttachments.id,
  examId: examAttachments.examId,
  patientContactId: examAttachments.patientContactId,
  fileName: examAttachments.fileName,
  mimeType: examAttachments.mimeType,
  sizeBytes: examAttachments.sizeBytes,
  createdAt: examAttachments.createdAt,
};

export function storageRoot(): string {
  return process.env.STORAGE_DIR?.trim() || path.resolve(process.cwd(), 'storage');
}

function safeFileName(name: string): string {
  const base = path.basename(name).replace(/[^\w.\-() ]+/g, '_').trim();
  return base.slice(0, 120) || 'arquivo';
}

function extensionFor(filename: string, mime: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  return mime === 'application/pdf' ? '.pdf' : mime === 'image/png' ? '.png' : mime === 'image/webp' ? '.webp' : '.jpg';
}

export async function saveExamAttachment(
  db: DbOrTx,
  tenantId: string,
  examId: string,
  patientContactId: string,
  file: UploadFileInput,
  uploadedBy?: string | null,
): Promise<ExamAttachmentMeta> {
  const mime = file.mimetype.toLowerCase();
  if (!(EXAM_FILE_MIME_TYPES as readonly string[]).includes(mime)) throw new AppError('UNPROCESSABLE', 'Formato não suportado: envie PDF, JPG, PNG ou WEBP');
  if (file.data.length === 0) throw new AppError('UNPROCESSABLE', 'Arquivo vazio');
  if (file.data.length > EXAM_FILE_MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Arquivo maior que 10 MB');
  const fileName = safeFileName(file.filename);
  const storageKey = `${randomUUID()}${extensionFor(fileName, mime)}`;
  const dir = path.join(storageRoot(), 'exam-attachments', tenantId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, storageKey), file.data);
  try {
    const [row] = await db
      .insert(examAttachments)
      .values({ tenantId, examId, patientContactId, fileName, mimeType: mime, sizeBytes: file.data.length, storageKey, uploadedBy: uploadedBy ?? null })
      .returning(metaColumns);
    return row!;
  } catch (err) {
    await rm(path.join(dir, storageKey), { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function listAttachmentsByExam(db: DbOrTx, tenantId: string, examIds: string[]) {
  if (examIds.length === 0) return new Map<string, ExamAttachmentMeta[]>();
  const rows = await db.select(metaColumns).from(examAttachments).where(and(eq(examAttachments.tenantId, tenantId), inArray(examAttachments.examId, examIds)));
  const map = new Map<string, ExamAttachmentMeta[]>();
  for (const r of rows) {
    const list = map.get(r.examId) ?? [];
    list.push(r);
    map.set(r.examId, list);
  }
  return map;
}

export async function findExamForAttachment(db: DbOrTx, tenantId: string, examId: string) {
  const [exam] = await db.select({ id: exams.id, patientContactId: exams.patientContactId }).from(exams).where(and(eq(exams.tenantId, tenantId), eq(exams.id, examId)));
  if (!exam) throw notFound('Exame');
  return exam;
}

export async function getExamAttachment(db: DbOrTx, tenantId: string, id: string) {
  const [row] = await db.select().from(examAttachments).where(and(eq(examAttachments.tenantId, tenantId), eq(examAttachments.id, id)));
  if (!row) throw notFound('Anexo');
  return row;
}

export async function readAttachmentBytes(row: { tenantId: string; storageKey: string }): Promise<Buffer> {
  try {
    return await readFile(path.join(storageRoot(), 'exam-attachments', row.tenantId, row.storageKey));
  } catch {
    throw notFound('Arquivo do anexo');
  }
}

/** Deterministic content signature (tests/diagnostics only; never exposed publicly). */
export function attachmentDigest(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16);
}
