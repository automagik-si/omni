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
import { __test__ } from '../agent-dispatcher';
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

    await expect(
      __test__.sendResponseParts('whatsapp-baileys' as never, 'inst-1', 'chat-1', ['hello'], NO_DELAY),
    ).rejects.toThrow('rejected');
  });

  test('agent-dispatcher dispatchToAgent rejects and skips T9 when primary plugin.sendMessage returns success:false', async () => {
    const correlationId = 'corr-f1-primary-fail';
    getJourneyTracker().recordCheckpoint(correlationId, 'T0', 'inbound');

    globalThis.fetch = (async () => Response.json({ reply: 'agent answer' })) as unknown as typeof fetch;
    getPluginSpy = spyOn(loader, 'getPlugin').mockResolvedValue({
      sendMessage: async () => ({ success: false, error: 'down', timestamp: 0 }),
    } as never);

    const db = stubWebhookDb();
    await expect(
      __test__.dispatchToAgent(
        makeDispatcherServices(db),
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
      ),
    ).rejects.toThrow('down');

    const stages = getJourneyTracker()
      .getJourney(correlationId)
      ?.checkpoints.map((cp) => cp.stage);
    expect(stages).toBeDefined();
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
