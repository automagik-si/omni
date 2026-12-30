/**
 * Grammy Bot client wrapper
 *
 * Creates and manages grammy Bot instances for Telegram connections.
 */

import { createLogger } from '@omni/core';
import type { TelegramBotLike } from './grammy-shim';

const log = createLogger('telegram:client');

/** Active bot instances keyed by instance ID */
const bots = new Map<string, TelegramBotLike>();

/** How long stopping waits for the last `getUpdates`, which confirms the updates already handled. */
const STOP_TIMEOUT_MS = 5_000;

/**
 * Create a new grammy Bot instance
 *
 * @param beforeCall - Called before every Bot API call, polling included; throws to keep it from leaving
 */
export async function createBot(instanceId: string, token: string, beforeCall?: () => void): Promise<TelegramBotLike> {
  if (bots.has(instanceId)) {
    log.warn('Bot already exists for instance, destroying old one', { instanceId });
    await destroyBot(instanceId);
  }

  // Lazy-load grammy to keep modules importable in tests without loading grammy.
  const { Bot, InputFile } = await import('grammy');
  const bot = new Bot(token, {
    client: {
      // Keep grammY's long upload budget for multipart media.
      timeoutSeconds: 500,
      // node-fetch falls back to the global keep-alive agent, which retires idle sockets.
      baseFetchConfig: { agent: false },
    },
  });

  function hasUpload(value: unknown): boolean {
    return (
      value instanceof InputFile ||
      (typeof value === 'object' && value !== null && Object.values(value).some(hasUpload))
    );
  }

  bot.api.config.use(async (prev, method, payload, signal) => {
    if (hasUpload(payload)) return prev(method, payload, signal);

    // Short calls, including the 30s getUpdates long poll, have a 45s deadline.
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Telegram ${method} timed out after 45 seconds`));
        controller.abort();
      }, 45000);
    });
    try {
      // grammY's Node types use abort-controller; its runtime also accepts native signals.
      const requestSignal = controller.signal as unknown as NonNullable<typeof signal>;
      return await Promise.race([prev(method, payload, requestSignal), deadline]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
  });
  if (beforeCall) {
    // The last one installed runs first.
    bot.api.config.use((prev, method, payload, signal) => {
      beforeCall();
      return prev(method, payload, signal);
    });
  }
  const wrapped = bot as unknown as TelegramBotLike;
  bots.set(instanceId, wrapped);

  log.info('Created grammy Bot', { instanceId });
  return wrapped;
}

/**
 * Get an existing bot instance
 */
export function getBot(instanceId: string): TelegramBotLike | undefined {
  return bots.get(instanceId);
}

/**
 * Destroy a bot instance and clean up. Resolves once it stopped polling: Telegram answers a second
 * poller with 409, so nobody else may start before that.
 */
export async function destroyBot(instanceId: string): Promise<void> {
  const bot = bots.get(instanceId);
  if (!bot) return;
  bots.delete(instanceId);
  const stopped = bot.stop();
  if (stopped instanceof Promise) await settled(stopped, instanceId);
  log.info('Destroyed grammy Bot', { instanceId });
}

async function settled(stopped: Promise<unknown>, instanceId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, STOP_TIMEOUT_MS);
  });
  try {
    await Promise.race([stopped, late]);
  } catch (error) {
    log.warn('Bot stopped without confirming its last updates', { instanceId, error: String(error) });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Check if a bot instance exists and is initialized
 */
export function isBotReady(instanceId: string): boolean {
  return bots.has(instanceId);
}

/**
 * Get bot info (requires bot.init() to have been called)
 */
export function getBotInfo(instanceId: string): TelegramBotLike['botInfo'] | undefined {
  const bot = bots.get(instanceId);
  return bot?.botInfo;
}
