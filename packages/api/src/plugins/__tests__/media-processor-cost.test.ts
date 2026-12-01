/**
 * Regression test for `omni-F5`: `media_content.cost_usd` must store USD
 * (`costCents / 100`, 6 decimal places), not rounded cents.
 */

import { describe, expect, test } from 'bun:test';
import type { Database } from '@omni/db';
import type { ProcessingResult } from '@omni/media-processing';
import { type MediaProcessorContext, __test__ } from '../media-processor';

function captureMediaInserts() {
  const inserted: Array<Record<string, unknown>> = [];
  const db = {
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        inserted.push(row);
      },
    }),
  } as unknown as Database;

  const ctx = { db } as unknown as MediaProcessorContext;
  return { ctx, inserted };
}

describe('omni-F5: media-processor media_content.cost_usd conversion', () => {
  test('persists 1.2 cents (2min gpt-transcribe) as "0.012000" USD instead of "1"', async () => {
    const { ctx, inserted } = captureMediaInserts();
    const result: ProcessingResult = {
      success: true,
      processingType: 'transcription',
      content: 'hello world',
      contentFormat: 'text',
      model: 'gpt-transcribe',
      provider: 'openai',
      duration: 120,
      costCents: 1.2,
      processingTimeMs: 50,
    };

    await __test__.persistProcessingResult(ctx, 'msg-1', null, result, 'audio');

    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.costUsd).toBe('0.012000');
  });

  test('persists sub-cent 0.027 cents (small Gemini vision) as "0.000270" USD instead of "0"', async () => {
    const { ctx, inserted } = captureMediaInserts();
    const result: ProcessingResult = {
      success: true,
      processingType: 'description',
      content: 'a cat',
      contentFormat: 'text',
      model: 'gemini-3.5-flash-lite',
      provider: 'gemini',
      inputTokens: 1000,
      outputTokens: 200,
      costCents: 0.027,
      processingTimeMs: 40,
    };

    await __test__.persistProcessingResult(ctx, 'msg-2', null, result, 'image');

    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.costUsd).toBe('0.000270');
  });

  test('preserves null costUsd when costCents is undefined', async () => {
    const { ctx, inserted } = captureMediaInserts();
    const result: ProcessingResult = {
      success: true,
      processingType: 'extraction',
      content: 'doc text',
      contentFormat: 'text',
      model: 'pdf-parse',
      provider: 'local',
      costCents: undefined as unknown as number,
      processingTimeMs: 10,
    };

    await __test__.persistProcessingResult(ctx, 'msg-3', null, result, 'document');

    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.costUsd).toBeNull();
  });
});
