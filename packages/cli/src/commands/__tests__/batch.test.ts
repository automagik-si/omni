import { describe, expect, mock, test } from 'bun:test';
import type { OmniClient } from '@omni/sdk';
import { createBatchCommand, handleCreate } from '../batch.js';

/** A client that offers one item to process; only the two calls `create` makes. */
function fakeClient() {
  const create = mock(async () => ({ id: 'job-1' }));
  const estimate = mock(async () => ({
    totalItems: 1,
    audioCount: 1,
    imageCount: 0,
    videoCount: 0,
    documentCount: 0,
    estimatedCostCents: 1,
    estimatedCostUsd: 0.01,
    estimatedDurationMinutes: 1,
  }));
  return { create, estimate, client: { batchJobs: { create, estimate } } as unknown as OmniClient };
}

/** A person who gives one answer, and what they had on the screen by then. */
function person(answer: string) {
  const seen: string[] = [];
  return { seen, show: (text: string) => void seen.push(text), ask: mock(async () => answer) };
}

const job = { instance: 'instance-1', type: 'time_based_batch' as const, days: 1 };

describe('omni batch create', () => {
  test('creates nothing when the person says no', async () => {
    const { client, create, estimate } = fakeClient();
    const somebody = person('n');
    await handleCreate(client, job, somebody);
    expect(somebody.seen.join('')).toContain('$0.01');
    expect(estimate).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  test('creates the job when the person says yes', async () => {
    const { client, create } = fakeClient();
    await handleCreate(client, job, person('y'));
    expect(create).toHaveBeenCalledTimes(1);
  });

  test('--no-confirm asks nothing and skips the estimate', async () => {
    const command = createBatchCommand().commands.find((c) => c.name() === 'create');
    command?.parseOptions(['--instance', 'instance-1', '--type', 'time_based_batch', '--days', '1', '--no-confirm']);
    const { client, create, estimate } = fakeClient();
    const somebody = person('n');
    await handleCreate(client, { ...job, ...command?.opts() }, somebody);
    expect(somebody.ask).not.toHaveBeenCalled();
    expect(estimate).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });

  test('a script with nobody to ask still gets its job', async () => {
    const { client, create } = fakeClient();
    await handleCreate(client, job, undefined);
    expect(create).toHaveBeenCalledTimes(1);
  });
});
