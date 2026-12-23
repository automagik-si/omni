/**
 * Audio Processor
 *
 * Quality-first transcription for Omni media/backfill:
 * OpenAI gpt-4o-transcribe primary (a purpose-built STT endpoint that fails
 * loudly on bad audio), OpenAI gpt-audio-mini chat-lane fallback, Gemini
 * omni-modal fallback, Groq Whisper fast fallback. Chat-lane output is
 * validated before it can stop the chain — chat models reply conversationally
 * instead of failing when the audio is unusable (issue #942).
 *
 * Uses centralized retry + circuit breaker for resilience.
 */

import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import Groq from 'groq-sdk';
import type { Uploadable } from 'openai/uploads';
import { z } from 'zod';

import { GEMINI_AUDIO_MODEL, GROQ_WHISPER_MODEL, OPENAI_AUDIO_CHAT_MODEL, OPENAI_TRANSCRIBE_MODEL } from '../models';
import { calculateCost, resolvePricingModel } from '../pricing';
import { detectInvalidTranscription } from '../transcription-guard';
import type { OpenAICompatibleConfig, ProcessOptions, ProcessingResult } from '../types';
import { getMediaTimeouts } from '../types';
import { BaseProcessor } from './base';

const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions';
const OPENAI_TRANSCRIPTIONS_URL = 'https://api.openai.com/v1/audio/transcriptions';
const GEMINI_GENERATE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const PROVIDER_AUDIO_TARGET_BYTES = 24 * 1024 * 1024;
const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Upper bounds for the compatible server's prompt hints; the whole prompt stays within its cap. */
const MAX_COMPATIBLE_CONTEXT_CHARS = 1000;
const MAX_COMPATIBLE_GLOSSARY_CHARS = 1000;
const MAX_COMPATIBLE_PROMPT_CHARS = 4000;
const execFileAsync = promisify(execFile);

/** Pricing keys already warned about, so an unpriced model logs once per process, not per message. */
const warnedPricingKeys = new Set<string>();

/**
 * Non-transient configuration error thrown through the resilience wrapper when
 * OpenAI-compatible settings are incomplete (missing base URL, key, or model),
 * so the failure is never recorded as a provider success or retried.
 */
class OpenAICompatibleConfigError extends Error {
  constructor(
    message: string,
    readonly model: string,
  ) {
    super(message);
    this.name = 'OpenAICompatibleConfigError';
  }
}

/**
 * Non-transient wrapper for pairing/credential resolution errors on retry attempts,
 * preventing `withRetry` from retrying pairing errors whose original message matches
 * transient patterns (e.g. "timed out", "network", "503").
 */
class PairingResolutionError extends Error {
  constructor(readonly originalMessage: string) {
    super('Pairing credential resolution failed');
    this.name = 'PairingResolutionError';
  }
}

/**
 * Attempt timeout that fired while the retry credential was still being resolved, before any
 * provider request. Keeps the timeout message (so it stays transient) but is left out of the
 * openai-compatible breaker and health accounting.
 */
class PairingResolutionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingResolutionTimeoutError';
  }
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(toAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/** The `stt.provider` names this processor serves; any other value fails the job. */
const KNOWN_AUDIO_PROVIDERS = ['openai', 'gemini', 'groq', 'openai-compatible'] as const;

/** Audio processor using quality-first STT with fallbacks. */
export class AudioProcessor extends BaseProcessor {
  readonly name = 'audio';
  readonly supportedMimeTypes = [
    'audio/*',
    'audio/ogg',
    'audio/opus',
    'audio/mpeg',
    'audio/mp3',
    'audio/mp4',
    'audio/wav',
    'audio/webm',
    'audio/flac',
    'audio/m4a',
    'audio/x-m4a',
  ] as const;

  private groqClient: Groq | null = null;

  private getGroqClient(): Groq | null {
    if (!this.groqClient && this.config.groqApiKey) {
      this.groqClient = new Groq({ apiKey: this.config.groqApiKey });
      this.log.info('Groq client initialized');
    }
    return this.groqClient;
  }

  async process(filePath: string, mimeType: string, options?: ProcessOptions): Promise<ProcessingResult> {
    const startTime = performance.now();
    const language = options?.language ?? this.config.defaultLanguage ?? 'pt';
    const durationSeconds = options?.durationSeconds ?? this.estimateDuration(filePath);
    let dynamicAudioProvider: string | undefined;
    if (!options?.provider && this.config.resolveAudioProvider) {
      try {
        dynamicAudioProvider = await this.config.resolveAudioProvider();
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        const result = this.createFailedResult(
          errorMsg,
          this.config.audioProvider ?? 'audio',
          options?.model ?? this.config.audioModel ?? 'unknown',
        );
        result.processingTimeMs = Math.round(performance.now() - startTime);
        this.logProcessingResult(result);
        return result;
      }
    }
    // A blank value counts as nothing configured: the default order.
    const provider =
      options?.provider?.trim() || dynamicAudioProvider?.trim() || this.config.audioProvider?.trim() || 'openai';
    const preferredModel = options?.model ?? this.config.audioModel;

    let normalizedAudioPromise: Promise<NormalizedAudioFile> | undefined;
    const getNormalizedAudio = () => {
      normalizedAudioPromise ??= normalizeAudioFileForProvider(filePath, mimeType);
      return normalizedAudioPromise;
    };

    const attempts = this.buildTranscriptionAttempts(
      provider,
      language,
      options,
      preferredModel,
      getNormalizedAudio,
      filePath,
    );

    let result: ProcessingResult = this.createFailedResult(
      'No transcription attempts configured',
      provider,
      preferredModel ?? 'unknown',
    );
    try {
      for (const attempt of attempts) {
        result = await attempt();
        if (shouldStopAudioFallback(result)) break;
        this.log.warn('Audio transcription attempt failed; trying next fallback', {
          provider: result.provider,
          model: result.model,
          error: result.errorMessage,
        });
      }
    } finally {
      await cleanupNormalizedAudio(normalizedAudioPromise);
    }

    result.processingTimeMs = Math.round(performance.now() - startTime);
    this.applyDurationAndCost(result, durationSeconds);
    this.logProcessingResult(result);

    return result;
  }

  private applyDurationAndCost(result: ProcessingResult, durationSeconds: number | undefined): void {
    if (!result.success || !durationSeconds) return;
    result.duration = durationSeconds;
    if (result.provider === 'openai-compatible') {
      result.costCents = 0;
      return;
    }
    const pricingKey =
      result.provider === 'groq' ? 'groq_whisper' : result.provider === 'gemini' ? 'gemini_audio' : 'openai_whisper';
    const priced = resolvePricingModel(pricingKey, result.model);
    if (!priced || priced.fallback) this.warnUnpricedModel(pricingKey, result.model, priced?.model);
    result.costCents = priced ? calculateCost(pricingKey, priced.model, { durationSeconds }) : 0;
  }

  /** Make a model without its own rate visible instead of silently costing $0 (or an estimate). */
  private warnUnpricedModel(pricingKey: string, model: string, pricedAs: string | undefined): void {
    const key = `${pricingKey}:${model}`;
    if (warnedPricingKeys.has(key)) return;
    warnedPricingKeys.add(key);
    if (pricedAs) {
      this.log.warn('Audio model has no pricing rate; cost estimated with a fallback rate', {
        pricingKey,
        model,
        pricedAs,
      });
    } else {
      this.log.warn('Audio model has no pricing rate; cost recorded as 0', { pricingKey, model });
    }
  }

  private logProcessingResult(result: ProcessingResult): void {
    if (!result.success) {
      this.log.error('Audio transcription failed', { error: result.errorMessage });
      return;
    }
    this.log.info('Audio transcription successful', {
      provider: result.provider,
      model: result.model,
      processingTimeMs: result.processingTimeMs,
      costCents: result.costCents,
    });
  }

  private buildTranscriptionAttempts(
    provider: string,
    language: string,
    options: ProcessOptions | undefined,
    preferredModel: string | undefined,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
    filePath: string,
  ): Array<() => Promise<ProcessingResult>> {
    if (provider === 'openai-compatible') {
      return [
        () => this.transcribeWithOpenAiCompatible(language, options, options?.model, getNormalizedAudio, filePath),
      ];
    }

    if (provider === 'openai') {
      // Bind the preferred model to the lane that can actually serve it:
      // gpt-audio-* is a chat model and 400s on /audio/transcriptions, while
      // transcription models are rejected by /chat/completions.
      const isChatModel = preferredModel?.startsWith('gpt-audio') ?? false;
      const transcribeModel = preferredModel && !isChatModel ? preferredModel : OPENAI_TRANSCRIBE_MODEL;
      const chatModel = preferredModel && isChatModel ? preferredModel : OPENAI_AUDIO_CHAT_MODEL;
      return [
        () => this.transcribeWithOpenAiTranscriptions(language, options, transcribeModel, getNormalizedAudio),
        () => this.transcribeWithOpenAiAudioChat(language, options, chatModel, getNormalizedAudio),
        () => this.transcribeWithGemini(language, options, this.resolveGeminiAudioModel(undefined), getNormalizedAudio),
        () => this.transcribeWithGroq(language, getNormalizedAudio),
      ];
    }

    if (provider === 'gemini') {
      return [
        () =>
          this.transcribeWithGemini(
            language,
            options,
            this.resolveGeminiAudioModel(options?.model),
            getNormalizedAudio,
          ),
        () => this.transcribeWithOpenAiTranscriptions(language, options, OPENAI_TRANSCRIBE_MODEL, getNormalizedAudio),
        () => this.transcribeWithGroq(language, getNormalizedAudio),
      ];
    }

    if (provider === 'groq') {
      return [
        () => this.transcribeWithGroq(language, getNormalizedAudio),
        () =>
          this.transcribeWithOpenAiTranscriptions(
            language,
            options,
            preferredModel ?? OPENAI_TRANSCRIBE_MODEL,
            getNormalizedAudio,
          ),
      ];
    }

    // An unrecognised name (a typo, say) fails the job instead of sending the audio to a vendor
    // nobody chose (#1935).
    return [
      async () =>
        this.createFailedResult(
          `Unknown STT provider "${provider}". Use one of: ${KNOWN_AUDIO_PROVIDERS.join(', ')}.`,
          provider,
          preferredModel ?? 'unknown',
        ),
    ];
  }

  /**
   * Resolve the model for a Gemini transcription attempt.
   *
   * `config.audioModel` is the OpenAI-chat model and must never leak into Gemini
   * — that leak made WhatsApp voice notes fail as `provider:gemini model:gpt-audio-mini`.
   * A per-call override is honored only when it targets Gemini; otherwise fall back
   * to the configured Gemini model, then the built-in default.
   */
  private resolveGeminiAudioModel(optionModel: string | undefined): string {
    if (optionModel?.startsWith('gemini')) return optionModel;
    return this.config.geminiAudioModel ?? GEMINI_AUDIO_MODEL;
  }

  private async transcribeWithOpenAiAudioChat(
    language: string,
    options: ProcessOptions | undefined,
    model: string,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
  ): Promise<ProcessingResult> {
    if (!this.config.openaiApiKey) {
      return this.createFailedResult('OpenAI client not configured (missing API key)', 'openai', model);
    }
    const timeouts = getMediaTimeouts();
    try {
      const text = await this.executeWithResilience(
        'openai',
        async () => {
          const normalized = await getNormalizedAudio();
          const audio = await fs.readFile(normalized.filePath);
          const response = await fetch(OPENAI_CHAT_COMPLETIONS_URL, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${this.config.openaiApiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              model,
              messages: [
                {
                  role: 'user',
                  content: [
                    {
                      type: 'text',
                      text: buildPrompt(language, options, this.config.audioPrompt, this.config.audioGlossary),
                    },
                    {
                      type: 'input_audio',
                      input_audio: {
                        data: audio.toString('base64'),
                        format: normalized.format === 'wav' ? 'wav' : 'mp3',
                      },
                    },
                  ],
                },
              ],
              temperature: 0,
            }),
          });
          if (!response.ok) throw new Error(`OpenAI audio chat error (${response.status}): ${await response.text()}`);
          const data = (await response.json()) as { choices?: Array<{ message?: { content?: unknown } }> };
          return extractText(data.choices?.[0]?.message?.content);
        },
        { timeoutMs: timeouts.audioTimeoutMs },
      );
      // Chat models reply conversationally instead of failing when the audio
      // is unusable; that must surface as a failure so the chain continues.
      const rejection = detectInvalidTranscription(text);
      if (rejection) return this.createFailedResult(rejection, 'openai', model);
      return this.createSuccessResult(text, 'openai', model, language);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return this.createFailedResult(errorMsg, 'openai', model);
    }
  }

  private async resolveOpenAICompatibleConfig(): Promise<OpenAICompatibleConfig> {
    if (this.config.resolveOpenAICompatible) {
      return (await this.config.resolveOpenAICompatible('audio')) ?? {};
    }
    return {
      baseUrl: this.config.openaiCompatibleBaseUrl,
      apiKey: this.config.openaiCompatibleApiKey,
      sttModel: this.config.openaiCompatibleSttModel,
      visionModel: this.config.openaiCompatibleVisionModel,
    };
  }

  private async resolveOpenAICompatibleForRetry(signal: AbortSignal): Promise<OpenAICompatibleConfig> {
    try {
      const compat = await raceWithAbort(this.resolveOpenAICompatibleConfig(), signal);
      if (signal.aborted) {
        throw toAbortError(signal);
      }
      return compat;
    } catch (error) {
      if (signal.aborted) {
        throw new PairingResolutionTimeoutError(toAbortError(signal).message);
      }
      throw new PairingResolutionError(error instanceof Error ? error.message : String(error));
    }
  }

  private validateOpenAICompatibleConfig(
    compat: OpenAICompatibleConfig,
    modelOverride: string | undefined,
  ): { ok: true; baseUrl: string; apiKey: string; model: string } | { ok: false; message: string; model: string } {
    const baseUrl = compat.baseUrl?.trim();
    const apiKey = compat.apiKey?.trim();
    const resolvedModel = (modelOverride ?? compat.sttModel)?.trim();

    if (!baseUrl || !apiKey) {
      return {
        ok: false,
        message: 'OpenAI-compatible client not configured (missing base URL or API key)',
        model: resolvedModel || 'unknown',
      };
    }
    if (!resolvedModel) {
      return {
        ok: false,
        message: 'OpenAI-compatible STT not configured (missing model)',
        model: 'unknown',
      };
    }
    return { ok: true, baseUrl, apiKey, model: resolvedModel };
  }

  private async runOpenAICompatibleTranscriptionAttempt(
    language: string,
    options: ProcessOptions | undefined,
    modelOverride: string | undefined,
    normalized: NormalizedAudioFile,
    fileBuffer: ArrayBuffer,
    attemptTimeoutMs: number,
    initialCompat: OpenAICompatibleConfig | undefined,
    onModelResolved: (model: string) => void,
  ): Promise<{ text: string; model: string }> {
    const controller = new AbortController();
    const timer =
      attemptTimeoutMs > 0
        ? setTimeout(() => {
            controller.abort(new Error(`Operation timed out after ${attemptTimeoutMs}ms`));
          }, attemptTimeoutMs)
        : undefined;

    try {
      const compat = initialCompat ?? (await this.resolveOpenAICompatibleForRetry(controller.signal));
      // Check cancellation immediately after credential resolution so an abandoned
      // attempt never sends a request to the provider.
      if (controller.signal.aborted) {
        throw toAbortError(controller.signal);
      }

      const validated = this.validateOpenAICompatibleConfig(compat, modelOverride);
      if (!validated.ok) {
        if (validated.model !== 'unknown') {
          onModelResolved(validated.model);
        }
        throw new OpenAICompatibleConfigError(validated.message, validated.model);
      }
      const { baseUrl, apiKey, model: resolvedModel } = validated;
      onModelResolved(resolvedModel);

      if (controller.signal.aborted) {
        throw toAbortError(controller.signal);
      }
      const data = await requestOpenAICompatibleTranscription({
        baseUrl,
        apiKey,
        model: resolvedModel,
        file: new File([fileBuffer], `audio.${normalized.format}`, { type: normalized.mimeType }) as unknown as Blob,
        fileName: `audio.${normalized.format}`,
        language: language ? (language.toLowerCase() === 'pt-br' ? 'pt' : language) : undefined,
        prompt: composeOpenAICompatiblePrompt({
          prompt: options?.prompt ?? this.config.audioPrompt,
          context: options?.context,
          glossary: options?.glossary?.length ? options.glossary : this.config.audioGlossary,
        }),
        signal: controller.signal,
      });
      return { text: data.text, model: resolvedModel };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async prepareOpenAICompatibleAudio(
    filePath: string,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
    uploadCapBytes: number,
    fallbackModel: string,
  ): Promise<
    { ok: true; normalized: NormalizedAudioFile; fileBuffer: ArrayBuffer } | { ok: false; result: ProcessingResult }
  > {
    try {
      const stats = await fs.stat(filePath);
      if (stats.size > uploadCapBytes) {
        return {
          ok: false,
          result: this.createFailedResult(
            `Audio file exceeds provider upload limit: ${stats.size} bytes > ${uploadCapBytes} bytes`,
            'openai-compatible',
            fallbackModel,
          ),
        };
      }
      const normalized = await getNormalizedAudio();
      const fileBuffer = await Bun.file(normalized.filePath).arrayBuffer();
      if (fileBuffer.byteLength > uploadCapBytes) {
        return {
          ok: false,
          result: this.createFailedResult(
            `Normalized audio still exceeds provider upload limit: ${fileBuffer.byteLength} bytes > ${uploadCapBytes} bytes`,
            'openai-compatible',
            fallbackModel,
          ),
        };
      }
      return { ok: true, normalized, fileBuffer };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { ok: false, result: this.createFailedResult(errorMsg, 'openai-compatible', fallbackModel) };
    }
  }

  private async resolveInitialOpenAICompatibleConfig(
    timeoutMs: number,
    fallbackModel: string,
  ): Promise<
    { ok: true; compat: OpenAICompatibleConfig; startedAt: number } | { ok: false; result: ProcessingResult }
  > {
    // Resolve the initial credential outside the openai-compatible circuit breaker and
    // retry wrapper so a pairing refresh failure is neither retried as transient in the
    // same job nor counted against the media provider's circuit breaker.
    const startedAt = performance.now();
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            controller.abort(new Error(`Operation timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : undefined;
    try {
      const compat = await raceWithAbort(this.resolveOpenAICompatibleConfig(), controller.signal);
      if (controller.signal.aborted) {
        throw toAbortError(controller.signal);
      }
      return { ok: true, compat, startedAt };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return { ok: false, result: this.createFailedResult(errorMsg, 'openai-compatible', fallbackModel) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private mapOpenAICompatibleError(error: unknown, lastResolvedModel: string): ProcessingResult {
    if (error instanceof OpenAICompatibleConfigError) {
      return this.createFailedResult(error.message, 'openai-compatible', error.model);
    }
    if (error instanceof PairingResolutionError) {
      return this.createFailedResult(error.originalMessage, 'openai-compatible', lastResolvedModel);
    }
    const errorMsg = error instanceof Error ? error.message : String(error);
    return this.createFailedResult(errorMsg, 'openai-compatible', lastResolvedModel);
  }

  private async transcribeWithOpenAiCompatible(
    language: string,
    options: ProcessOptions | undefined,
    modelOverride: string | undefined,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
    filePath: string,
  ): Promise<ProcessingResult> {
    let lastResolvedModel = modelOverride?.trim() || this.config.openaiCompatibleSttModel?.trim() || 'unknown';
    const maxBytes = (this.config.maxFileSizeMb ?? 25) * 1024 * 1024;
    const uploadCapBytes = Math.min(maxBytes, MAX_AUDIO_UPLOAD_BYTES);

    // If the circuit is already open, short-circuit via the resilience wrapper without
    // normalizing audio or triggering a pairing refresh.
    if (this.getCircuitBreaker('openai-compatible').getState() === 'open') {
      try {
        await this.executeWithResilience(
          'openai-compatible',
          async () => {
            throw new Error('Circuit breaker expected to short-circuit');
          },
          { timeoutMs: 0 },
        );
      } catch (error) {
        return this.mapOpenAICompatibleError(error, lastResolvedModel);
      }
    }

    const prepared = await this.prepareOpenAICompatibleAudio(
      filePath,
      getNormalizedAudio,
      uploadCapBytes,
      lastResolvedModel,
    );
    if (!prepared.ok) return prepared.result;

    const timeouts = getMediaTimeouts();
    const initial = await this.resolveInitialOpenAICompatibleConfig(timeouts.audioTimeoutMs, lastResolvedModel);
    if (!initial.ok) return initial.result;

    // Validate configuration before entering resilience so missing key/URL/model
    // records neither a provider success nor a provider failure on the shared breaker.
    const initialValidation = this.validateOpenAICompatibleConfig(initial.compat, modelOverride);
    if (!initialValidation.ok) {
      return this.createFailedResult(initialValidation.message, 'openai-compatible', initialValidation.model);
    }
    lastResolvedModel = initialValidation.model;

    let attemptIndex = 0;
    try {
      const outcome = await this.executeWithResilience(
        'openai-compatible',
        () => {
          const currentAttempt = attemptIndex++;
          const attemptTimeoutMs =
            currentAttempt === 0 && timeouts.audioTimeoutMs > 0
              ? Math.max(1, timeouts.audioTimeoutMs - (performance.now() - initial.startedAt))
              : timeouts.audioTimeoutMs;
          return this.runOpenAICompatibleTranscriptionAttempt(
            language,
            options,
            modelOverride,
            prepared.normalized,
            prepared.fileBuffer,
            attemptTimeoutMs,
            currentAttempt === 0 ? initial.compat : undefined,
            (model) => {
              lastResolvedModel = model;
            },
          );
        },
        {
          timeoutMs: 0,
          shouldCountFailure: (error) =>
            !(
              error instanceof PairingResolutionError ||
              error instanceof PairingResolutionTimeoutError ||
              error instanceof OpenAICompatibleConfigError
            ),
        },
      );
      return this.createSuccessResult(outcome.text, 'openai-compatible', outcome.model, language);
    } catch (error) {
      return this.mapOpenAICompatibleError(error, lastResolvedModel);
    }
  }

  private async transcribeWithOpenAiTranscriptions(
    language: string,
    options: ProcessOptions | undefined,
    model: string,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
  ): Promise<ProcessingResult> {
    if (!this.config.openaiApiKey) {
      return this.createFailedResult('OpenAI client not configured (missing API key)', 'openai', model);
    }
    const timeouts = getMediaTimeouts();
    try {
      const text = await this.executeWithResilience(
        'openai',
        async () => {
          const normalized = await getNormalizedAudio();
          const fileBuffer = await Bun.file(normalized.filePath).arrayBuffer();
          const form = new FormData();
          form.append(
            'file',
            new File([fileBuffer], `audio.${normalized.format}`, { type: normalized.mimeType }) as unknown as Blob,
          );
          form.append('model', model);
          form.append('response_format', 'json');
          if (language) form.append('language', language.toLowerCase() === 'pt-br' ? 'pt' : language);
          form.append('prompt', buildPrompt(language, options, this.config.audioPrompt, this.config.audioGlossary));
          const response = await fetch(OPENAI_TRANSCRIPTIONS_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${this.config.openaiApiKey}` },
            body: form,
          });
          if (!response.ok)
            throw new Error(`OpenAI transcription error (${response.status}): ${await response.text()}`);
          const data = (await response.json()) as { text?: string };
          return data.text ?? '';
        },
        { timeoutMs: timeouts.audioTimeoutMs },
      );
      return this.createSuccessResult(text, 'openai', model, language);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return this.createFailedResult(errorMsg, 'openai', model);
    }
  }

  private async transcribeWithGemini(
    language: string,
    options: ProcessOptions | undefined,
    model: string,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
  ): Promise<ProcessingResult> {
    if (!this.config.geminiApiKey) {
      return this.createFailedResult('Gemini client not configured (missing API key)', 'gemini', model);
    }
    const timeouts = getMediaTimeouts();
    try {
      const text = await this.executeWithResilience(
        'gemini',
        async () => {
          const normalized = await getNormalizedAudio();
          const fileBuffer = await Bun.file(normalized.filePath).arrayBuffer();
          const url = `${GEMINI_GENERATE_URL}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.config.geminiApiKey ?? '')}`;
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [
                {
                  role: 'user',
                  parts: [
                    { text: buildPrompt(language, options, this.config.audioPrompt, this.config.audioGlossary) },
                    {
                      inlineData: {
                        data: Buffer.from(fileBuffer).toString('base64'),
                        mimeType: normalizeGeminiAudioMimeType(normalized.mimeType),
                      },
                    },
                  ],
                },
              ],
            }),
          });
          if (!response.ok)
            throw new Error(`Gemini transcription error (${response.status}): ${await response.text()}`);
          const data = (await response.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('\n') ?? '';
        },
        { timeoutMs: timeouts.audioTimeoutMs },
      );
      return this.createSuccessResult(text, 'gemini', model, language);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      return this.createFailedResult(errorMsg, 'gemini', model);
    }
  }

  private async transcribeWithGroq(
    language: string,
    getNormalizedAudio: () => Promise<NormalizedAudioFile>,
  ): Promise<ProcessingResult> {
    const client = this.getGroqClient();
    if (!client)
      return this.createFailedResult('Groq client not configured (missing API key)', 'groq', GROQ_WHISPER_MODEL);
    const timeouts = getMediaTimeouts();

    try {
      const text = await this.executeWithResilience(
        'groq',
        async () => {
          const normalized = await getNormalizedAudio();
          const filename = `audio.${normalized.format}`;
          const fileBuffer = await Bun.file(normalized.filePath).arrayBuffer();
          const file = new File([fileBuffer], filename, { type: normalized.mimeType });
          const transcription = await client.audio.transcriptions.create({
            file: file as unknown as Uploadable,
            model: GROQ_WHISPER_MODEL,
            language: language.toLowerCase() === 'pt-br' ? 'pt' : language,
            response_format: 'text',
          });
          return typeof transcription === 'string' ? transcription : ((transcription as { text?: string }).text ?? '');
        },
        { timeoutMs: timeouts.audioTimeoutMs },
      );
      return this.createSuccessResult(text, 'groq', GROQ_WHISPER_MODEL, language);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const isCircuit = this.isCircuitOpen(error);
      this.log.error('Groq transcription error', { error: errorMsg, circuitOpen: isCircuit });
      return this.createFailedResult(errorMsg, 'groq', GROQ_WHISPER_MODEL);
    }
  }

  private createSuccessResult(text: string, provider: string, model: string, language: string): ProcessingResult {
    const content = text.trim();
    // An empty transcript must not become a chain-stopping success.
    if (!content) return this.createFailedResult('Transcription returned empty text', provider, model);
    return {
      success: true,
      content,
      contentFormat: 'text',
      processingType: 'transcription',
      provider,
      model,
      processingTimeMs: 0,
      language,
      costCents: 0,
    };
  }

  private estimateDuration(filePath: string): number | undefined {
    try {
      const stats = statSync(filePath);
      const estimatedSeconds = Math.round(stats.size / 2000);
      return Math.max(1, estimatedSeconds);
    } catch {
      return undefined;
    }
  }
}

/** One request to an OpenAI-compatible `/audio/transcriptions` endpoint. */
export interface OpenAICompatibleTranscriptionRequest {
  /** Server base URL, e.g. `https://stt.example.com/v1` (trailing slashes ignored). */
  baseUrl: string;
  /** Bearer credential: static key or paired install token. */
  apiKey: string;
  model: string;
  file: Blob;
  fileName: string;
  /** Language hint passed through as-is (callers map it to the server's code). */
  language?: string;
  prompt?: string;
  /** `verbose_json` asks for segment timestamps; defaults to `json`. */
  responseFormat?: 'json' | 'verbose_json';
  signal?: AbortSignal;
}

/** The server's answer, validated before anything reads it. Null fields count as absent. */
const OpenAICompatibleTranscriptionResponseSchema = z.object({
  text: z.string(),
  language: z.string().nullish(),
  segments: z
    .array(
      z.object({
        text: z.string().nullish(),
        start: z.number().nullish(),
        end: z.number().nullish(),
      }),
    )
    .nullish(),
});

export interface OpenAICompatibleTranscription {
  text: string;
  language?: string;
  segments?: Array<{ text?: string; start?: number; end?: number }>;
}

/** Fixed message for an answer that does not match the schema; the body never reaches it. */
const UNEXPECTED_TRANSCRIPTION_RESPONSE = 'OpenAI-compatible transcription returned an unexpected response';

/**
 * The prompt for an OpenAI-compatible transcription server: the caller's prompt, then the context
 * and glossary hints, each bounded. Unlike `buildPrompt` it adds no default instruction, so without
 * a prompt or hints the request carries no prompt.
 */
export function composeOpenAICompatiblePrompt(
  hints: Pick<ProcessOptions, 'prompt' | 'context' | 'glossary'>,
): string | undefined {
  const parts: string[] = [];
  const prompt = hints.prompt?.trim();
  if (prompt) parts.push(prompt);
  const context = hints.context?.trim();
  if (context) parts.push(`Context: ${context.slice(0, MAX_COMPATIBLE_CONTEXT_CHARS)}`);
  const terms = (hints.glossary ?? []).map((term) => term.trim()).filter(Boolean);
  if (terms.length > 0) parts.push(`Glossary: ${terms.join(', ').slice(0, MAX_COMPATIBLE_GLOSSARY_CHARS)}`);
  return parts.length > 0 ? parts.join('\n\n').slice(0, MAX_COMPATIBLE_PROMPT_CHARS) : undefined;
}

/**
 * Send audio to an OpenAI-compatible transcription server. Shared by the media job and the
 * API's `openai-compatible` STT provider so both talk to the server the same way. Throws on a
 * non-2xx answer or an answer that fails the schema; never falls back to another server. Error
 * messages carry the HTTP status only: the server's body may echo the credential.
 */
export async function requestOpenAICompatibleTranscription(
  request: OpenAICompatibleTranscriptionRequest,
): Promise<OpenAICompatibleTranscription> {
  const endpoint = `${request.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', request.file, request.fileName);
  form.append('model', request.model);
  form.append('response_format', request.responseFormat ?? 'json');
  if (request.responseFormat === 'verbose_json') form.append('timestamp_granularities[]', 'segment');
  if (request.language) form.append('language', request.language);
  if (request.prompt) form.append('prompt', request.prompt.slice(0, MAX_COMPATIBLE_PROMPT_CHARS));

  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { Authorization: `Bearer ${request.apiKey}` },
    body: form,
    signal: request.signal,
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`OpenAI-compatible transcription failed (HTTP ${response.status})`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    // A timeout or abort while the body arrives keeps its own error so the retry still applies;
    // only a body that is not JSON becomes the fixed message.
    if (request.signal?.aborted) throw toAbortError(request.signal);
    if (error instanceof Error && error.name === 'AbortError') throw error;
    throw new Error(UNEXPECTED_TRANSCRIPTION_RESPONSE);
  }
  const parsed = OpenAICompatibleTranscriptionResponseSchema.safeParse(body);
  if (!parsed.success) throw new Error(UNEXPECTED_TRANSCRIPTION_RESPONSE);
  const data = parsed.data;
  return {
    text: data.text,
    language: data.language ?? undefined,
    segments: data.segments?.map((s) => ({
      text: s.text ?? undefined,
      start: s.start ?? undefined,
      end: s.end ?? undefined,
    })),
  };
}

function shouldStopAudioFallback(result: ProcessingResult): boolean {
  return result.success || Boolean(result.errorMessage?.includes('exceeds provider upload limit'));
}

async function cleanupNormalizedAudio(normalizedAudioPromise: Promise<NormalizedAudioFile> | undefined): Promise<void> {
  if (!normalizedAudioPromise) return;
  try {
    const normalized = await normalizedAudioPromise;
    if (normalized.cleanupPath) await fs.rm(normalized.cleanupPath, { recursive: true, force: true });
  } catch {
    // normalizeAudioFileForProvider already cleans up failed temp dirs.
  }
}

function buildPrompt(
  language: string,
  options?: ProcessOptions,
  defaultPrompt?: string,
  defaultGlossary?: string[],
): string {
  const parts: string[] = [];
  if (options?.prompt || defaultPrompt) parts.push((options?.prompt ?? defaultPrompt ?? '').trim());
  else if (language.toLowerCase().startsWith('pt')) {
    parts.push(
      'Transcreva literalmente em pt-BR informal. Pode haver code-switching.',
      'Retorne apenas a transcrição, sem resumo, tradução, preâmbulo ou explicação.',
      'Use contexto/glossário só para desambiguar nomes, acrônimos, comandos e produtos; não invente se não for acusticamente plausível.',
    );
  } else {
    parts.push(
      'Transcribe the audio verbatim. Return only the transcript text. Do not summarize, translate, explain, or add a preamble.',
    );
  }
  if (options?.context) parts.push(`Context: ${options.context}`);
  const glossary = options?.glossary?.length ? options.glossary : defaultGlossary;
  if (glossary?.length) parts.push(`Glossary: ${glossary.join(', ')}`);
  return parts.join('\n\n').slice(0, 4000);
}

function extractText(content: unknown): string {
  let raw = '';
  if (typeof content === 'string') raw = content;
  else if (Array.isArray(content))
    raw = content
      .map((part) => (typeof part === 'object' && part ? ((part as { text?: string }).text ?? '') : ''))
      .join('\n');
  raw = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(raw) as { text?: string; transcription?: string; transcript?: string };
    return (parsed.text ?? parsed.transcription ?? parsed.transcript ?? raw).trim();
  } catch {
    return raw;
  }
}

interface NormalizedAudioFile {
  filePath: string;
  mimeType: string;
  format: 'mp3' | 'wav';
  cleanupPath?: string;
}

async function normalizeAudioFileForProvider(filePath: string, mimeType: string): Promise<NormalizedAudioFile> {
  const format = toOpenAiAudioFormat(mimeType);
  const stats = statSync(filePath);
  if ((format === 'mp3' || format === 'wav') && stats.size <= PROVIDER_AUDIO_TARGET_BYTES) {
    return { filePath, mimeType: format === 'wav' ? 'audio/wav' : 'audio/mpeg', format };
  }

  const dir = await fs.mkdtemp(join(tmpdir(), 'omni-provider-audio-'));
  const output = join(dir, `${basename(filePath)}.provider.mp3`);
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        filePath,
        '-vn',
        '-acodec',
        'libmp3lame',
        '-b:a',
        '32k',
        '-ar',
        '24000',
        '-ac',
        '1',
        output,
      ],
      {
        timeout: 5 * 60_000,
      },
    );
    const normalizedStats = await fs.stat(output);
    if (normalizedStats.size > PROVIDER_AUDIO_TARGET_BYTES) {
      throw new Error(
        `Normalized audio still exceeds provider upload limit: ${normalizedStats.size} bytes > ${PROVIDER_AUDIO_TARGET_BYTES} bytes`,
      );
    }
    return { filePath: output, mimeType: 'audio/mpeg', format: 'mp3', cleanupPath: dir };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
}

function toOpenAiAudioFormat(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() ?? 'audio/ogg';
  if (lower === 'audio/mpeg' || lower === 'audio/mp3') return 'mp3';
  if (lower === 'audio/wav' || lower === 'audio/x-wav') return 'wav';
  if (lower === 'audio/ogg' || lower === 'audio/opus') return 'ogg';
  if (lower === 'audio/webm') return 'webm';
  if (lower === 'audio/mp4' || lower === 'audio/m4a' || lower === 'audio/x-m4a') return 'mp4';
  if (lower === 'audio/flac') return 'flac';
  return 'ogg';
}

function normalizeGeminiAudioMimeType(mimeType: string): string {
  const lower = mimeType.toLowerCase().split(';')[0]?.trim() ?? 'audio/ogg';
  if (lower === 'audio/mpeg') return 'audio/mp3';
  if (lower === 'audio/x-m4a' || lower === 'audio/m4a' || lower === 'audio/mp4') return 'audio/mp4';
  if (lower === 'audio/opus') return 'audio/ogg';
  return lower;
}
