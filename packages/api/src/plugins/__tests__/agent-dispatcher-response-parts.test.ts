/**
 * `sendResponseParts` — the one funnel every agent reply leaves through.
 *
 * One reply becomes N sends: the provider splits it on blank lines
 * (`agno-provider.ts`, `enableAutoSplit`) and each part goes out on its own.
 * Every channel but one wants exactly that. asc-flow's transport carries a
 * SINGLE answer per polled turn, so it has to know where a reply ENDS — its
 * first part used to answer the poll, the flow collected it and closed the
 * turn, and parts 2..N were refused as undeliverable (atendimento 22325225).
 *
 * `partIndex`/`partCount` is that signal, and it must count the sends that
 * really happen — a part the sanitizer empties never reaches the plugin.
 */

import { afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ChannelCapabilities, ChannelPlugin, OutgoingContent } from '@omni/channel-sdk';
import { CHANNEL_TYPES, type ChannelType } from '@omni/core';

const EXPECTED_NATIVE_BUTTON_CHANNELS = [
  'asc',
  'asc-flow',
  'harness',
  'hermes',
  'telegram',
  'whatsapp-business',
] as const satisfies readonly ChannelType[];

const EXPECTED_NATIVE_BUTTON_SET = new Set<ChannelType>(EXPECTED_NATIVE_BUTTON_CHANNELS);

const packagesRoot = resolve(import.meta.dir, '..', '..', '..', '..');
const realCapabilities = new Map<ChannelType, ChannelCapabilities>();

const sends: Array<{ text: string; content: OutgoingContent; metadata: Record<string, unknown> }> = [];
let capabilitiesOverride: Partial<ChannelCapabilities> | null = null;

// Mock the plugin loader — same pattern as agent-dispatch-error-message.test.ts.
// Without it the module init crashes loading the parent agent-dispatcher.ts.
mock.module('../loader', () => ({
  getPlugin: mock(async (channel: ChannelType) => ({
    get capabilities() {
      const declared = realCapabilities.get(channel);
      if (!declared) {
        throw new Error(`No declared capabilities loaded for channel: ${channel}`);
      }
      return capabilitiesOverride ? { ...declared, ...capabilitiesOverride } : declared;
    },
    async sendMessage(_instanceId: string, message: { content: OutgoingContent; metadata: Record<string, unknown> }) {
      sends.push({ text: message.content.text ?? '', content: message.content, metadata: message.metadata });
      return { success: true, timestamp: Date.now() };
    },
  })),
}));

import { __test__ } from '../agent-dispatcher';

const NO_DELAY = { mode: 'disabled', fixedMs: 0, minMs: 0, maxMs: 0 } as const;

beforeAll(async () => {
  const channelPackages = readdirSync(packagesRoot).filter((p) => p.startsWith('channel-') && p !== 'channel-sdk');
  for (const pkg of channelPackages) {
    const plugin = (await import(join(packagesRoot, pkg, 'src/index.ts'))).default as ChannelPlugin;
    realCapabilities.set(plugin.id, plugin.capabilities);
  }
});

afterEach(() => {
  capabilitiesOverride = null;
});

const send = (parts: string[], channel: ChannelType = 'asc-flow') => {
  sends.length = 0;
  return __test__.sendResponseParts(channel, 'inst-1', '42', parts, NO_DELAY);
};

const sendDirect = (text: string, channel: ChannelType) => {
  sends.length = 0;
  return __test__.sendTextMessage(channel, 'inst-1', '42', text);
};

describe('sendResponseParts stamps where each send sits in the reply', () => {
  it('numbers every part of one reply', async () => {
    await send(['primeiro', 'segundo', 'terceiro']);

    expect(sends.map((s) => s.text)).toEqual(['primeiro', 'segundo', 'terceiro']);
    expect(sends.map((s) => [s.metadata.partIndex, s.metadata.partCount])).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
    ]);
  });

  it('marks a single-part reply as its own last part', async () => {
    await send(['so uma']);

    expect(sends).toHaveLength(1);
    expect(sends[0]?.metadata).toMatchObject({ partIndex: 0, partCount: 1 });
  });

  it('counts the sends that happen, not the parts that came in', async () => {
    // A part that is nothing but an internal routing header never reaches the
    // plugin. Counting it would leave asc-flow holding the reply for a last
    // part that never arrives.
    await send(['primeiro', '[channel:asc-flow instance:inst-1 chat:42]', 'ultimo']);

    expect(sends.map((s) => s.text)).toEqual(['primeiro', 'ultimo']);
    expect(sends.map((s) => s.metadata.partCount)).toEqual([2, 2]);
    expect(sends.at(-1)?.metadata.partIndex).toBe(1);
  });
});

describe('agent option delivery', () => {
  it('loads real declared capabilities for every channel in CHANNEL_TYPES', () => {
    expect([...realCapabilities.keys()].sort()).toEqual([...CHANNEL_TYPES].sort());

    const declaredTextButtons = [...realCapabilities.entries()]
      .filter(([, caps]) => caps.textSendRendersButtons === true)
      .map(([channel]) => channel)
      .sort();
    expect(declaredTextButtons).toEqual([...EXPECTED_NATIVE_BUTTON_CHANNELS]);
  });

  it('routes reply options by declared channel capabilities across all CHANNEL_TYPES', async () => {
    const renderedWithButtons: ChannelType[] = [];

    for (const channel of CHANNEL_TYPES) {
      await send(['Pick: [[options: First | Second]]'], channel);

      if (EXPECTED_NATIVE_BUTTON_SET.has(channel)) {
        renderedWithButtons.push(channel);
        expect(sends).toHaveLength(1);
        expect(sends[0]?.text).toBe('Pick:');
        expect(sends[0]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);
      } else {
        expect(sends.map((s) => s.text).join('\n')).toBe('Pick:\n\n• First\n• Second');
        expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
      }
    }

    expect(renderedWithButtons.sort()).toEqual([...EXPECTED_NATIVE_BUTTON_CHANNELS]);
  });

  it.each(['slack', 'discord'] as const)(
    'keeps every option as text on %s despite declaring canSendButtons without textSendRendersButtons',
    async (channel) => {
      const caps = realCapabilities.get(channel);
      expect(caps?.canSendButtons).toBe(true);
      expect(caps?.textSendRendersButtons).not.toBe(true);

      await send(['Pick: [[options: First | Second]]'], channel);

      expect(sends.map((s) => s.text).join('\n')).toBe('Pick:\n\n• First\n• Second');
      expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
    },
  );

  it('requires both canSendButtons and textSendRendersButtons', async () => {
    capabilitiesOverride = { canSendButtons: false, textSendRendersButtons: true };
    await send(['Pick: [[options: First | Second]]'], 'telegram');
    expect(sends.map((s) => s.text).join('\n')).toBe('Pick:\n\n• First\n• Second');
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);

    capabilitiesOverride = { canSendButtons: true, textSendRendersButtons: false };
    await send(['Pick: [[options: First | Second]]'], 'telegram');
    expect(sends.map((s) => s.text).join('\n')).toBe('Pick:\n\n• First\n• Second');
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);

    capabilitiesOverride = { canSendButtons: true, textSendRendersButtons: undefined };
    await send(['Pick: [[options: First | Second]]'], 'telegram');
    expect(sends.map((s) => s.text).join('\n')).toBe('Pick:\n\n• First\n• Second');
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);

    for (const channel of ['slack', 'webchat'] as const) {
      capabilitiesOverride = { canSendButtons: true, textSendRendersButtons: true };
      await send(['Pick: [[options: First | Second]]'], channel);
      expect(sends).toHaveLength(1);
      expect(sends[0]?.text).toBe('Pick:');
      expect(sends[0]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);
    }
  });

  it('applies the same capability check on direct sendTextMessage calls without preparedReply', async () => {
    await sendDirect('Pick: [[options: First | Second]]', 'whatsapp-business');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe('Pick:');
    expect(sends[0]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);

    await sendDirect('Pick: [[options: First | Second]]', 'slack');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe('Pick:\n\n• First\n• Second');
    expect(sends[0]?.content.buttons).toBeUndefined();

    capabilitiesOverride = { canSendButtons: true, textSendRendersButtons: true };
    await sendDirect('Pick: [[options: First | Second]]', 'slack');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe('Pick:');
    expect(sends[0]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);

    capabilitiesOverride = { canSendButtons: true, textSendRendersButtons: false };
    await sendDirect('Pick: [[options: First | Second]]', 'telegram');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe('Pick:\n\n• First\n• Second');
    expect(sends[0]?.content.buttons).toBeUndefined();

    capabilitiesOverride = { canSendButtons: false, textSendRendersButtons: true };
    await sendDirect('Pick: [[options: First | Second]]', 'telegram');
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toBe('Pick:\n\n• First\n• Second');
    expect(sends[0]?.content.buttons).toBeUndefined();
  });

  it('extracts a marker across the text limit and preserves option lines', async () => {
    const body = 'x'.repeat(3985);
    await send([`${body} [[options: First | Second]]`]);

    expect(sends.map((s) => s.text).join('\n\n')).toBe(`${body}\n\n• First\n• Second`);
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
    expect(sends.every((s) => !s.text.includes('[['))).toBe(true);
  });

  it('never sends a raw marker when the marker is the only part', async () => {
    await send(['[[options: First | Second]]']);

    expect(sends.map((s) => s.text)).toEqual(['• First\n• Second']);
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
  });
  it.each(['whatsapp-business', 'telegram', 'hermes', 'asc', 'asc-flow', 'harness'] as const)(
    'sends short distinct choices natively on %s',
    async (channel) => {
      await send([`${'x'.repeat(1024)} [[options: First | Second]]`], channel);

      expect(sends).toHaveLength(1);
      expect(sends.map((s) => s.text).join('')).toBe('x'.repeat(1024));
      expect(sends.slice(0, -1).every((s) => s.content.buttons === undefined)).toBe(true);
      expect(sends.at(-1)?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);
      expect(sends.at(-1)?.metadata).toMatchObject({ partIndex: sends.length - 1, partCount: sends.length });
    },
  );
  it.each([
    ['whatsapp-business', 'x'.repeat(1025), ['First', 'Second']],
    ['asc-flow', 'x'.repeat(1025), ['First', 'Second']],
    ['telegram', 'Pick:', ['界'.repeat(22), 'Second']],
    ['whatsapp-business', 'Pick:', ['Consultation with specialist A', 'Consultation with specialist B']],
    ['telegram', 'Pick:', ['x'.repeat(21), 'Second']],
    ['telegram', 'Pick:', ['First', 'First']],
    ['whatsapp-business', 'Pick:', Array.from({ length: 11 }, (_, i) => `Choice ${i}`)],
  ] as const)('preserves every option as text on %s with body %s and labels %j', async (channel, body, options) => {
    await send([`${body} [[options: ${options.join(' | ')}]]`], channel);

    expect(sends.map((s) => s.content.text).join('')).toBe(`${body}\n\n${options.map((o) => `• ${o}`).join('\n')}`);
    expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
  });
  it('extracts from the whole reply when an option marker spans response parts', async () => {
    await send(['Pick:', '[[options: First |', 'Second]]'], 'telegram');

    expect(sends.map((s) => s.text)).toEqual(['Pick:']);
    expect(sends[0]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);
    expect(sends[0]?.metadata).toMatchObject({ partIndex: 0, partCount: 1 });
  });

  describe('a routing header that chunking moves to the start of a chunk', () => {
    const header = '[channel:telegram instance:abc chat:private]';
    const body = 'x'.repeat(4095);

    it('is stripped from every chunk', async () => {
      await send([`${body} ${header} Visible answer`], 'telegram');

      expect(sends.map((s) => s.content.text)).toEqual([body, 'Visible answer']);
    });

    it('is stripped while the options stay once on the last send', async () => {
      // A body over 1024 characters keeps its options as text lines, never native buttons.
      await send([`${body} ${header} Visible answer [[opções: Sim | Não]]`], 'telegram');

      expect(sends.map((s) => s.content.text)).toEqual([body, 'Visible answer\n\n• Sim\n• Não']);
      expect(sends.every((s) => s.content.buttons === undefined)).toBe(true);
    });

    it('keeps the buttons on the last send when the final part is only the header', async () => {
      await send(['Pick:', `[[opções: Sim | Não]] ${header}`], 'telegram');

      expect(sends.map((s) => s.content.text)).toEqual(['Pick:']);
      expect(sends[0]?.content.buttons).toEqual([{ text: 'Sim' }, { text: 'Não' }]);
      expect(sends[0]?.metadata).toMatchObject({ partIndex: 0, partCount: 1 });
    });
  });

  it('attaches a marker-only part to the preceding reply body once', async () => {
    await send(['First paragraph', 'Pick:', '[[options: First | Second]]'], 'telegram');

    expect(sends.map((s) => s.text)).toEqual(['First paragraph', 'Pick:']);
    expect(sends[0]?.content.buttons).toBeUndefined();
    expect(sends[1]?.content.buttons).toEqual([{ text: 'First' }, { text: 'Second' }]);
  });
});
