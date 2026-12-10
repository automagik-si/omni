/**
 * CLI `omni pair` / `omni pair status` / `omni pair unpair` tests (RFC-0008, issue #1916 part B).
 *
 * Uses a mocked pairing client and injected sleep/clock/signal so no network
 * calls or real timers run.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { createOmniClient } from '@omni/sdk';

interface OutputCall {
  readonly fn: string;
  readonly args: readonly unknown[];
}

const outputCalls: OutputCall[] = [];
let currentFormat: 'human' | 'json' = 'human';

const capture =
  (fn: string) =>
  (...args: unknown[]): void => {
    outputCalls.push({ fn, args });
  };

interface ExitError extends Error {
  exitCode: number;
}

function isExitError(err: unknown): err is ExitError {
  return err instanceof Error && typeof (err as ExitError).exitCode === 'number';
}

mock.module('../../output.js', () => ({
  error: (message: string, details?: unknown, exitCode = 1): never => {
    outputCalls.push({ fn: 'error', args: [message, details, exitCode] });
    const err = new Error(message) as ExitError;
    err.exitCode = exitCode;
    throw err;
  },
  success: capture('success'),
  info: capture('info'),
  warn: capture('warn'),
  raw: capture('raw'),
  data: capture('data'),
  list: capture('list'),
  keyValue: capture('keyValue'),
  header: capture('header'),
  dim: capture('dim'),
  tip: capture('tip'),
  disableColors: mock(),
  areColorsEnabled: () => true,
  setMaxCellWidth: mock(),
  getCurrentFormat: () => currentFormat,
  flushStdout: () => Promise.resolve(),
}));

const { createPairCommand, __testables } = await import('../pair');
const { handlePair, handlePairStatus, handlePairUnpair } = __testables;

interface MockPairingClient {
  pairing: {
    start: ReturnType<typeof mock>;
    poll: ReturnType<typeof mock>;
    status: ReturnType<typeof mock>;
    unpair: ReturnType<typeof mock>;
  };
}

const DEFAULT_START = {
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://id.example.com/device',
  verification_uri_complete: 'https://id.example.com/device?user_code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
};

function makeClient(overrides: Partial<MockPairingClient['pairing']> = {}): MockPairingClient {
  return {
    pairing: {
      start: mock(async () => DEFAULT_START),
      poll: mock(async () => ({
        status: 'paired' as const,
        accountName: 'Install Owner',
        grantId: 'grant-001',
        pairedAt: '2026-12-10T00:05:00.000Z',
      })),
      status: mock(async () => ({
        status: 'unpaired' as const,
        issuerUrl: null,
        clientId: null,
        resource: null,
        accountName: null,
        grantId: null,
        pairedAt: null,
        lastRefreshAt: null,
        accessTokenExpiresAt: null,
        pending: null,
      })),
      unpair: mock(async () => ({ unpaired: true, revoked: true })),
      ...overrides,
    },
  };
}

function printed(): string {
  return JSON.stringify(outputCalls);
}

async function exitCodeOf(run: () => Promise<unknown>): Promise<number> {
  try {
    await run();
  } catch (err) {
    if (isExitError(err)) return err.exitCode;
    throw err;
  }
  throw new Error('expected handler to exit non-zero, but it returned normally');
}

beforeEach(() => {
  outputCalls.length = 0;
  currentFormat = 'human';
});

describe('omni pair command structure', () => {
  test('registers pair with status and unpair subcommands', () => {
    const cmd = createPairCommand();
    expect(cmd.name()).toBe('pair');
    const names = cmd.commands.map((sub) => sub.name()).sort();
    expect(names).toEqual(['status', 'unpair']);
  });
});

describe('omni pair (start + poll flow)', () => {
  test('prints code and verification_uri_complete, polls pending and slow_down, then succeeds on paired', async () => {
    const replies = [
      { status: 'pending' as const, interval: 5 },
      { status: 'slow_down' as const, interval: 10 },
      {
        status: 'paired' as const,
        accountName: 'Install Owner',
        grantId: 'grant-001',
        pairedAt: '2026-12-10T00:05:00.000Z',
      },
    ];
    let pollIdx = 0;
    const client = makeClient({
      poll: mock(async () => replies[pollIdx++]),
    });

    const sleeps: number[] = [];
    let clock = 1_000_000;
    const result = await handlePair(client as never, {
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    });

    expect(result).toEqual({
      status: 'paired',
      accountName: 'Install Owner',
      grantId: 'grant-001',
      pairedAt: '2026-12-10T00:05:00.000Z',
    });
    // Initial wait 5s, after pending wait 5s, after slow_down wait 10s
    expect(sleeps).toEqual([5000, 5000, 10000]);
    expect(client.pairing.start).toHaveBeenCalledTimes(1);
    expect(client.pairing.poll).toHaveBeenCalledTimes(3);

    const out = printed();
    expect(out).toContain('ABCD-EFGH');
    expect(out).toContain('https://id.example.com/device?user_code=ABCD-EFGH');
    expect(out).toContain('Install Owner');
  });

  test('strips terminal control characters from user_code and verification URL', async () => {
    const client = makeClient({
      start: mock(async () => ({
        ...DEFAULT_START,
        user_code: 'AB\u001b[31mCD\u001b[0m-EFGH',
        verification_uri_complete: 'https://id.example.com/device?\u001b[31mcode=ABCD\u001b[0m',
      })),
    });

    let clock = 0;
    await handlePair(client as never, {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    });

    const out = printed();
    expect(out).not.toContain('\u001b[');
    expect(out).toContain('ABCD-EFGH');
    expect(out).toContain('https://id.example.com/device?code=ABCD');
  });

  test('exits non-zero when authorization is denied', async () => {
    const replies = [{ status: 'pending' as const, interval: 2 }, { status: 'denied' as const }];
    let pollIdx = 0;
    const client = makeClient({
      start: mock(async () => ({ ...DEFAULT_START, interval: 2 })),
      poll: mock(async () => replies[pollIdx++]),
    });

    let clock = 0;
    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    );

    expect(code).toBe(1);
    expect(printed()).toContain('denied');
  });

  test('exits non-zero when server reports expired', async () => {
    const client = makeClient({
      poll: mock(async () => ({ status: 'expired' as const })),
    });

    let clock = 0;
    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    );

    expect(code).toBe(1);
    expect(printed()).toContain('expired');
  });

  test('exits non-zero when local deadline expires before approval', async () => {
    const client = makeClient({
      start: mock(async () => ({ ...DEFAULT_START, expires_in: 4, interval: 2 })),
      poll: mock(async () => ({ status: 'pending' as const, interval: 2 })),
    });

    let clock = 0;
    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
      }),
    );

    expect(code).toBe(1);
    expect(client.pairing.poll).toHaveBeenCalledTimes(1);
    expect(printed()).toContain('expired');
  });

  test('exits 130 when cancelled via AbortSignal', async () => {
    const controller = new AbortController();
    const client = makeClient({
      poll: mock(async () => ({ status: 'pending' as const, interval: 5 })),
    });

    let clock = 0;
    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        signal: controller.signal,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
          controller.abort();
        },
      }),
    );

    expect(code).toBe(130);
    expect(client.pairing.poll).not.toHaveBeenCalled();
  });

  test('A4: passes cancellation signal to start and exits 130 when Ctrl+C aborts during start', async () => {
    const controller = new AbortController();
    let capturedStartSignal: AbortSignal | undefined;
    const client = makeClient({
      start: mock(async (opts?: { signal?: AbortSignal }) => {
        capturedStartSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
            once: true,
          });
          controller.abort();
        });
      }),
    });

    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        signal: controller.signal,
      }),
    );

    expect(capturedStartSignal).toBeDefined();
    expect(code).toBe(130);
    expect(client.pairing.poll).not.toHaveBeenCalled();
  });

  test('A4: passes a deadline-bounded cancellation signal to poll so slow polls abort at expiry', async () => {
    const controller = new AbortController();
    let capturedPollSignal: AbortSignal | undefined;
    const client = makeClient({
      start: mock(async () => ({ ...DEFAULT_START, expires_in: 1, interval: 1 })),
      poll: mock(async (opts?: { signal?: AbortSignal }) => {
        capturedPollSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          if (!opts?.signal) {
            reject(new Error('missing abort signal on poll'));
            return;
          }
          opts.signal.addEventListener('abort', () => reject(new DOMException('Timed out', 'TimeoutError')), {
            once: true,
          });
        });
      }),
    });

    let clock = 1_000_000;
    const code = await exitCodeOf(() =>
      handlePair(client as never, {
        signal: controller.signal,
        now: () => clock,
        sleep: async () => {
          // Leave 50 ms of remaining deadline for the in-flight poll
          clock += 950;
        },
      }),
    );

    expect(capturedPollSignal).toBeDefined();
    expect(capturedPollSignal?.aborted).toBe(true);
    expect(code).toBe(1);
    expect(printed()).toContain('expired');
  });

  test('A4: SDK pairing.start and pairing.poll forward AbortSignal to cancel in-flight HTTP requests', async () => {
    const server = Bun.serve({
      port: 0,
      async fetch() {
        // Stall longer than the abort delay so the AbortSignal must cancel the request.
        await Bun.sleep(5000);
        return Response.json({ data: DEFAULT_START });
      },
    });

    try {
      const sdkClient = createOmniClient({ baseUrl: server.url.origin, apiKey: 'test-key' });

      const startController = new AbortController();
      setTimeout(() => startController.abort(), 25);
      await expect(sdkClient.pairing.start({ signal: startController.signal })).rejects.toThrow();

      const pollController = new AbortController();
      setTimeout(() => pollController.abort(), 25);
      await expect(sdkClient.pairing.poll({ signal: pollController.signal })).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });
});

describe('omni pair status', () => {
  test('displays unpaired status', async () => {
    const client = makeClient();
    await handlePairStatus(client as never);
    expect(client.pairing.status).toHaveBeenCalledTimes(1);
    const out = printed();
    expect(out).toContain('unpaired');
  });

  test('displays paired status with account name and timestamps', async () => {
    const client = makeClient({
      status: mock(async () => ({
        status: 'paired' as const,
        issuerUrl: 'https://id.example.com/api/auth',
        clientId: 'omni-device',
        resource: 'https://models.example.com',
        accountName: 'Install Owner',
        grantId: 'grant-001',
        pairedAt: '2026-12-10T00:00:00.000Z',
        lastRefreshAt: '2026-12-10T00:10:00.000Z',
        accessTokenExpiresAt: '2026-12-10T00:15:00.000Z',
        pending: null,
      })),
    });

    await handlePairStatus(client as never);
    const out = printed();
    expect(out).toContain('paired');
    expect(out).toContain('Install Owner');
    expect(out).toContain('https://id.example.com/api/auth');
    expect(out).toContain('2026-12-10T00:00:00.000Z');
  });

  test('displays pending status with code and verification link', async () => {
    const client = makeClient({
      status: mock(async () => ({
        status: 'pending' as const,
        issuerUrl: 'https://id.example.com/api/auth',
        clientId: 'omni-device',
        resource: 'https://models.example.com',
        accountName: null,
        grantId: null,
        pairedAt: null,
        lastRefreshAt: null,
        accessTokenExpiresAt: null,
        pending: {
          userCode: 'WXYZ-1234',
          verificationUri: 'https://id.example.com/device',
          verificationUriComplete: 'https://id.example.com/device?user_code=WXYZ-1234',
          expiresAt: '2026-12-10T01:00:00.000Z',
          interval: 5,
        },
      })),
    });

    await handlePairStatus(client as never);
    const out = printed();
    expect(out).toContain('pending');
    expect(out).toContain('WXYZ-1234');
    expect(out).toContain('https://id.example.com/device?user_code=WXYZ-1234');
  });
});

describe('omni pair unpair', () => {
  test('unpairs and reports remote revocation when revoked=true', async () => {
    const client = makeClient({
      unpair: mock(async () => ({ unpaired: true, revoked: true })),
    });

    await handlePairUnpair(client as never);
    expect(client.pairing.unpair).toHaveBeenCalledTimes(1);
    const out = printed();
    expect(out).toContain('revoked');
  });

  test('unpairs locally even when revoked=false', async () => {
    const client = makeClient({
      unpair: mock(async () => ({ unpaired: true, revoked: false })),
    });

    await handlePairUnpair(client as never);
    expect(client.pairing.unpair).toHaveBeenCalledTimes(1);
    const out = printed();
    expect(out).toContain('unpaired');
  });
});
