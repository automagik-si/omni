/**
 * Install pairing commands (RFC-0008, issue #1916 part B).
 *
 *   omni pair           — start RFC 8628 device-code pairing, show code + link, poll until approved
 *   omni pair status    — show current install pairing state (unpaired, pending, paired)
 *   omni pair unpair    — clear local pairing state and revoke best-effort at the authorization server
 *
 * Follows the device-flow structure of `device-login.ts` (abortable polling,
 * SIGINT cancellation, terminal control stripping, injectable sleep/clock/signal)
 * and calls the Omni v2 SDK client (`client.pairing.*`). No token or device code
 * ever crosses the API or is printed here.
 */

import type {
  OmniClient,
  PairingPollResponse,
  PairingStartResponse,
  PairingStatus,
  PairingUnpairResponse,
} from '@omni/sdk';
import { Command } from 'commander';
import { getClient } from '../client.js';
import * as output from '../output.js';
import { stripTerminalControls } from '../utils/terminal.js';

/** RFC 8628 section 3.5: each slow_down adds 5 seconds to the polling interval. */
const SLOW_DOWN_STEP_S = 5;
/** Never wait longer than fifteen minutes for a server-supplied device code expiry. */
const MAX_PAIRING_TTL_S = 15 * 60;
/** Upper bound for the initial POST /pairing/start request (covers discovery + start). */
const START_REQUEST_TIMEOUT_MS = 30_000;

function createDeadlineSignal(
  remainingMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let didTimeout = false;
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
  } else if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(
    () => {
      didTimeout = true;
      controller.abort(new DOMException('Pairing deadline exceeded', 'TimeoutError'));
    },
    Math.max(1, Math.ceil(remainingMs)),
  );
  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export type PairingClient = Pick<OmniClient, 'pairing'>;

export interface PairRunOptions {
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export type PairFlowOutcome =
  | {
      status: 'paired';
      accountName: string | null;
      grantId: string | null;
      pairedAt: string | null;
    }
  | { status: 'denied' }
  | { status: 'expired' }
  | { status: 'unpaired' }
  | { status: 'cancelled' };

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

function errorMessage(err: unknown): string {
  return stripTerminalControls(err instanceof Error ? err.message : String(err));
}

function promptLines(started: PairingStartResponse): string[] {
  const expiresInS = Math.min(Math.max(1, started.expires_in), MAX_PAIRING_TTL_S);
  const minutes = Math.max(1, Math.round(expiresInS / 60));
  const userCode = stripTerminalControls(started.user_code);
  const link = stripTerminalControls(started.verification_uri_complete ?? started.verification_uri);
  const lines = [`To pair this install, approve code ${userCode} within ${minutes} min:`, `  open ${link}`];
  if (started.verification_uri_complete && started.verification_uri_complete !== started.verification_uri) {
    lines.push(`  or visit ${stripTerminalControls(started.verification_uri)} and enter ${userCode}`);
  }
  lines.push('Waiting for approval (Ctrl+C to cancel)...');
  return lines;
}

type PollStep = { done: false; intervalS: number; nextSleepMs: number } | { done: true; outcome: PairFlowOutcome };

function classifyPollReply(poll: PairingPollResponse, intervalS: number): PollStep {
  switch (poll.status) {
    case 'pending': {
      const nextIntervalS = Math.max(1, poll.interval ?? intervalS);
      const nextSleepMs =
        poll.retryAfterMs !== undefined && poll.retryAfterMs > 0 ? poll.retryAfterMs : nextIntervalS * 1000;
      return { done: false, intervalS: nextIntervalS, nextSleepMs };
    }
    case 'slow_down': {
      const nextIntervalS = Math.max(1, poll.interval ?? intervalS + SLOW_DOWN_STEP_S);
      return { done: false, intervalS: nextIntervalS, nextSleepMs: nextIntervalS * 1000 };
    }
    case 'paired':
      return {
        done: true,
        outcome: {
          status: 'paired',
          accountName: poll.accountName ? stripTerminalControls(poll.accountName) : null,
          grantId: poll.grantId ? stripTerminalControls(poll.grantId) : null,
          pairedAt: poll.pairedAt ? stripTerminalControls(poll.pairedAt) : null,
        },
      };
    case 'denied':
      return { done: true, outcome: { status: 'denied' } };
    case 'expired':
      return { done: true, outcome: { status: 'expired' } };
    case 'unpaired':
      return { done: true, outcome: { status: 'unpaired' } };
  }
}

async function pollOnceBeforeDeadline(
  client: PairingClient,
  remainingMs: number,
  parentSignal?: AbortSignal,
): Promise<{ ok: true; reply: PairingPollResponse; timedOut: boolean } | { ok: false; outcome: PairFlowOutcome }> {
  const pollDeadline = createDeadlineSignal(remainingMs, parentSignal);
  try {
    const reply = await client.pairing.poll({ signal: pollDeadline.signal });
    if (parentSignal?.aborted) return { ok: false, outcome: { status: 'cancelled' } };
    return { ok: true, reply, timedOut: pollDeadline.timedOut() };
  } catch (err) {
    if (parentSignal?.aborted) return { ok: false, outcome: { status: 'cancelled' } };
    if (pollDeadline.timedOut()) return { ok: false, outcome: { status: 'expired' } };
    throw err;
  } finally {
    pollDeadline.cleanup();
  }
}

async function pollUntilTerminal(
  client: PairingClient,
  started: PairingStartResponse,
  options: PairRunOptions,
): Promise<PairFlowOutcome> {
  const sleep = options.sleep ?? abortableSleep;
  const now = options.now ?? Date.now;
  const ttlS = Math.min(Math.max(1, started.expires_in), MAX_PAIRING_TTL_S);
  const deadline = now() + ttlS * 1000;
  let intervalS = Math.max(1, started.interval);
  let nextSleepMs = intervalS * 1000;

  for (;;) {
    if (options.signal?.aborted) return { status: 'cancelled' };
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return { status: 'expired' };

    await sleep(Math.min(nextSleepMs, remainingMs), options.signal);
    if (options.signal?.aborted) return { status: 'cancelled' };
    const pollRemainingMs = deadline - now();
    if (pollRemainingMs <= 0) return { status: 'expired' };

    const pollAttempt = await pollOnceBeforeDeadline(client, pollRemainingMs, options.signal);
    if (!pollAttempt.ok) return pollAttempt.outcome;

    const step = classifyPollReply(pollAttempt.reply, intervalS);
    if (step.done) return step.outcome;
    if (pollAttempt.timedOut || now() >= deadline) return { status: 'expired' };
    intervalS = step.intervalS;
    nextSleepMs = step.nextSleepMs;
  }
}

async function handlePair(
  client: PairingClient,
  options: PairRunOptions = {},
): Promise<Extract<PairFlowOutcome, { status: 'paired' }>> {
  if (options.signal?.aborted) {
    return output.error('Install pairing cancelled.', undefined, 130);
  }

  let started: PairingStartResponse;
  const startDeadline = createDeadlineSignal(START_REQUEST_TIMEOUT_MS, options.signal);
  try {
    started = await client.pairing.start({ signal: startDeadline.signal });
  } catch (err) {
    if (options.signal?.aborted) {
      return output.error('Install pairing cancelled.', undefined, 130);
    }
    return output.error(`Failed to start install pairing: ${errorMessage(err)}`, undefined, 1);
  } finally {
    startDeadline.cleanup();
  }
  if (options.signal?.aborted) {
    return output.error('Install pairing cancelled.', undefined, 130);
  }

  for (const line of promptLines(started)) {
    output.info(line);
  }

  let outcome: PairFlowOutcome;
  try {
    outcome = await pollUntilTerminal(client, started, options);
  } catch (err) {
    if (options.signal?.aborted) {
      return output.error('Install pairing cancelled.', undefined, 130);
    }
    return output.error(`Install pairing failed while polling: ${errorMessage(err)}`, undefined, 1);
  }

  switch (outcome.status) {
    case 'paired': {
      const label = outcome.accountName ? `Install paired as ${outcome.accountName}.` : 'Install paired.';
      output.success(label, outcome);
      return outcome;
    }
    case 'denied':
      return output.error('Install pairing was denied.', undefined, 1);
    case 'expired':
      return output.error('The pairing code expired before it was approved.', undefined, 1);
    case 'unpaired':
      return output.error('Install pairing was cancelled or cleared on the server.', undefined, 1);
    case 'cancelled':
      return output.error('Install pairing cancelled.', undefined, 130);
  }
}

async function handlePairWithInterrupt(client: PairingClient): Promise<void> {
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.on('SIGINT', onInterrupt);
  try {
    await handlePair(client, { signal: controller.signal });
  } finally {
    process.off('SIGINT', onInterrupt);
  }
}

function printOptionalFields(entries: ReadonlyArray<readonly [string, string | null | undefined]>): void {
  for (const [key, value] of entries) {
    if (value) output.keyValue(key, stripTerminalControls(value));
  }
}

function printHumanStatus(status: PairingStatus): void {
  output.keyValue('status', status.status);
  if (status.status === 'paired') {
    printOptionalFields([
      ['account', status.accountName],
      ['issuer', status.issuerUrl],
      ['resource', status.resource],
      ['grantId', status.grantId],
      ['pairedAt', status.pairedAt],
      ['lastRefreshAt', status.lastRefreshAt],
      ['accessTokenExpiresAt', status.accessTokenExpiresAt],
    ]);
    return;
  }
  if (status.status === 'pending') {
    printOptionalFields([
      ['issuer', status.issuerUrl],
      ['resource', status.resource],
      ['userCode', status.pending?.userCode],
      [
        'verificationUrl',
        status.pending ? (status.pending.verificationUriComplete ?? status.pending.verificationUri) : null,
      ],
      ['expiresAt', status.pending?.expiresAt],
    ]);
    return;
  }
  output.info('This install is not paired. Run: omni pair');
}

async function handlePairStatus(client: PairingClient): Promise<PairingStatus> {
  let status: PairingStatus;
  try {
    status = await client.pairing.status();
  } catch (err) {
    return output.error(`Failed to read install pairing status: ${errorMessage(err)}`, undefined, 1);
  }

  if (output.getCurrentFormat() === 'json') {
    output.data(status);
    return status;
  }

  printHumanStatus(status);
  return status;
}

async function handlePairUnpair(client: PairingClient): Promise<PairingUnpairResponse> {
  let result: PairingUnpairResponse;
  try {
    result = await client.pairing.unpair();
  } catch (err) {
    output.error(`Failed to unpair install: ${errorMessage(err)}`, undefined, 1);
  }

  if (output.getCurrentFormat() === 'json') {
    output.data(result);
    return result;
  }

  if (result.revoked) {
    output.success('Install unpaired and authorization revoked.');
  } else {
    output.success('Install unpaired locally (remote revocation skipped or unavailable).');
  }

  return result;
}

export function createPairCommand(): Command {
  const pair = new Command('pair')
    .description('Pair this Omni install with an OAuth authorization server for model access')
    .action(async () => {
      await handlePairWithInterrupt(getClient());
    });

  pair
    .command('status')
    .description('Show install pairing status')
    .action(async () => {
      await handlePairStatus(getClient());
    });

  pair
    .command('unpair')
    .description('Clear local install pairing and revoke the authorization')
    .action(async () => {
      await handlePairUnpair(getClient());
    });

  return pair;
}

export const __testables = {
  handlePair,
  handlePairStatus,
  handlePairUnpair,
  promptLines,
  SLOW_DOWN_STEP_S,
  MAX_PAIRING_TTL_S,
};
