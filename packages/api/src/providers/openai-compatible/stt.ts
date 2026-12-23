/**
 * OpenAI-compatible STT provider — speech-to-text through the admin-configured
 * OpenAI-compatible server (`openai_compatible.base_url`, `stt.openai_compatible.model`).
 *
 * Endpoint, model and credential come from the same per-call resolution the media jobs use
 * (`resolveOpenAICompatibleMediaConfig`: static `openai_compatible.api_key` first, then the
 * paired install credential), so `POST /media/stt` and the media job reach the same server with
 * the same credential. The request itself is the shared media-processing helper. A failed call
 * throws; it never hands the audio to another vendor (#1915).
 */

import type { OpenAICompatibleConfig } from '@omni/media-processing';
import {
  composeOpenAICompatiblePrompt,
  getMediaTimeouts,
  requestOpenAICompatibleTranscription,
} from '@omni/media-processing';
import { guessFilename } from '../groq/stt';
import type { ISttProvider, SttOptions, SttResult, SttSegment } from '../types';

/** Resolves the OpenAI-compatible settings and credential for one call. */
export type OpenAICompatibleSttConfigResolver = () => Promise<OpenAICompatibleConfig>;

export class OpenAICompatibleSttProvider implements ISttProvider {
  readonly name = 'openai-compatible';

  constructor(private readonly resolveConfig: OpenAICompatibleSttConfigResolver) {}

  async transcribe(audio: Buffer, mimeType: string, options?: SttOptions): Promise<SttResult> {
    const compat = await this.resolveConfig();
    const baseUrl = compat.baseUrl?.trim();
    const apiKey = compat.apiKey?.trim();
    const model = (options?.model ?? compat.sttModel)?.trim();
    if (!baseUrl) {
      throw new Error('OpenAI-compatible STT not configured: set openai_compatible.base_url.');
    }
    if (!apiKey) {
      throw new Error('OpenAI-compatible STT has no credential: set openai_compatible.api_key or pair this install.');
    }
    if (!model) {
      throw new Error('OpenAI-compatible STT has no model: set stt.openai_compatible.model.');
    }

    const started = Date.now();
    const wantTimestamps = options?.timestamps ?? false;
    const data = await requestOpenAICompatibleTranscription({
      baseUrl,
      apiKey,
      model,
      file: new Blob([audio], { type: mimeType }),
      fileName: guessFilename(mimeType),
      language: toServerLanguage(options?.language),
      prompt: composeOpenAICompatiblePrompt(options ?? {}),
      responseFormat: wantTimestamps ? 'verbose_json' : 'json',
      signal: requestSignal(options?.signal),
    });

    let segments: SttSegment[] | undefined;
    if (wantTimestamps && data.segments) {
      segments = data.segments.map((s) => ({
        text: (s.text ?? '').trim(),
        startMs: typeof s.start === 'number' ? Math.round(s.start * 1000) : undefined,
        endMs: typeof s.end === 'number' ? Math.round(s.end * 1000) : undefined,
      }));
    }

    return {
      text: data.text.trim(),
      segments,
      detectedLanguage: data.language ?? options?.language,
      processingMs: Date.now() - started,
    };
  }
}

/** Whisper-style servers take an ISO-639-1 code: `pt-BR` -> `pt`. */
function toServerLanguage(language: string | undefined): string | undefined {
  const primary = language?.trim().split(/[-_]/)[0]?.toLowerCase();
  return primary || undefined;
}

/**
 * The request ends at the media audio timeout (the media job's per-attempt bound) or when the
 * caller's signal aborts, whichever comes first.
 */
function requestSignal(callerSignal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(getMediaTimeouts().audioTimeoutMs);
  return callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout;
}
