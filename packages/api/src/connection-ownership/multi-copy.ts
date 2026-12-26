/**
 * OMNI_MULTI_COPY tells this process that others share its database. Every copy must have the same value.
 *
 * One owner per connection is needed for that, not enough for it. While OPEN_ISSUES has entries, "true"
 * stops the start, so that nobody turns several copies on without having read them; "experimental" goes
 * on and repeats them in the log at every start. Remove an entry when it is fixed. With the last one,
 * let "true" through.
 */
export const OPEN_ISSUES: readonly string[] = [
  'A request that reaches a copy without the connection fails with 503 CONNECTION_NOT_OWNED and has to be retried; it is not passed on to the copy that has it.',
  'Agent replies: each copy collects messages and keeps the order of a chat in its own memory, so a chat can be answered twice or out of order, and a reply prepared on a copy without the connection is not sent.',
  'Messages of one chat can be stored out of order.',
  'Every copy sends the replies that Genie agents publish over NATS, and every copy replays unanswered messages at start.',
  'A follow-up can be sent twice.',
  'Automations and agent provider settings changed on one copy stay old on the others until they restart.',
  'Webhook channels keep their settings in memory: a copy that has not loaded an instance can accept a webhook and lose the message.',
  'Pairing, WhatsApp sign-in, OAuth connections, webchat streams and voice calls work only on the copy where they started or that holds the connection.',
  'Media must be stored remotely (OMNI_MEDIA_MODE=remote) or on a disk all copies share.',
];

const list = () => OPEN_ISSUES.map((issue) => `\n  - ${issue}`).join('');

/** Reads the setting; throws, with the reason, on a value Omni must not start with. */
export function readMultiCopy(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env.OMNI_MULTI_COPY ?? '').trim().toLowerCase();
  if (value === '' || value === 'false') return false;
  if (value === 'experimental') return true;
  if (value === 'true') {
    throw new Error(
      `OMNI_MULTI_COPY=true: several copies of Omni on one database are not safe yet.${list()}\nRun one copy, or set OMNI_MULTI_COPY=experimental on every copy to go on with these problems.`,
    );
  }
  // Guessing here would mean two processes disagreeing on who may take a connection.
  throw new Error('OMNI_MULTI_COPY must be "false" or "experimental"');
}

export const multiCopyWarning = () =>
  `OMNI_MULTI_COPY=experimental: several copies of Omni on one database are not safe yet.${list()}`;
