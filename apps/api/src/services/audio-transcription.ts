/**
 * Clinical voice dictation (scribe): transcribes an uploaded audio file with the tenant's
 * 'transcription' connector (Whisper via OpenAI or Deepgram). Never saves a clinical note.
 * The runner is injectable so tests never call a real provider.
 */
import { AppError } from '../errors.js';
import { getTranscriptionConfig, type ConnectorDeps } from './connectors.js';
import type { ServiceCtx } from './context.js';

export const AUDIO_MAX_BYTES = 25 * 1024 * 1024;
export const AUDIO_MIME_TYPES = [
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'video/webm',
  'video/ogg',
] as const;

export function normalizeAudioMime(mimetype: string): string {
  return mimetype.toLowerCase().split(';')[0]?.trim() ?? '';
}

export function isAllowedAudioMime(mimetype: string): boolean {
  return (AUDIO_MIME_TYPES as readonly string[]).includes(normalizeAudioMime(mimetype));
}

export interface AudioTranscriptionInput {
  tenantId: string;
  data: Buffer;
  mimetype: string;
  filename: string;
}

export interface AudioTranscriptionResult {
  text: string;
  model?: string | undefined;
}

/** Injectable transcription call (tests use a deterministic fake; production uses the tenant connector). */
export type AudioTranscriptionRunner = (input: AudioTranscriptionInput) => Promise<AudioTranscriptionResult>;

export const AUDIO_UNAVAILABLE_MESSAGE =
  'Não foi possível transcrever o áudio agora. Verifique o conector de transcrição em Configuração > Conectores.';

export async function transcribeAudio(
  runner: AudioTranscriptionRunner,
  input: { tenantId: string; buffer: Buffer; mimetype: string; filename: string },
): Promise<{ text: string }> {
  const mimetype = normalizeAudioMime(input.mimetype);
  if (!isAllowedAudioMime(mimetype)) {
    throw new AppError('UNPROCESSABLE', 'Formato de áudio não suportado: envie WEBM, OGG, MP3, M4A ou WAV');
  }
  if (input.buffer.length === 0) throw new AppError('UNPROCESSABLE', 'Arquivo de áudio vazio');
  if (input.buffer.length > AUDIO_MAX_BYTES) throw new AppError('PAYLOAD_TOO_LARGE', 'Áudio maior que 25 MB');
  let result: AudioTranscriptionResult;
  try {
    result = await runner({
      tenantId: input.tenantId,
      data: input.buffer,
      mimetype,
      filename: input.filename,
    });
  } catch {
    throw new AppError('SERVICE_UNAVAILABLE', AUDIO_UNAVAILABLE_MESSAGE);
  }
  return { text: typeof result?.text === 'string' ? result.text.trim() : '' };
}

/** Production runner: tenant's transcription connector (Whisper or Deepgram), no key -> error -> 503. */
export function makeDefaultAudioTranscriptionRunner(ctx: ServiceCtx, connectors: ConnectorDeps): AudioTranscriptionRunner {
  return async (input) => {
    const config = await getTranscriptionConfig(ctx, connectors, input.tenantId);
    if (!config.apiKey) throw new Error('transcription connector has no api key');

    if (config.provider === 'whisper') {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(input.data)], { type: input.mimetype }), input.filename || 'audio.webm');
      form.append('model', 'whisper-1');
      if (config.language) form.append('language', config.language.split('-')[0] ?? config.language);
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: { authorization: `Bearer ${config.apiKey}` },
        body: form,
      });
      if (!res.ok) throw new Error('whisper transcription failed');
      const json = (await res.json()) as { text?: unknown };
      if (typeof json.text !== 'string') throw new Error('whisper transcription: invalid response');
      return { text: json.text, model: 'whisper-1' };
    }

    const language = encodeURIComponent(config.language || 'pt-BR');
    const res = await fetch(`https://api.deepgram.com/v1/listen?model=nova-2&language=${language}`, {
      method: 'POST',
      headers: { authorization: `Token ${config.apiKey}`, 'content-type': input.mimetype },
      body: new Uint8Array(input.data),
    });
    if (!res.ok) throw new Error('deepgram transcription failed');
    const json = (await res.json()) as {
      results?: { channels?: { alternatives?: { transcript?: unknown }[] }[] };
    };
    const transcript = json.results?.channels?.[0]?.alternatives?.[0]?.transcript;
    if (typeof transcript !== 'string') throw new Error('deepgram transcription: invalid response');
    return { text: transcript, model: 'nova-2' };
  };
}
