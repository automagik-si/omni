/**
 * Image Processor
 *
 * Generates descriptions for images using Gemini Vision (primary) with OpenAI fallback.
 *
 * Uses centralized retry + circuit breaker for resilience.
 */

import { readFileSync } from 'node:fs';
import { type GenerativeModel, GoogleGenerativeAI } from '@google/generative-ai';
import OpenAI from 'openai';

import { GEMINI_MODEL as DEFAULT_GEMINI_MEDIA, OPENAI_VISION_MODEL as DEFAULT_OPENAI_VISION } from '../models';
import { calculateCost } from '../pricing';
import { IMAGE_DESCRIPTION_PROMPT } from '../prompts';
import type { OpenAICompatibleConfig, ProcessOptions, ProcessingResult } from '../types';
import { getMediaTimeouts } from '../types';
import { BaseProcessor } from './base';

/**
 * Multiplier applied to the per-attempt timeout when we do the
 * one-shot extended retry after a timeout failure. See issue #478.
 */
const EXTENDED_TIMEOUT_MULTIPLIER = 2;

/**
 * Check if an error's message indicates a timeout (as opposed to
 * rate limits, network errors, or circuit-open).
 */
function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message.toLowerCase();
  return msg.includes('timed out') || msg.includes('timeout');
}

class OpenAICompatibleVisionConfigError extends Error {
  constructor(
    message: string,
    readonly model: string,
  ) {
    super(message);
    this.name = 'OpenAICompatibleVisionConfigError';
  }
}

class PairingVisionResolutionError extends Error {
  constructor(readonly originalMessage: string) {
    super('Pairing credential resolution failed');
    this.name = 'PairingVisionResolutionError';
  }
}

/**
 * Attempt timeout that fired while the retry credential was still being resolved, before any
 * provider request. Keeps the timeout message (so it stays transient) but is left out of the
 * openai-compatible breaker and health accounting.
 */
class PairingVisionResolutionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PairingVisionResolutionTimeoutError';
  }
}

function toAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Operation aborted');
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(toAbortError(signal));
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

async function withAttemptAbort<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer =
    timeoutMs > 0
      ? setTimeout(() => controller.abort(new Error(`Operation timed out after ${timeoutMs}ms`)), timeoutMs)
      : undefined;
  try {
    return await fn(controller.signal);
  } catch (error) {
    if (controller.signal.aborted && !(error instanceof PairingVisionResolutionTimeoutError)) {
      throw toAbortError(controller.signal);
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Image processor using Gemini Vision with OpenAI fallback
 */
export class ImageProcessor extends BaseProcessor {
  readonly name = 'image';
  readonly supportedMimeTypes = [
    'image/*',
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif',
  ] as const;

  private geminiClient: GoogleGenerativeAI | null = null;
  private geminiModel: GenerativeModel | null = null;
  private openaiClient: OpenAI | null = null;

  /** Gemini model for image description: config override -> centralized default */
  private get geminiModelId(): string {
    return this.config.geminiVisionModel ?? DEFAULT_GEMINI_MEDIA;
  }

  /** OpenAI vision model for the fallback lane: config override -> centralized default */
  private get openaiVisionModelId(): string {
    return this.config.openaiVisionModel ?? DEFAULT_OPENAI_VISION;
  }

  /** Resolve OpenAI-compatible vision settings and bearer credential per message. */
  private async resolveOpenAICompatibleConfig(): Promise<OpenAICompatibleConfig> {
    if (this.config.resolveOpenAICompatible) {
      return (await this.config.resolveOpenAICompatible('image')) ?? {};
    }
    return {
      baseUrl: this.config.openaiCompatibleBaseUrl,
      apiKey: this.config.openaiCompatibleApiKey,
      sttModel: this.config.openaiCompatibleSttModel,
      visionModel: this.config.openaiCompatibleVisionModel,
    };
  }

  /** Whether all three opt-in OpenAI-compatible vision settings are configured. */
  private hasOpenAICompatibleVision(compat: OpenAICompatibleConfig): boolean {
    return Boolean(compat.baseUrl?.trim() && compat.apiKey?.trim() && compat.visionModel?.trim());
  }

  /**
   * Get lazy-initialized Gemini model
   */
  private getGeminiModel(): GenerativeModel | null {
    if (!this.geminiModel && this.config.geminiApiKey) {
      this.geminiClient = new GoogleGenerativeAI(this.config.geminiApiKey);
      this.geminiModel = this.geminiClient.getGenerativeModel({ model: this.geminiModelId });
      this.log.info('Gemini model initialized');
    }
    return this.geminiModel;
  }

  /**
   * Get lazy-initialized OpenAI client (fallback)
   */
  private getOpenAIClient(): OpenAI | null {
    if (!this.openaiClient && this.config.openaiApiKey) {
      this.openaiClient = new OpenAI({ apiKey: this.config.openaiApiKey });
      this.log.info('OpenAI client initialized (fallback)');
    }
    return this.openaiClient;
  }

  /**
   * Build a per-request OpenAI-compatible client with the freshly resolved
   * baseURL and bearer credential (never cached across requests so rotated
   * pairing tokens and setting updates take effect immediately).
   */
  private createOpenAICompatibleClient(compat: OpenAICompatibleConfig): OpenAI | null {
    if (!this.hasOpenAICompatibleVision(compat)) {
      return null;
    }
    return new OpenAI({
      apiKey: compat.apiKey?.trim(),
      baseURL: compat.baseUrl?.trim().replace(/\/+$/, ''),
      // Disable SDK-internal retries so executeWithResilience owns every retry
      // and re-resolves credentials, endpoint, and model before each attempt.
      maxRetries: 0,
    });
  }

  private async resolveOpenAICompatibleSafely(): Promise<{ compat: OpenAICompatibleConfig; error?: string }> {
    try {
      const compat = await withAttemptAbort(getMediaTimeouts().imageTimeoutMs, async (signal) => {
        const resolved = await raceWithAbort(this.resolveOpenAICompatibleConfig(), signal);
        if (signal.aborted) throw toAbortError(signal);
        return resolved;
      });
      return { compat };
    } catch (error) {
      return { compat: {}, error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async resolveOpenAICompatibleForRetry(signal: AbortSignal): Promise<OpenAICompatibleConfig> {
    try {
      const compat = await raceWithAbort(this.resolveOpenAICompatibleConfig(), signal);
      if (signal.aborted) throw toAbortError(signal);
      return compat;
    } catch (error) {
      if (signal.aborted) throw new PairingVisionResolutionTimeoutError(toAbortError(signal).message);
      throw new PairingVisionResolutionError(error instanceof Error ? error.message : String(error));
    }
  }

  async process(filePath: string, mimeType: string, options?: ProcessOptions): Promise<ProcessingResult> {
    const startTime = performance.now();

    const basePrompt = options?.prompt ?? IMAGE_DESCRIPTION_PROMPT;
    const prompt = options?.caption ? `${basePrompt}\n\nAdditional context (caption): ${options.caption}` : basePrompt;

    // Read file once we know a vision provider may run (resolve dynamic compat first)
    let result: ProcessingResult | undefined;
    const compatResult = await this.resolveOpenAICompatibleSafely();
    const hasCompat = Boolean(compatResult.error || this.hasOpenAICompatibleVision(compatResult.compat));

    // Check if any vision API is configured
    if (!hasCompat && !this.config.geminiApiKey && !this.config.openaiApiKey) {
      return this.createFailedResult('No vision API configured (missing Gemini or OpenAI API key)', 'none', 'none');
    }

    // Read file
    const imageData = readFileSync(filePath);

    if (compatResult.error) {
      result = this.createFailedResult(
        compatResult.error,
        'openai-compatible',
        this.config.openaiCompatibleVisionModel?.trim() || 'unknown',
      );
    } else if (hasCompat) {
      // When all three OpenAI-compatible vision settings are configured, that server is the only
      // vision lane. Installs that leave them unset keep today's Gemini -> OpenAI order unchanged.
      result = await this.describeWithOpenAICompatible(compatResult.compat, imageData, mimeType, prompt);
    }

    // The OpenAI-compatible lane never hands the image to another vendor: its failure is the
    // job's failure (#1915).
    if (result) {
      return this.finishProcessing(result, startTime);
    }

    // Try Gemini (primary)
    if (this.config.geminiApiKey) {
      result = await this.describeWithGemini(imageData, mimeType, prompt);
    }

    // If still unsuccessful and we have OpenAI configured, try fallback
    if (!result?.success && this.config.openaiApiKey) {
      if (result) {
        this.log.info('Previous vision provider failed, trying OpenAI fallback...');
      }
      result = await this.describeWithOpenAI(imageData, mimeType, prompt);
    }

    return this.finishProcessing(
      result ?? this.createFailedResult('No vision API configured (missing Gemini or OpenAI API key)', 'none', 'none'),
      startTime,
    );
  }

  /** Stamp the processing time on the final result and log its outcome. */
  private finishProcessing(finalResult: ProcessingResult, startTime: number): ProcessingResult {
    finalResult.processingTimeMs = Math.round(performance.now() - startTime);

    if (finalResult.success) {
      this.log.info('Image description successful', {
        provider: finalResult.provider,
        model: finalResult.model,
        processingTimeMs: finalResult.processingTimeMs,
        costCents: finalResult.costCents,
      });
    } else {
      this.log.error('Image description failed', { error: finalResult.errorMessage });
    }

    return finalResult;
  }

  /**
   * Describe image using Gemini Vision API with retry + circuit breaker.
   *
   * On timeout, makes ONE additional attempt with an extended timeout
   * (EXTENDED_TIMEOUT_MULTIPLIER × the configured per-attempt timeout)
   * before giving up. This catches the long-tail of complex/large images
   * that need >30s to describe (issue #478).
   */
  private async describeWithGemini(imageData: Buffer, mimeType: string, prompt: string): Promise<ProcessingResult> {
    const model = this.getGeminiModel();
    if (!model) {
      return this.createFailedResult('Gemini not configured (missing API key)', 'google', this.geminiModelId);
    }

    const timeouts = getMediaTimeouts();

    const runGemini = async (timeoutMs: number) =>
      this.executeWithResilience(
        'gemini',
        async () => {
          const result = await model.generateContent([
            {
              inlineData: {
                mimeType: this.normalizeGeminiMimeType(mimeType),
                data: imageData.toString('base64'),
              },
            },
            { text: prompt },
          ]);

          const response = result.response;
          const usageMetadata = response.usageMetadata;

          return {
            text: response.text(),
            inputTokens: usageMetadata?.promptTokenCount ?? 0,
            outputTokens: usageMetadata?.candidatesTokenCount ?? 0,
          };
        },
        { timeoutMs },
      );

    try {
      let callResult: Awaited<ReturnType<typeof runGemini>>;
      try {
        callResult = await runGemini(timeouts.imageTimeoutMs);
      } catch (firstError) {
        // One-shot extended-timeout retry on timeout failures only.
        // Circuit-open errors short-circuit — no point extending.
        if (isTimeoutError(firstError) && !this.isCircuitOpen(firstError)) {
          const extendedMs = timeouts.imageTimeoutMs * EXTENDED_TIMEOUT_MULTIPLIER;
          this.log.warn('Gemini vision timed out, retrying with extended timeout', {
            initialTimeoutMs: timeouts.imageTimeoutMs,
            extendedTimeoutMs: extendedMs,
          });
          callResult = await runGemini(extendedMs);
        } else {
          throw firstError;
        }
      }

      const { text, inputTokens, outputTokens } = callResult;

      const costCents = calculateCost('gemini_vision', this.geminiModelId, {
        inputTokens,
        outputTokens,
      });

      return {
        success: true,
        content: text.trim(),
        contentFormat: 'text',
        processingType: 'description',
        provider: 'google',
        model: this.geminiModelId,
        processingTimeMs: 0,
        inputTokens,
        outputTokens,
        costCents,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      const isCircuit = this.isCircuitOpen(error);
      this.log.error('Gemini description error', { error: errorMsg, circuitOpen: isCircuit });
      return this.createFailedResult(errorMsg, 'google', this.geminiModelId);
    }
  }

  /**
   * Describe image using an admin-configured OpenAI-compatible server with retry + circuit breaker.
   * Re-resolves the credential, endpoint, and vision model before each retry attempt so rotated
   * pairing tokens and setting changes take effect between attempts (static-key precedence kept).
   */
  private async describeWithOpenAICompatible(
    initialCompat: OpenAICompatibleConfig,
    imageData: Buffer,
    mimeType: string,
    prompt: string,
  ): Promise<ProcessingResult> {
    const timeouts = getMediaTimeouts();
    const base64Data = imageData.toString('base64');
    const dataUrl = `data:${mimeType};base64,${base64Data}`;
    let lastResolvedModel = initialCompat.visionModel?.trim() || 'unknown';
    let attemptIndex = 0;

    try {
      const { text, inputTokens, outputTokens, model } = await this.executeWithResilience(
        'openai-compatible',
        () =>
          withAttemptAbort(timeouts.imageTimeoutMs, async (signal) => {
            const currentAttempt = attemptIndex++;
            const compat = currentAttempt === 0 ? initialCompat : await this.resolveOpenAICompatibleForRetry(signal);
            if (signal.aborted) throw toAbortError(signal);

            const resolvedModel = compat.visionModel?.trim();
            if (resolvedModel) lastResolvedModel = resolvedModel;
            const client = this.createOpenAICompatibleClient(compat);
            if (!client || !resolvedModel) {
              throw new OpenAICompatibleVisionConfigError(
                'OpenAI-compatible vision client not configured (missing base URL, API key, or vision model)',
                resolvedModel || 'unknown',
              );
            }

            if (signal.aborted) throw toAbortError(signal);
            const response = await client.chat.completions.create(
              {
                model: resolvedModel,
                messages: [
                  {
                    role: 'user',
                    content: [
                      { type: 'text', text: prompt },
                      { type: 'image_url', image_url: { url: dataUrl, detail: 'high' } },
                    ],
                  },
                ],
                max_completion_tokens: 1024,
              },
              { signal },
            );

            return {
              text: response.choices[0]?.message?.content ?? '',
              inputTokens: response.usage?.prompt_tokens ?? 0,
              outputTokens: response.usage?.completion_tokens ?? 0,
              model: resolvedModel,
            };
          }),
        {
          timeoutMs: 0,
          shouldCountFailure: (error) =>
            !(
              error instanceof PairingVisionResolutionError ||
              error instanceof PairingVisionResolutionTimeoutError ||
              error instanceof OpenAICompatibleVisionConfigError
            ),
        },
      );

      return {
        success: true,
        content: text.trim(),
        contentFormat: 'text',
        processingType: 'description',
        provider: 'openai-compatible',
        model,
        processingTimeMs: 0,
        inputTokens,
        outputTokens,
        costCents: 0,
      };
    } catch (error) {
      if (error instanceof OpenAICompatibleVisionConfigError) {
        return this.createFailedResult(error.message, 'openai-compatible', error.model);
      }
      if (error instanceof PairingVisionResolutionError) {
        return this.createFailedResult(error.originalMessage, 'openai-compatible', lastResolvedModel);
      }
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.log.error('OpenAI-compatible description error', {
        error: errorMsg,
      });
      return this.createFailedResult(errorMsg, 'openai-compatible', lastResolvedModel);
    }
  }

  /**
   * Describe image using OpenAI Vision API (fallback) with retry + circuit breaker
   */
  private async describeWithOpenAI(imageData: Buffer, mimeType: string, prompt: string): Promise<ProcessingResult> {
    const client = this.getOpenAIClient();
    if (!client) {
      return this.createFailedResult(
        'OpenAI client not configured (missing API key)',
        'openai',
        this.openaiVisionModelId,
      );
    }
    return this.describeWithOpenAIClient(client, 'openai', this.openaiVisionModelId, imageData, mimeType, prompt);
  }

  private async describeWithOpenAIClient(
    client: OpenAI,
    provider: 'openai' | 'openai-compatible',
    model: string,
    imageData: Buffer,
    mimeType: string,
    prompt: string,
  ): Promise<ProcessingResult> {
    const timeouts = getMediaTimeouts();

    try {
      const { text, inputTokens, outputTokens } = await this.executeWithResilience(
        provider,
        async () => {
          const base64Data = imageData.toString('base64');
          const dataUrl = `data:${mimeType};base64,${base64Data}`;

          const response = await client.chat.completions.create({
            model,
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: prompt },
                  {
                    type: 'image_url',
                    image_url: {
                      url: dataUrl,
                      detail: 'high',
                    },
                  },
                ],
              },
            ],
            max_completion_tokens: 1024,
          });

          return {
            text: response.choices[0]?.message?.content ?? '',
            inputTokens: response.usage?.prompt_tokens ?? 0,
            outputTokens: response.usage?.completion_tokens ?? 0,
          };
        },
        { timeoutMs: timeouts.imageTimeoutMs },
      );

      const costCents =
        provider === 'openai'
          ? calculateCost('openai_vision', model, {
              inputTokens,
              outputTokens,
            })
          : 0;

      return {
        success: true,
        content: text.trim(),
        contentFormat: 'text',
        processingType: 'description',
        provider,
        model,
        processingTimeMs: 0,
        inputTokens,
        outputTokens,
        costCents,
      };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      this.log.error(`${provider === 'openai' ? 'OpenAI' : 'OpenAI-compatible'} description error`, {
        error: errorMsg,
      });
      return this.createFailedResult(errorMsg, provider, model);
    }
  }

  /**
   * Normalize MIME type for Gemini API
   * Gemini is picky about exact MIME types
   */
  private normalizeGeminiMimeType(mimeType: string): string {
    // Map common variations to standard types
    const mimeMap: Record<string, string> = {
      'image/jpg': 'image/jpeg',
      'image/heic': 'image/heic',
      'image/heif': 'image/heif',
    };

    return mimeMap[mimeType.toLowerCase()] ?? mimeType;
  }

  /**
   * Override createFailedResult to use 'description' processing type
   */
  protected override createFailedResult(errorMessage: string, provider: string, model: string): ProcessingResult {
    return {
      success: false,
      contentFormat: 'text',
      processingType: 'description',
      provider,
      model,
      processingTimeMs: 0,
      costCents: 0,
      errorMessage,
    };
  }
}
