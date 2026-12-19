/**
 * Text of an uploaded file for the knowledge base: PDF (text layer, no OCR), TXT, MD, CSV.
 * Throws UNPROCESSABLE for other types or a PDF without text (scanned image).
 */
import { extractText, getDocumentProxy } from 'unpdf';
import { AppError } from '../errors.js';

export const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
const TEXT_EXT = /\.(txt|md|markdown|csv)$/i;

export async function extractFileText(file: { filename: string; mimetype: string; data: Buffer }): Promise<string> {
  const isPdf = file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.filename);
  let text: string;
  if (isPdf) {
    if (file.data.subarray(0, 5).toString('latin1') !== '%PDF-') throw new AppError('UNPROCESSABLE', 'Arquivo PDF inválido');
    try {
      const pdf = await getDocumentProxy(new Uint8Array(file.data));
      text = (await extractText(pdf, { mergePages: true })).text;
    } catch {
      throw new AppError('UNPROCESSABLE', 'Não foi possível ler o PDF');
    }
  } else if (file.mimetype.startsWith('text/') || TEXT_EXT.test(file.filename)) {
    text = file.data.toString('utf8');
  } else {
    throw new AppError('UNPROCESSABLE', 'Formato não suportado: envie PDF, TXT, MD ou CSV');
  }
  text = text.replace(/\u0000/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!text) throw new AppError('UNPROCESSABLE', 'O arquivo não tem texto (PDF escaneado precisa de OCR antes)');
  return text.slice(0, 200_000);
}
