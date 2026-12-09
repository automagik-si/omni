/**
 * Webhook payload `content.media` — issue #1817.
 *
 * Drives real inbound buffered messages through the agent dispatcher into a
 * real `WebhookAgentProvider`, inspecting the JSON body POSTed to the webhook:
 * - `content.media` carries one structured entry per media message in order
 * - text-only turns omit the `media` key entirely (`'media' in payload.content === false`)
 * - `content.text` remains byte-identical across every case
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { ContentType, WebhookPayload } from '@omni/core';
import type { Database } from '@omni/db';

mock.module('../loader', () => ({
  getPlugin: mock(async () => ({
    sendMessage: mock(async () => ({ success: true, timestamp: Date.now() })),
    sendTyping: mock(async () => undefined),
  })),
}));

import type { Services } from '../../services';
import { __test__ } from '../agent-dispatcher';
import type { BufferedMessage } from '../message-debouncer';

const WEBHOOK_URL = 'https://hook.example/agent';
const TRACE_ID = 'trc-media-1817';

interface StoredMessageRow {
  id: string;
  transcription?: string | null;
  imageDescription?: string | null;
  videoDescription?: string | null;
  documentExtraction?: string | null;
  mediaLocalPath?: string | null;
}

let originalFetch: typeof fetch;
let posted: WebhookPayload[];
let storedMessages: Map<string, StoredMessageRow>;

beforeEach(() => {
  posted = [];
  storedMessages = new Map();
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body)) as WebhookPayload);
    return Response.json({ parts: [] });
  }) as typeof fetch;
  __test__.resetProviderCaches();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  __test__.resetProviderCaches();
});

function providerRow() {
  return {
    id: 'prov-webhook-1',
    name: 'webhook-test',
    schema: 'webhook' as const,
    baseUrl: WEBHOOK_URL,
    apiKey: null,
    defaultTimeout: 30,
    isActive: true,
    schemaConfig: { mode: 'round-trip' as const, retries: 0 },
  };
}

function stubDb(): Database {
  const row = providerRow();
  const db: Record<string, unknown> = {
    transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(db),
    execute: async () => undefined,
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
  };
  return db as unknown as Database;
}

function makeServices(db: Database): Services {
  return {
    db,
    providers: { getById: async () => providerRow() },
    persons: {
      getIdentityByPlatformId: async () => undefined,
      getById: async () => undefined,
    },
    chats: { findByExternalIdSmart: async () => ({ id: 'chat-uuid-1', settings: null }) },
    messages: {
      list: async () => ({ items: [] }),
      getByExternalId: async (_chatId: string, externalId: string) => storedMessages.get(externalId) ?? null,
    },
  } as unknown as Services;
}

function makeInstance(overrides: Record<string, unknown> = {}): Parameters<typeof __test__.dispatchToAgent>[1] {
  return {
    id: 'inst-1',
    name: 'Test Instance',
    channel: 'whatsapp-baileys',
    agentProviderId: 'prov-webhook-1',
    agentInternalId: 'agent-1',
    agentType: 'agent',
    agentSessionStrategy: 'per_chat',
    agentPrefixSenderName: false,
    agentWaitForMedia: true,
    agentSendMediaPath: false,
    agentSendMediaPathTypes: null,
    enableAutoSplit: true,
    tenantId: null,
    ...overrides,
  } as unknown as Parameters<typeof __test__.dispatchToAgent>[1];
}

function bufferedMessage(
  externalId: string,
  content: BufferedMessage['payload']['content'],
  rawPayload: Record<string, unknown> = {},
  channelType: BufferedMessage['metadata']['channelType'] = 'whatsapp-baileys',
): BufferedMessage {
  return {
    payload: {
      externalId,
      chatId: 'chat-1',
      from: '5511999999999',
      content,
      rawPayload,
    },
    metadata: {
      instanceId: 'inst-1',
      channelType,
      traceId: TRACE_ID,
      correlationId: `corr-${externalId}`,
      eventId: `evt-${externalId}`,
    },
    timestamp: Date.now(),
  };
}

async function dispatchBatch(
  messages: BufferedMessage[],
  instanceOverrides: Record<string, unknown> = {},
): Promise<WebhookPayload> {
  const db = stubDb();
  const instance = makeInstance(instanceOverrides);
  const channel = (instanceOverrides.channel ?? 'whatsapp-baileys') as Parameters<typeof __test__.dispatchToAgent>[4];
  await __test__.dispatchToAgent(
    makeServices(db),
    instance,
    messages,
    'dm',
    channel,
    'chat-1',
    '5511999999999',
    'person-uuid-1',
    'User',
    TRACE_ID,
    undefined,
    undefined,
    db,
  );
  expect(posted).toHaveLength(1);
  return posted[0] as WebhookPayload;
}

describe('agent dispatcher — webhook content.media (#1817)', () => {
  test('1. described image emits description entry and keeps content.text byte-identical', async () => {
    storedMessages.set('ext-img-1', {
      id: 'msg-img-1',
      imageDescription: 'A receipt showing total 50.00',
      mediaLocalPath: null,
    });

    const payload = await dispatchBatch([
      bufferedMessage('ext-img-1', {
        type: 'image',
        mediaUrl: 'inst-1/2026-10/receipt.jpg',
        mimeType: 'image/jpeg',
      }),
    ]);

    expect(payload.content.text).toBe('\u{1F5BC}\uFE0F: A receipt showing total 50.00');
    expect(payload.content.media).toEqual([{ type: 'image', processed: 'description' }]);
  });

  test('2. transcribed audio emits transcription entry and keeps content.text byte-identical', async () => {
    storedMessages.set('ext-aud-1', {
      id: 'msg-aud-1',
      transcription: 'I would like to reschedule my appointment',
      mediaLocalPath: null,
    });

    const payload = await dispatchBatch([
      bufferedMessage('ext-aud-1', {
        type: 'audio',
        mediaId: 'cloud-media-id-1',
        mimeType: 'audio/ogg',
      }),
    ]);

    expect(payload.content.text).toBe('\u{1F3B5}: I would like to reschedule my appointment');
    expect(payload.content.media).toEqual([{ type: 'audio', processed: 'transcription' }]);
  });

  test('3. media whose processing was unavailable emits unavailable entry and keeps content.text byte-identical', async () => {
    storedMessages.set('ext-img-err', {
      id: 'msg-img-err',
      imageDescription: '[error: media processing failed — timeout]',
      mediaLocalPath: null,
    });

    const payload = await dispatchBatch([
      bufferedMessage('ext-img-err', {
        type: 'image',
        mediaUrl: 'inst-1/2026-10/broken.jpg',
        mimeType: 'image/jpeg',
      }),
    ]);

    expect(payload.content.text).toBe('\u{1F5BC}\uFE0F: [media processing unavailable]');
    expect(payload.content.media).toEqual([{ type: 'image', processed: 'unavailable' }]);
  });

  test('extracted document, described video, and non-AI-processed media emit matching processed kinds', async () => {
    storedMessages.set('ext-doc-1', {
      id: 'msg-doc-1',
      documentExtraction: 'Order summary page 1',
      mediaLocalPath: null,
    });
    storedMessages.set('ext-vid-1', {
      id: 'msg-vid-1',
      videoDescription: 'Short product walkthrough clip',
      mediaLocalPath: null,
    });

    const docPayload = await dispatchBatch([
      bufferedMessage('ext-doc-1', {
        type: 'document',
        mediaUrl: 'inst-1/2026-10/summary.pdf',
        mimeType: 'application/pdf',
      }),
    ]);
    expect(docPayload.content.text).toBe('\u{1F4C4}: Order summary page 1');
    expect(docPayload.content.media).toEqual([{ type: 'document', processed: 'extraction' }]);

    posted = [];
    const vidPayload = await dispatchBatch([
      bufferedMessage('ext-vid-1', {
        type: 'video',
        mediaUrl: 'inst-1/2026-10/clip.mp4',
        mimeType: 'video/mp4',
      }),
    ]);
    expect(vidPayload.content.text).toBe('\u{1F3A5}: Short product walkthrough clip');
    expect(vidPayload.content.media).toEqual([{ type: 'video', processed: 'description' }]);

    posted = [];
    const stickerPayload = await dispatchBatch([
      bufferedMessage('ext-sticker-1', {
        type: 'sticker',
        mediaUrl: 'inst-1/2026-10/wave.webp',
        mimeType: 'image/webp',
      }),
      bufferedMessage('ext-txt-after-sticker', {
        type: 'text',
        text: 'Hello there',
      }),
    ]);
    expect(stickerPayload.content.text).toBe('Hello there');
    expect(stickerPayload.content.media).toEqual([{ type: 'sticker', processed: 'unavailable' }]);

    posted = [];
    const noWaitPayload = await dispatchBatch(
      [
        bufferedMessage('ext-nowait-1', {
          type: 'image',
          text: 'Photo caption',
          mediaUrl: 'inst-1/2026-10/photo.jpg',
          mimeType: 'image/jpeg',
        }),
      ],
      { agentWaitForMedia: false },
    );
    expect(noWaitPayload.content.text).toBe('Photo caption');
    expect(noWaitPayload.content.media).toEqual([{ type: 'image', processed: 'unavailable' }]);
  });

  test('4. asc-flow media with mediaResolved === false emits not_fetched and keeps fallback text byte-identical', async () => {
    const fallbackText = '[o beneficiário enviou um áudio, mas não foi possível ler o conteúdo]';

    const payload = await dispatchBatch(
      [
        bufferedMessage(
          'ext-asc-1',
          { type: 'text', text: fallbackText },
          {
            ascFlow: {
              codAtendimento: '22204897',
              hasPhone: true,
              mediaFilename: '1820260901wamid.abc123.ogg',
              mediaType: 'audio' satisfies ContentType,
              mediaResolved: false,
            },
          },
          'asc-flow',
        ),
      ],
      { channel: 'asc-flow' },
    );

    expect(payload.content.text).toBe(fallbackText);
    expect(payload.content.media).toEqual([{ type: 'audio', processed: 'not_fetched' }]);
  });

  test('4b. asc-flow mediaResolved === false infers type from mediaFilename when mediaType is absent', async () => {
    const fallbackImageText = '[o beneficiário enviou uma imagem, mas não foi possível ler o conteúdo]';
    const imagePayload = await dispatchBatch(
      [
        bufferedMessage(
          'ext-asc-img',
          { type: 'text', text: fallbackImageText },
          {
            ascFlow: {
              codAtendimento: '22204897',
              mediaFilename: '1820260901wamid.xyz789.jpg',
              mediaResolved: false,
            },
          },
          'asc-flow',
        ),
      ],
      { channel: 'asc-flow' },
    );

    expect(imagePayload.content.text).toBe(fallbackImageText);
    expect(imagePayload.content.media).toEqual([{ type: 'image', processed: 'not_fetched' }]);

    posted = [];
    const fallbackDocText = '[o beneficiário enviou um arquivo, mas não foi possível ler o conteúdo]';
    const unknownExtPayload = await dispatchBatch(
      [
        bufferedMessage(
          'ext-asc-bin',
          { type: 'text', text: fallbackDocText },
          {
            ascFlow: {
              codAtendimento: '22204897',
              mediaFilename: '1820260901wamid.xyz789.xyz',
              mediaResolved: false,
            },
          },
          'asc-flow',
        ),
      ],
      { channel: 'asc-flow' },
    );

    expect(unknownExtPayload.content.text).toBe(fallbackDocText);
    expect(unknownExtPayload.content.media).toEqual([{ type: 'document', processed: 'not_fetched' }]);
  });

  test('5. debounced batch with two media messages preserves order and keeps content.text byte-identical', async () => {
    storedMessages.set('ext-batch-1', {
      id: 'msg-batch-1',
      imageDescription: 'Front of the form',
      mediaLocalPath: null,
    });
    storedMessages.set('ext-batch-2', {
      id: 'msg-batch-2',
      transcription: 'Here is the photo I mentioned',
      mediaLocalPath: null,
    });

    const payload = await dispatchBatch([
      bufferedMessage('ext-batch-1', {
        type: 'image',
        mediaUrl: 'inst-1/2026-10/form.jpg',
        mimeType: 'image/jpeg',
      }),
      bufferedMessage('ext-batch-2', {
        type: 'audio',
        mediaUrl: 'inst-1/2026-10/note.ogg',
        mimeType: 'audio/ogg',
      }),
    ]);

    expect(payload.content.text).toBe('\u{1F5BC}\uFE0F: Front of the form\n\u{1F3B5}: Here is the photo I mentioned');
    expect(payload.content.media).toEqual([
      { type: 'image', processed: 'description' },
      { type: 'audio', processed: 'transcription' },
    ]);
  });

  test('5b. debounced batch mixing asc-flow unfetched media and processed media preserves chronological order', async () => {
    const fallbackText = '[o beneficiário enviou um áudio, mas não foi possível ler o conteúdo]';
    storedMessages.set('ext-mix-2', {
      id: 'msg-mix-2',
      imageDescription: 'Scanned document page',
      mediaLocalPath: null,
    });

    const payload = await dispatchBatch(
      [
        bufferedMessage(
          'ext-mix-1',
          { type: 'text', text: fallbackText },
          {
            ascFlow: {
              codAtendimento: '22204897',
              mediaFilename: '1820260901wamid.mix1.ogg',
              mediaType: 'audio' satisfies ContentType,
              mediaResolved: false,
            },
          },
          'asc-flow',
        ),
        bufferedMessage(
          'ext-mix-2',
          {
            type: 'image',
            mediaUrl: 'inst-1/2026-10/page.jpg',
            mimeType: 'image/jpeg',
          },
          {},
          'asc-flow',
        ),
      ],
      { channel: 'asc-flow' },
    );

    expect(payload.content.text).toBe(`${fallbackText}\n\u{1F5BC}\uFE0F: Scanned document page`);
    expect(payload.content.media).toEqual([
      { type: 'audio', processed: 'not_fetched' },
      { type: 'image', processed: 'description' },
    ]);
  });

  test('6. text-only turn omits content.media key entirely and keeps content.text byte-identical', async () => {
    const payload = await dispatchBatch([
      bufferedMessage('ext-text-1', {
        type: 'text',
        text: 'Hello, can you help me?',
      }),
    ]);

    expect(payload.content.text).toBe('Hello, can you help me?');
    expect('media' in payload.content).toBe(false);
  });
});
