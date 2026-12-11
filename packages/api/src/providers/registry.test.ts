/**
 * ProviderRegistry.resolve refuses a provider name that is not registered (#1915).
 *
 * Before, a configured `<capability>.provider` naming an unregistered provider quietly resolved to
 * the first registered one, which sent the media to a vendor the install never chose.
 */

import { describe, expect, it, mock } from 'bun:test';
import { ERROR_CODES, OmniError } from '@omni/core';
import { ProviderRegistry, type ProviderSettingsReader } from './registry';
import type { ISttProvider } from './types';

function sttStub(name: string): ISttProvider & { transcribe: ReturnType<typeof mock> } {
  return {
    name,
    transcribe: mock(async () => ({ text: `from ${name}`, processingMs: 1 })),
  };
}

function settingsWith(values: Record<string, string>): ProviderSettingsReader {
  return { getString: async (key: string) => values[key] };
}

function registryWith(settings?: ProviderSettingsReader) {
  const registry = new ProviderRegistry();
  if (settings) registry.setSettings(settings);
  const first = sttStub('openai');
  const second = sttStub('groq');
  registry.register('stt', first.name, first);
  registry.register('stt', second.name, second);
  return { registry, first, second };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('ProviderRegistry.resolve', () => {
  it('refuses a configured default that is not registered, naming the value and the capability', async () => {
    const { registry, first } = registryWith(settingsWith({ 'stt.provider': 'nonexistent' }));

    const error = await rejection(registry.resolve('stt'));

    expect(error).toBeInstanceOf(OmniError);
    expect((error as OmniError).code).toBe(ERROR_CODES.VALIDATION);
    expect((error as OmniError).message).toContain('"nonexistent"');
    expect((error as OmniError).message).toContain('stt.provider');
    expect((error as OmniError).message).toContain('"stt"');
    expect((error as OmniError).context).toMatchObject({
      capability: 'stt',
      provider: 'nonexistent',
      source: 'stt.provider',
      available: ['openai', 'groq'],
    });
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('refuses an explicit provider that is not registered', async () => {
    const { registry, first } = registryWith(settingsWith({}));

    const error = await rejection(registry.resolve('stt', 'nonexistent'));

    expect(error).toBeInstanceOf(OmniError);
    expect((error as OmniError).code).toBe(ERROR_CODES.VALIDATION);
    expect((error as OmniError).message).toContain('"nonexistent"');
    expect((error as OmniError).message).toContain('"stt"');
    expect((error as OmniError).context).toMatchObject({ capability: 'stt', provider: 'nonexistent' });
    expect(first.transcribe).not.toHaveBeenCalled();
  });

  it('uses the first registered provider when nothing is configured', async () => {
    const { registry, first } = registryWith(settingsWith({}));
    expect(await registry.resolve('stt')).toBe(first);
  });

  it('uses the first registered provider when no settings reader is wired', async () => {
    const { registry, first } = registryWith();
    expect(await registry.resolve('stt')).toBe(first);
  });

  it('uses the configured default when it is registered', async () => {
    const { registry, second } = registryWith(settingsWith({ 'stt.provider': 'groq' }));
    expect(await registry.resolve('stt')).toBe(second);
  });

  it('lets an explicit provider override the configured default', async () => {
    const { registry, first } = registryWith(settingsWith({ 'stt.provider': 'nonexistent' }));
    expect(await registry.resolve('stt', 'openai')).toBe(first);
  });
});

/** A reader that honours the env fallback name the way SettingsService.getString does. */
function settingsWithEnv(values: Record<string, string>, env: Record<string, string>) {
  const calls: Array<{ key: string; envFallback?: string }> = [];
  const reader: ProviderSettingsReader = {
    getString: async (key: string, envFallback?: string) => {
      calls.push({ key, envFallback });
      return values[key] ?? (envFallback ? env[envFallback] : undefined);
    },
  };
  return { reader, calls };
}

describe('ProviderRegistry.resolve env fallback (#1935)', () => {
  it('reads STT_PROVIDER when stt.provider is not set, as the media processor does', async () => {
    const { reader } = settingsWithEnv({}, { STT_PROVIDER: 'groq' });
    const { registry, second } = registryWith(reader);
    expect(await registry.resolve('stt')).toBe(second);
  });

  it('lets the stored stt.provider win over STT_PROVIDER', async () => {
    const { reader } = settingsWithEnv({ 'stt.provider': 'openai' }, { STT_PROVIDER: 'groq' });
    const { registry, first } = registryWith(reader);
    expect(await registry.resolve('stt')).toBe(first);
  });

  it('refuses an STT_PROVIDER value that is not registered', async () => {
    const { reader } = settingsWithEnv({}, { STT_PROVIDER: 'nonexistent' });
    const { registry } = registryWith(reader);
    const error = await rejection(registry.resolve('stt'));
    expect(error).toBeInstanceOf(OmniError);
    expect((error as OmniError).message).toContain('"nonexistent"');
  });

  it('passes no env name for capabilities without one and no default value', async () => {
    const { reader, calls } = settingsWithEnv({}, { STT_PROVIDER: 'groq' });
    const registry = new ProviderRegistry();
    registry.setSettings(reader);
    const tts = { name: 'first-tts', synthesize: mock(async () => ({})) };
    registry.register('tts', tts.name, tts as never);
    expect(await registry.resolve('tts')).toBe(tts as never);
    expect(calls).toEqual([{ key: 'tts.provider', envFallback: undefined }]);
  });
});
