/**
 * Regression tests for `omni-F1`: every `ChannelPlugin.sendMessage()` call
 * must inspect `SendResult.success` and throw/fail when delivery returns
 * `{ success: false }`.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  type EventBus,
  type LogEntry,
  type TypedOmniEvent,
  configureLogging,
  executeActions,
  getJourneyTracker,
  getLogBuffer,
  getLogConfig,
  resetJourneyTracker,
} from '@omni/core';
import type { Database } from '@omni/db';
import type { Services } from '../../services';
import { AgentRunnerService } from '../../services/agent-runner';
import {
  OutboundDeliveryError,
  __test__,
  isTransientDispatchError,
  runWithTransientDispatchRetry,
} from '../agent-dispatcher';
import { buildAutomationEngineDeps } from '../automation-actions';
import * as loader from '../loader';
import type { BufferedMessage } from '../message-debouncer';
import { runTrashEmojiCleanup } from '../session-cleaner';

const NO_DELAY = { mode: 'disabled', fixedMs: 0, minMs: 0, maxMs: 0 } as const;

let savedFetch: typeof globalThis.fetch;
let getPluginSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  savedFetch = globalThis.fetch;
  __test__.resetProviderCaches();
});

afterEach(() => {
  globalThis.fetch = savedFetch;
  getPluginSpy?.mockRestore();
  getPluginSpy = null;
  __test__.resetProviderCaches();
  resetJourneyTracker();
});

function stubWebhookDb(): Database {
  const providerRow = {
    id: 'prov-1',
    name: 'hook',
    schema: 'webhook',
    baseUrl: 'https://hook.example/agent',
    apiKey: null,
    defaultTimeout: 30,
    isActive: true,
    schemaConfig: { mode: 'round-trip', retries: 0 },
  };
  const db: Record<string, unknown> = {
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    execute: async () => undefined,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [providerRow] }) }) }),
  };
  return db as unknown as Database;
}

function makeDispatcherServices(db: Database): Services {
  return {
    db,
    providers: {
      getById: async () => ({
        id: 'prov-1',
        name: 'hook',
        schema: 'webhook' as const,
        baseUrl: 'https://hook.example/agent',
        apiKey: null,
        defaultTimeout: 30,
        isActive: true,
        schemaConfig: { mode: 'round-trip' as const, retries: 0 },
      }),
    },
    persons: {
      getIdentityByPlatformId: async () => undefined,
      getById: async () => undefined,
    },
    chats: { findByExternalIdSmart: async () => null },
    messages: { list: async () => ({ items: [] }) },
    agentRunner: new AgentRunnerService(db),
  } as unknown as Services;
}

function makeDispatchInstance(overrides: Record<string, unknown> = {}): Parameters<typeof __test__.dispatchToAgent>[1] {
  return {
    id: 'inst-1',
    name: 'Primary',
    channel: 'whatsapp-baileys',
    agentProviderId: 'prov-1',
    agentInternalId: 'agent-1',
    agentType: 'agent',
    agentSessionStrategy: 'per_chat',
    agentPrefixSenderName: false,
    enableAutoSplit: false,
    tenantId: null,
    chainMode: 'off',
    agentChainToInstanceId: null,
    ...overrides,
  } as unknown as Parameters<typeof __test__.dispatchToAgent>[1];
}

function makeBufferedMessage(correlationId: string): BufferedMessage {
  return {
    payload: {
      externalId: 'wamid-1',
      chatId: 'chat-1',
      from: '5511999999999',
      content: { type: 'text', text: 'hello' },
      rawPayload: {},
    },
    metadata: {
      instanceId: 'inst-1',
      channelType: 'whatsapp-baileys',
      traceId: 'trace-1',
      correlationId,
    },
    timestamp: Date.now(),
  };
}

describe('omni-F1: SendResult.success enforcement across outbound callers', () => {
  test('automation send_message fails and discards transactional emissions when plugin.sendMessage returns success:false', async () => {
    const published: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const services = {
      instances: { getById: async () => ({ id: 'inst-1', channel: 'whatsapp-business', tenantId: null }) },
      chats: { getById: async () => ({ externalId: '5511999999999' }) },
    } as unknown as Parameters<typeof buildAutomationEngineDeps>[0];

    const db = {} as Database;
    const engineDeps = buildAutomationEngineDeps(services, db, {
      resolvePlugin: async () =>
        ({
          sendMessage: async () => ({
            success: false,
            error: 'Meta 24h window closed',
            retryable: false,
            timestamp: 0,
          }),
        }) as never,
    });

    const eventBus = {
      publishGeneric: async (type: string, payload: Record<string, unknown>) => {
        published.push({ type, payload });
        return { id: `pub-${published.length}`, type, timestamp: Date.now(), metadata: {}, payload };
      },
    } as unknown as EventBus;

    const results = await executeActions(
      [
        { type: 'emit_event', config: { eventType: 'custom.before', payloadTemplate: { step: 1 } } },
        {
          type: 'send_message',
          config: { instanceId: 'inst-1', to: '5511999999999', contentTemplate: 'hello' },
        },
        { type: 'emit_event', config: { eventType: 'custom.after', payloadTemplate: { step: 2 } } },
      ],
      {
        payload: { instanceId: 'inst-1', chatId: 'chat-1' },
        variables: {},
        env: {},
      },
      {
        eventBus,
        sendMessage: engineDeps.sendMessage,
      },
      null,
      { parentEventId: 'evt-1', automationId: 'auto-1' },
      { transactionalEmissions: true },
    );

    expect(results).toHaveLength(3);
    expect(results[1]?.status).toBe('failed');
    expect(results[1]?.error).toContain('Meta 24h window closed');
    expect(published).toEqual([]);
  });

  test('agent-dispatcher sendResponseParts rejects when plugin.sendMessage returns success:false', async () => {
    getPluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
      sendMessage: async () => ({ success: false, error: 'rejected', timestamp: 0 }),
    } as never);

    const send = __test__.sendResponseParts('whatsapp-baileys' as never, 'inst-1', 'chat-1', ['hello'], NO_DELAY);
    await expect(send).rejects.toThrow('rejected');
    // Outside a journaled batch the refusal keeps the upstream error type (no ChannelDeliveryError).
    await expect(send).rejects.toBeInstanceOf(OutboundDeliveryError);
  });

  test('agent-dispatcher dispatchToAgent rejects without legacy fallback and skips T9 when primary plugin.sendMessage returns success:false', async () => {
    const correlationId = 'corr-f1-primary-fail';
    getJourneyTracker().recordCheckpoint(correlationId, 'T0', 'inbound');

    let fetchCalls = 0;
    let sendCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return Response.json({ reply: 'agent answer' });
    }) as unknown as typeof fetch;
    getPluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
      sendMessage: async () => {
        sendCalls += 1;
        return { success: false, error: 'down', timestamp: 0 };
      },
    } as never);

    const db = stubWebhookDb();
    const services = makeDispatcherServices(db);
    const legacyRunSpy = spyOn(services.agentRunner, 'run');

    let caught: unknown;
    try {
      await __test__.dispatchToAgent(
        services,
        makeDispatchInstance(),
        [makeBufferedMessage(correlationId)],
        'dm',
        'whatsapp-baileys',
        'chat-1',
        '5511999999999',
        'person-1',
        'Ana',
        'trace-1',
        undefined,
        undefined,
        db,
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OutboundDeliveryError);
    expect((caught as OutboundDeliveryError).message).toContain('down');
    expect((caught as OutboundDeliveryError).deliveredCount).toBe(0);
    expect((caught as OutboundDeliveryError).failedPartIndex).toBe(0);
    expect(fetchCalls).toBe(1);
    expect(sendCalls).toBe(1);
    expect(legacyRunSpy).not.toHaveBeenCalled();

    const stages = getJourneyTracker()
      .getJourney(correlationId)
      ?.checkpoints.map((cp) => cp.stage);
    expect(stages).toBeDefined();
    expect(stages).not.toContain('T9');
  });

  test('failed chunk #2 send does NOT invoke dispatchViaLegacy, re-run agent, re-send chunk #1, or trigger transient retry', async () => {
    const correlationId = 'corr-f1-partial-chunk-fail';
    getJourneyTracker().recordCheckpoint(correlationId, 'T0', 'inbound');

    let agentRuns = 0;
    const sentTexts: string[] = [];
    // Multi-part reply: chunk 1 succeeds, chunk 2 fails
    globalThis.fetch = (async () => {
      agentRuns += 1;
      return Response.json({ parts: ['First delivered chunk', 'Second failing chunk'] });
    }) as unknown as typeof fetch;

    getPluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
      sendMessage: async (_instanceId: string, msg: { content: { text: string } }) => {
        sentTexts.push(msg.content.text);
        if (sentTexts.length === 1) {
          return { success: true, messageId: 'msg-1', timestamp: Date.now() };
        }
        // Include a transient-looking keyword ("ETIMEDOUT") to prove retry wrapper also refuses to replay
        return { success: false, error: 'ETIMEDOUT sending chunk 2', timestamp: Date.now() };
      },
    } as never);

    const db = stubWebhookDb();
    const services = makeDispatcherServices(db);
    const legacyRunSpy = spyOn(services.agentRunner, 'run');

    let caught: unknown;
    try {
      await runWithTransientDispatchRetry(
        () =>
          __test__.dispatchToAgent(
            services,
            makeDispatchInstance({
              enableAutoSplit: true,
              messageSplitDelayMode: 'disabled',
            }),
            [makeBufferedMessage(correlationId)],
            'dm',
            'whatsapp-baileys',
            'chat-1',
            '5511999999999',
            'person-1',
            'Ana',
            'trace-1',
            undefined,
            undefined,
            db,
          ),
        { instanceId: 'inst-1', chatId: 'chat-1', traceId: 'trace-1' },
        { delaysMs: [1, 1, 1], sleeper: async () => {} },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OutboundDeliveryError);
    const deliveryErr = caught as OutboundDeliveryError;
    expect(deliveryErr.message).toContain('ETIMEDOUT sending chunk 2');
    expect(deliveryErr.deliveredCount).toBe(1);
    expect(deliveryErr.failedPartIndex).toBe(1);
    expect(deliveryErr.totalParts).toBe(2);
    expect(isTransientDispatchError(deliveryErr)).toBe(false);

    // Core invariants: NO legacy fallback, NO second agent run, NO chunk #1 replay
    expect(legacyRunSpy).not.toHaveBeenCalled();
    expect(agentRuns).toBe(1);
    expect(sentTexts).toEqual(['First delivered chunk', 'Second failing chunk']);

    const stages = getJourneyTracker()
      .getJourney(correlationId)
      ?.checkpoints.map((cp) => cp.stage);
    expect(stages).not.toContain('T9');
  });

  test('agent-dispatcher skips T10 without triggering duplicate legacy reply when internal chain sendMessage returns success:false', async () => {
    const correlationId = 'corr-f1-chain-fail';
    getJourneyTracker().recordCheckpoint(correlationId, 'T0', 'inbound');

    let primarySends = 0;
    let chainSends = 0;
    globalThis.fetch = (async () => Response.json({ reply: 'agent answer' })) as unknown as typeof fetch;
    getPluginSpy = spyOn(loader, 'getPlugin').mockImplementation(async (channel: string) => {
      if (channel === 'internal') {
        return {
          sendMessage: async () => {
            chainSends += 1;
            return { success: false, timestamp: 0 };
          },
        } as never;
      }
      return {
        sendMessage: async () => {
          primarySends += 1;
          return { success: true, timestamp: 0 };
        },
      } as never;
    });

    const db = stubWebhookDb();
    await __test__.dispatchToAgent(
      makeDispatcherServices(db),
      makeDispatchInstance({ chainMode: 'forward', agentChainToInstanceId: 'inst-chain' }),
      [makeBufferedMessage(correlationId)],
      'dm',
      'whatsapp-baileys',
      'chat-1',
      '5511999999999',
      'person-1',
      'Ana',
      'trace-1',
      undefined,
      undefined,
      db,
    );

    expect(primarySends).toBe(1);
    expect(chainSends).toBe(1);
    const stages = getJourneyTracker()
      .getJourney(correlationId)
      ?.checkpoints.map((cp) => cp.stage);
    expect(stages).toContain('T9');
    expect(stages).not.toContain('T10');
  });

  test('session-cleaner logs confirmation failure instead of success when plugin.sendMessage returns success:false', async () => {
    const prevLevel = getLogConfig().level;
    const entries: LogEntry[] = [];
    const unsubscribe = getLogBuffer().subscribe((entry) => entries.push(entry), {
      modules: ['session-cleaner'],
    });

    configureLogging({ level: 'info' });
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;
    getPluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
      sendMessage: async () => ({ success: false, error: 'disconnected', timestamp: 0 }),
    } as never);

    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                id: 'agent-1',
                name: 'agno-agent',
                agentProviderId: 'prov-agno',
                agentType: null,
                metadata: null,
                configPath: null,
              },
            ],
          }),
        }),
      }),
    } as unknown as Database;

    const services = {
      agentRunner: {
        getInstanceWithProvider: async () => ({
          id: 'inst-1',
          agentId: 'agent-1',
          channel: 'whatsapp-business',
          agentSessionStrategy: 'per_chat',
        }),
      },
      providers: {
        getById: async () => ({
          id: 'prov-agno',
          schema: 'agno',
          baseUrl: 'http://agno.invalid',
          apiKey: '',
          defaultTimeout: 1,
        }),
      },
      chats: {
        findByExternalIdSmart: async () => ({ id: 'chat-1', settings: {} }),
      },
      followUpLifecycle: {
        disarm: async () => undefined,
      },
      instances: {
        getById: async () => ({ id: 'inst-1', channel: 'whatsapp-business' }),
      },
    } as unknown as Services;

    const event = {
      id: 'evt-clean-1',
      type: 'message.received',
      timestamp: new Date().toISOString(),
      payload: { chatId: 'chat-ext-1', from: 'user-1', content: { text: '🗑️' }, rawPayload: {} },
      metadata: { instanceId: 'inst-1', personId: 'person-1', correlationId: 'corr-clean-1' },
    } as unknown as TypedOmniEvent<'message.received'>;

    try {
      await runTrashEmojiCleanup(services, db, event);
    } finally {
      unsubscribe();
      configureLogging({ level: prevLevel });
    }

    const messages = entries.map((e) => e.msg);
    expect(messages).toContain('Failed to send confirmation message');
    expect(messages).not.toContain('Sent session cleared confirmation');
  });
});
