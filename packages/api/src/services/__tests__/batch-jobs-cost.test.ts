/**
 * Regression test for `omni-F5`: `BatchJobService.persistProcessingResult` must
 * write USD (`costCents / 100` to 6 decimal places) into `media_content.cost_usd`,
 * matching `batch_jobs.total_cost_usd`.
 */

import { describe, expect, test } from 'bun:test';
import type { Database, Message } from '@omni/db';
import type { ProcessingResult } from '@omni/media-processing';
import { BatchJobService } from '../batch-jobs';

interface BatchJobCostInternals {
  persistProcessingResult(
    messageId: string,
    result: ProcessingResult,
    batchJobId: string,
    jobTenantId: string | null,
  ): Promise<void>;
  processSingleItem(
    instanceId: string,
    item: Message,
    jobId: string,
    state: {
      processedItems: number;
      failedItems: number;
      totalCostUsd: number;
      totalTokens: number;
      errors: Array<{ itemId: string; error: string }>;
    },
    jobTenantId: string | null,
  ): Promise<void>;
  processItem(
    instanceId: string,
    message: Message,
    batchJobId: string,
    jobTenantId: string | null,
  ): Promise<ProcessingResult>;
}

function makeCaptureDb() {
  const mediaInserts: Array<Record<string, unknown>> = [];
  const db = {
    insert: () => ({
      values: async (row: Record<string, unknown>) => {
        mediaInserts.push(row);
      },
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  } as unknown as Database;

  return { db, mediaInserts };
}

describe('omni-F5: BatchJobService media_content.cost_usd parity with total_cost_usd', () => {
  test('persists costUsd in USD (0.012000 for 1.2 cents) and matches batch job totalCostUsd sum', async () => {
    const { db, mediaInserts } = makeCaptureDb();
    const service = new BatchJobService(db, null);
    const internals = service as unknown as BatchJobCostInternals;

    const resultsByMsg = new Map<string, ProcessingResult>([
      [
        'msg-audio',
        {
          success: true,
          processingType: 'transcription',
          content: 'audio ok',
          contentFormat: 'text',
          model: 'gpt-transcribe',
          provider: 'openai',
          duration: 120,
          costCents: 1.2,
          processingTimeMs: 100,
        },
      ],
      [
        'msg-image',
        {
          success: true,
          processingType: 'description',
          content: 'image ok',
          contentFormat: 'text',
          model: 'gemini-3.5-flash-lite',
          provider: 'gemini',
          costCents: 0.027,
          processingTimeMs: 80,
        },
      ],
    ]);

    internals.processItem = async (_instanceId, message, batchJobId, jobTenantId) => {
      const res = resultsByMsg.get(message.id);
      if (!res) throw new Error(`unexpected message ${message.id}`);
      await internals.persistProcessingResult(message.id, res, batchJobId, jobTenantId);
      return res;
    };

    const state = {
      processedItems: 0,
      failedItems: 0,
      totalCostUsd: 0,
      totalTokens: 0,
      errors: [],
    };

    await internals.processSingleItem('inst-1', { id: 'msg-audio' } as Message, 'job-1', state, null);
    await internals.processSingleItem('inst-1', { id: 'msg-image' } as Message, 'job-1', state, null);

    expect(mediaInserts).toHaveLength(2);
    expect(mediaInserts[0]?.costUsd).toBe('0.012000');
    expect(mediaInserts[1]?.costUsd).toBe('0.000270');

    const itemCostSum = mediaInserts.reduce((acc, row) => acc + Number(row.costUsd), 0);
    expect(itemCostSum).toBeCloseTo(state.totalCostUsd, 6);
    expect(state.totalCostUsd).toBeCloseTo(0.01227, 6);
  });
});
