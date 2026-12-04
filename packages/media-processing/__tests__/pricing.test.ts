/**
 * Tests for pricing calculations
 */

import { describe, expect, it } from 'bun:test';
import { calculateCost, formatCostUsdFromCents, getPricingRate, resolvePricingModel } from '../src/pricing';

describe('pricing', () => {
  describe('getPricingRate', () => {
    it('returns rate for known processor/model', () => {
      const rate = getPricingRate('groq_whisper', 'whisper-large-v3-turbo');
      expect(rate).toBeDefined();
      expect(rate?.provider).toBe('groq');
    });

    it('returns undefined for unknown processor', () => {
      const rate = getPricingRate('unknown_processor', 'unknown_model');
      expect(rate).toBeUndefined();
    });
  });

  describe('calculateCost', () => {
    describe('per-hour pricing (Groq)', () => {
      it('calculates cost for 1 hour of audio', () => {
        const costCents = calculateCost('groq_whisper', 'whisper-large-v3-turbo', {
          durationSeconds: 3600, // 1 hour
        });
        // $0.04/hour = 4 cents
        expect(costCents).toBe(4);
      });

      it('calculates cost for 30 minutes of audio', () => {
        const costCents = calculateCost('groq_whisper', 'whisper-large-v3-turbo', {
          durationSeconds: 1800, // 30 minutes
        });
        // $0.04/hour * 0.5 = 2 cents
        expect(costCents).toBe(2);
      });

      it('calculates cost for 1 minute of audio', () => {
        const costCents = calculateCost('groq_whisper', 'whisper-large-v3-turbo', {
          durationSeconds: 60,
        });
        // $0.04/hour * (1/60) = ~0.067 cents (fractional, not rounded)
        expect(costCents).toBeCloseTo(0.067, 2);
      });
    });

    describe('per-minute pricing (OpenAI)', () => {
      it('calculates cost for 10 minutes of audio', () => {
        const costCents = calculateCost('openai_whisper', 'whisper-1', {
          durationSeconds: 600, // 10 minutes
        });
        // $0.006/minute * 10 = $0.06 = 6 cents
        expect(costCents).toBe(6);
      });

      it('calculates cost for 1 minute of legacy OpenAI audio', () => {
        const costCents = calculateCost('openai_whisper', 'whisper-1', {
          durationSeconds: 60,
        });
        // $0.006/minute = 0.6 cents (fractional, not rounded)
        expect(costCents).toBeCloseTo(0.6, 2);
      });

      it('calculates non-zero cost for current OpenAI STT defaults', () => {
        expect(calculateCost('openai_whisper', 'gpt-audio-mini', { durationSeconds: 60 })).toBeGreaterThan(0);
        expect(calculateCost('openai_whisper', 'gpt-4o-transcribe', { durationSeconds: 60 })).toBeGreaterThan(0);
      });
    });

    describe('per-million-tokens pricing (Gemini)', () => {
      it('calculates cost for image processing', () => {
        const costCents = calculateCost('gemini_vision', 'gemini-3-flash-preview', {
          inputTokens: 10000,
          outputTokens: 500,
        });
        // Input: $0.15/1M * 10000 = $0.0015
        // Output: $0.60/1M * 500 = $0.0003
        // Total: ~$0.0018 = ~0.18 cents (fractional, not rounded)
        expect(costCents).toBeCloseTo(0.18, 2);
      });

      it('calculates cost for larger usage', () => {
        const costCents = calculateCost('gemini_vision', 'gemini-3-flash-preview', {
          inputTokens: 100000,
          outputTokens: 5000,
        });
        // Input: $0.15/1M * 100000 = $0.015
        // Output: $0.60/1M * 5000 = $0.003
        // Total: $0.018 = 1.8 cents (fractional, not rounded)
        expect(costCents).toBeCloseTo(1.8, 2);
      });
    });

    describe('local processors', () => {
      it('returns 0 for pdf-parse', () => {
        const costCents = calculateCost('local', 'pdf-parse', {});
        expect(costCents).toBe(0);
      });

      it('returns 0 for mammoth', () => {
        const costCents = calculateCost('local', 'mammoth', {});
        expect(costCents).toBe(0);
      });
    });

    it('returns 0 for unknown processor', () => {
      const costCents = calculateCost('unknown', 'model', { durationSeconds: 3600 });
      expect(costCents).toBe(0);
    });

    describe('per-minute pricing (Gemini audio)', () => {
      it('calculates non-zero cost for gemini-3.5-flash-lite and gemini-3-flash-preview', () => {
        const liteRate = getPricingRate('gemini_audio', 'gemini-3.5-flash-lite');
        const previewRate = getPricingRate('gemini_audio', 'gemini-3-flash-preview');
        expect(liteRate).toBeDefined();
        expect(previewRate).toBeDefined();

        const liteCents = calculateCost('gemini_audio', 'gemini-3.5-flash-lite', { durationSeconds: 120 });
        const previewCents = calculateCost('gemini_audio', 'gemini-3-flash-preview', { durationSeconds: 120 });
        expect(liteCents).toBeGreaterThan(0);
        expect(previewCents).toBeGreaterThan(0);
      });
    });
  });

  describe('resolvePricingModel (omni-F5)', () => {
    it('returns the model itself when it has a rate', () => {
      expect(resolvePricingModel('gemini_audio', 'gemini-3.5-flash-lite')).toEqual({
        model: 'gemini-3.5-flash-lite',
        fallback: false,
      });
      expect(resolvePricingModel('groq_whisper', 'whisper-large-v3-turbo')).toEqual({
        model: 'whisper-large-v3-turbo',
        fallback: false,
      });
    });

    it('prices an unregistered Gemini audio model at the highest registered Gemini audio rate', () => {
      const resolved = resolvePricingModel('gemini_audio', 'gemini-2.5-pro');
      expect(resolved).toEqual({ model: 'gemini-3-flash-preview', fallback: true });
      if (!resolved) return;
      const fallbackCents = calculateCost('gemini_audio', resolved.model, { durationSeconds: 60 });
      expect(fallbackCents).toBeGreaterThan(0);
      for (const registered of ['gemini-3.5-flash-lite', 'gemini-3-flash-preview']) {
        expect(fallbackCents).toBeGreaterThanOrEqual(
          calculateCost('gemini_audio', registered, { durationSeconds: 60 }),
        );
      }
    });

    it('keeps an unknown model of other processors unpriced', () => {
      expect(resolvePricingModel('openai_whisper', 'whisper-9')).toBeUndefined();
      expect(resolvePricingModel('groq_whisper', 'unknown')).toBeUndefined();
      expect(resolvePricingModel('unknown_processor', 'gemini-3-flash-preview')).toBeUndefined();
    });
  });

  describe('formatCostUsdFromCents (omni-F5)', () => {
    it('converts fractional cents to 6-decimal USD strings and preserves null', () => {
      expect(formatCostUsdFromCents(1.2)).toBe('0.012000');
      expect(formatCostUsdFromCents(0.027)).toBe('0.000270');
      expect(formatCostUsdFromCents(0)).toBe('0.000000');
      expect(formatCostUsdFromCents(null)).toBeNull();
      expect(formatCostUsdFromCents(undefined)).toBeNull();
    });
  });
});
