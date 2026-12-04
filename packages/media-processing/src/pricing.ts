/**
 * Media Processing Pricing Configuration
 *
 * Defines pricing rates for each provider and model.
 * Rates are in USD. `calculateCost` returns fractional cents; the writers of
 * `media_content.cost_usd` persist USD through `formatCostUsdFromCents`.
 *
 * Sources:
 * - Groq: https://groq.com/pricing
 * - Google Gemini: https://ai.google.dev/gemini-api/docs/pricing
 * - OpenAI: https://openai.com/api/pricing/
 */

import type { PricingRate } from './types';

/**
 * Pricing registry - maps processor:model to pricing rates
 */
export const PRICING_REGISTRY: Record<string, PricingRate> = {
  // ============================================================================
  // GROQ WHISPER (Audio Transcription)
  // ============================================================================
  'groq_whisper:whisper-large-v3-turbo': {
    model: 'whisper-large-v3-turbo',
    provider: 'groq',
    unit: 'per_hour',
    inputRate: 0.04, // $0.04 per hour
  },
  'groq_whisper:whisper-large-v3': {
    model: 'whisper-large-v3',
    provider: 'groq',
    unit: 'per_hour',
    inputRate: 0.111, // $0.111 per hour
  },
  'groq_whisper:distil-whisper-large-v3-en': {
    model: 'distil-whisper-large-v3-en',
    provider: 'groq',
    unit: 'per_hour',
    inputRate: 0.02, // $0.02 per hour (English only)
  },

  // ============================================================================
  // OPENAI WHISPER (Audio Transcription - Fallback)
  // ============================================================================
  'openai_whisper:whisper-1': {
    model: 'whisper-1',
    provider: 'openai',
    unit: 'per_minute',
    inputRate: 0.006, // $0.006 per minute
  },
  'openai_whisper:gpt-audio-mini': {
    model: 'gpt-audio-mini',
    provider: 'openai',
    unit: 'per_minute',
    inputRate: 0.006, // estimated duration-based allocation for reporting
  },
  'openai_whisper:gpt-4o-transcribe': {
    model: 'gpt-4o-transcribe',
    provider: 'openai',
    unit: 'per_minute',
    inputRate: 0.006, // $0.006 per minute transcription lane
  },
  'openai_whisper:gpt-transcribe': {
    model: 'gpt-transcribe',
    provider: 'openai',
    unit: 'per_minute',
    inputRate: 0.006, // $0.006 per minute transcription lane
  },

  // ============================================================================
  // OPENAI VISION (Image Description - Fallback)
  // ============================================================================
  'openai_vision:gpt-4o-mini': {
    model: 'gpt-4o-mini',
    provider: 'openai',
    unit: 'per_million_tokens',
    inputRate: 0.15, // $0.15 per 1M input tokens
    outputRate: 0.6, // $0.60 per 1M output tokens
  },
  'openai_vision:gpt-4o': {
    model: 'gpt-4o',
    provider: 'openai',
    unit: 'per_million_tokens',
    inputRate: 2.5, // $2.50 per 1M input tokens
    outputRate: 10.0, // $10.00 per 1M output tokens
  },
  'openai_vision:gpt-5.6-luna': {
    model: 'gpt-5.6-luna',
    provider: 'openai',
    unit: 'per_million_tokens',
    inputRate: 0.2, // $0.20 per 1M input tokens
    outputRate: 1.2, // $1.20 per 1M output tokens
  },

  // ============================================================================
  // GEMINI AUDIO (Audio Transcription)
  // ============================================================================
  'gemini_audio:gemini-3.5-flash-lite': {
    model: 'gemini-3.5-flash-lite',
    provider: 'google',
    unit: 'per_minute',
    inputRate: 0.001, // $0.001 per minute estimated audio transcription
  },
  'gemini_audio:gemini-3-flash-preview': {
    model: 'gemini-3-flash-preview',
    provider: 'google',
    unit: 'per_minute',
    inputRate: 0.001, // $0.001 per minute estimated audio transcription
  },

  // ============================================================================
  // GEMINI VISION (Image Description - Primary)
  // ============================================================================
  'gemini_vision:gemini-3.5-flash-lite': {
    model: 'gemini-3.5-flash-lite',
    provider: 'google',
    unit: 'per_million_tokens',
    inputRate: 0.15, // $0.15 per 1M input tokens
    outputRate: 0.6, // $0.60 per 1M output tokens
  },
  'gemini_vision:gemini-3-flash-preview': {
    model: 'gemini-3-flash-preview',
    provider: 'google',
    unit: 'per_million_tokens',
    inputRate: 0.15, // $0.15 per 1M input tokens
    outputRate: 0.6, // $0.60 per 1M output tokens
  },

  // ============================================================================
  // GEMINI VIDEO (Video Description)
  // ============================================================================
  'gemini_video:gemini-3.5-flash-lite': {
    model: 'gemini-3.5-flash-lite',
    provider: 'google',
    unit: 'per_million_tokens',
    inputRate: 0.15, // $0.15 per 1M input tokens (video frames + audio)
    outputRate: 0.6, // $0.60 per 1M output tokens
  },
  'gemini_video:gemini-3-flash-preview': {
    model: 'gemini-3-flash-preview',
    provider: 'google',
    unit: 'per_million_tokens',
    inputRate: 0.15, // $0.15 per 1M input tokens (video frames + audio)
    outputRate: 0.6, // $0.60 per 1M output tokens
  },

  // ============================================================================
  // LOCAL PROCESSORS (No Cost)
  // ============================================================================
  'local:pdf-parse': {
    model: 'pdf-parse',
    provider: 'local',
    unit: 'per_document',
    inputRate: 0,
  },
  'local:mammoth': {
    model: 'mammoth',
    provider: 'local',
    unit: 'per_document',
    inputRate: 0,
  },
  'local:exceljs': {
    model: 'exceljs',
    provider: 'local',
    unit: 'per_document',
    inputRate: 0,
  },
  'local:text': {
    model: 'text',
    provider: 'local',
    unit: 'per_document',
    inputRate: 0,
  },
};

/**
 * Registered model whose rate prices an unregistered model of the same processor.
 *
 * `stt.gemini.model` / `GEMINI_STT_MODEL` accept any `gemini*` name, so a Gemini
 * audio model without its own entry would otherwise be priced at $0 without any
 * signal. It is priced at the highest registered Gemini audio rate instead, and
 * the caller is told it used the fallback so it can warn. Other processors keep
 * the historical behaviour (unknown model → no rate → 0).
 */
const PRICING_FALLBACK_MODELS: Record<string, string> = {
  gemini_audio: 'gemini-3-flash-preview',
};

/** Result of {@link resolvePricingModel}. */
export interface ResolvedPricingModel {
  /** Model name to pass to {@link calculateCost}. */
  readonly model: string;
  /** True when the requested model has no entry and a fallback rate is used. */
  readonly fallback: boolean;
}

/**
 * Resolve the registry model that prices `processorName:model`.
 *
 * @returns the model itself when registered, the processor's fallback model
 *   (with `fallback: true`) when one is defined, or undefined when the cost is
 *   unknown and would be recorded as 0.
 */
export function resolvePricingModel(processorName: string, model: string): ResolvedPricingModel | undefined {
  if (`${processorName}:${model}` in PRICING_REGISTRY) return { model, fallback: false };
  const fallbackModel = PRICING_FALLBACK_MODELS[processorName];
  if (fallbackModel && `${processorName}:${fallbackModel}` in PRICING_REGISTRY) {
    return { model: fallbackModel, fallback: true };
  }
  return undefined;
}

/**
 * Get pricing rate for a processor/model combination
 */
export function getPricingRate(processorName: string, model?: string): PricingRate | undefined {
  if (model) {
    const key = `${processorName}:${model}`;
    if (key in PRICING_REGISTRY) {
      return PRICING_REGISTRY[key];
    }
  }

  // Try without model (for local processors)
  const localKey = `${processorName}:local`;
  if (localKey in PRICING_REGISTRY) {
    return PRICING_REGISTRY[localKey];
  }

  return undefined;
}

/**
 * Calculate processing cost
 *
 * @param processorName - Name of the processor (e.g., 'groq_whisper')
 * @param model - Model name (e.g., 'whisper-large-v3-turbo')
 * @param durationSeconds - Audio duration in seconds
 * @param inputTokens - Number of input tokens (LLM)
 * @param outputTokens - Number of output tokens (LLM)
 * @returns Cost in fractional cents (not rounded); 0 when the model has no rate.
 *   Convert with {@link formatCostUsdFromCents} before writing a USD column.
 */
export function calculateCost(
  processorName: string,
  model: string,
  options: {
    durationSeconds?: number;
    inputTokens?: number;
    outputTokens?: number;
  } = {},
): number {
  const key = `${processorName}:${model}`;
  const rate = PRICING_REGISTRY[key];

  if (!rate) {
    return 0;
  }

  const { durationSeconds, inputTokens, outputTokens } = options;
  let costUsd = 0;

  switch (rate.unit) {
    case 'per_hour': {
      if (durationSeconds !== undefined) {
        const hours = durationSeconds / 3600;
        costUsd = hours * rate.inputRate;
      }
      break;
    }
    case 'per_minute': {
      if (durationSeconds !== undefined) {
        const minutes = durationSeconds / 60;
        costUsd = minutes * rate.inputRate;
      }
      break;
    }
    case 'per_million_tokens': {
      if (inputTokens !== undefined) {
        costUsd += (inputTokens / 1_000_000) * rate.inputRate;
      }
      if (outputTokens !== undefined && rate.outputRate !== undefined) {
        costUsd += (outputTokens / 1_000_000) * rate.outputRate;
      }
      break;
    }
    case 'per_document': {
      costUsd = rate.inputRate;
      break;
    }
  }

  // Return cost in fractional cents for sub-cent precision. USD columns
  // (numeric(15, 6)) take formatCostUsdFromCents; never round to whole cents.
  return costUsd * 100;
}

/**
 * Format fractional cents as a 6-decimal USD string for numeric(15, 6) DB columns.
 *
 * This is the only cents → USD conversion on the write path: `calculateCost`
 * and `ProcessingResult.costCents` stay in cents, so callers must pass cents
 * here exactly once. Rows written before migration 0101 held whole cents; 0101
 * converts them (see packages/db/drizzle/0101_media_content_cost_usd_from_cents.sql).
 */
export function formatCostUsdFromCents(costCents: number | null | undefined): string | null {
  if (costCents == null) return null;
  return (costCents / 100).toFixed(6);
}
