// Run in a separate Bun process: other channel suites mock the entire baileys module.
import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { readFile, unlink } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import type { PluginStorage } from '@omni/channel-sdk';
import makeWASocket, {
  Browsers,
  type ConnectionState,
  Curve,
  DEFAULT_CONNECTION_CONFIG,
  DisconnectReason,
  addTransactionCapability,
  buildEncryptedPasskeyPairingRequest,
  buildPasskeyPrologue,
  continuePasskeyPairing,
  decryptMessageNode,
  defaultReconnectPolicy,
  derivePasskeyHandoffKey,
  downloadAndProcessHistorySyncNotification,
  downloadContentFromMessage,
  encryptedStream,
  generateLoginNode,
  generateRegistrationNode,
  initAuthCreds,
  parsePasskeyCredentialResponse,
  parsePasskeyRequestOptions,
  proto,
  toBuffer,
} from 'baileys';
import { makeLibSignalRepository } from 'baileys/lib/Signal/libsignal.js';
import { WebSocketClient } from 'baileys/lib/Socket/Client/websocket.js';
import { storeAppStateSyncKey } from 'baileys/lib/Utils/app-state.js';
import pino from 'pino';
import { createStorageAuthState } from '../../src/auth';
import fixture from './rc14-session.json';

const logger = pino({ level: 'silent' });
// No network is permitted, including accidental automatic connections.
const deniedFetch = Object.assign(
  async (): Promise<Response> => {
    throw new Error('offline smoke attempted network access');
  },
  {
    preconnect: () => {
      throw new Error('offline smoke attempted connection prewarm');
    },
  },
);
globalThis.fetch = deniedFetch;

function storage(): PluginStorage {
  const rows = new Map<string, unknown>();
  return {
    async get<T>(key: string) {
      return (rows.get(key) ?? null) as T | null;
    },
    async set(key: string, value: unknown) {
      rows.set(key, value);
    },
    async delete(key: string) {
      return rows.delete(key);
    },
    async has(key: string) {
      return rows.has(key);
    },
    async keys() {
      return [...rows.keys()];
    },
  };
}

// An open repository keeps the process alive, so a failed assertion would only show up as a timeout.
const repos: ReturnType<typeof makeLibSignalRepository>[] = [];

async function legacyPeer(name: 'alice' | 'bob') {
  const store = storage();
  const legacy = fixture[name];
  await store.set(`auth:${name}:creds`, JSON.stringify(legacy.creds));
  for (const [type, rows] of Object.entries(legacy.keys)) {
    for (const [id, value] of Object.entries(rows)) {
      await store.set(`auth:${name}:keys:${type}:${id}`, JSON.stringify(value));
    }
  }
  const restore = async () => {
    const auth = await createStorageAuthState(store, name);
    const keys = addTransactionCapability(auth.state.keys, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });
    const repo = makeLibSignalRepository({ creds: auth.state.creds, keys }, logger);
    repos.push(repo);
    return { auth, repo };
  };
  return { store, restore, ...(await restore()) };
}

try {
  const alice = await legacyPeer('alice');
  const bob = await legacyPeer('bob');
  const aliceJid = alice.auth.state.creds.me?.id;
  const bobJid = bob.auth.state.creds.me?.id;
  assert(aliceJid && bobJid);
  assert(Buffer.isBuffer(alice.auth.state.creds.noiseKey.private));
  const plaintext = Buffer.from('offline session survives rc14 upgrade');
  const encrypted = await alice.repo.encryptMessage({ jid: bobJid, data: plaintext });
  assert.deepEqual(Buffer.from(await bob.repo.decryptMessage({ jid: aliceJid, ...encrypted })), plaintext);
  await alice.auth.state.keys.set({ 'identity-key': { 'offline-byte-roundtrip': new Uint8Array([5, 1, 2, 255]) } });
  await alice.auth.saveCreds();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const persistedBytes = await alice.store.get<string>('auth:alice:keys:identity-key:offline-byte-roundtrip');
  assert(persistedBytes);
  assert.equal(JSON.parse(persistedBytes).type, 'Buffer', 'typed bytes must persist in the canonical Buffer wrapper');
  const restored = await alice.restore();
  assert.deepEqual(
    Buffer.from(
      (await restored.auth.state.keys.get('identity-key', ['offline-byte-roundtrip']))['offline-byte-roundtrip'] ?? [],
    ),
    Buffer.from([5, 1, 2, 255]),
  );
  assert.deepEqual(restored.auth.state.creds.noiseKey, alice.auth.state.creds.noiseKey);
  // Protobuf JSON stores the app-state key as base64 text; Baileys needs the bytes back after a restart.
  const appStateKey = (byte: number) =>
    proto.Message.AppStateSyncKeyData.fromObject({ keyData: Buffer.alloc(32, byte), timestamp: byte });
  await alice.auth.state.keys.set({ 'app-state-sync-key': { AAAA: appStateKey(1) } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const restartedKeys = (await alice.restore()).auth.state.keys;
  const restoredKey = (await restartedKeys.get('app-state-sync-key', ['AAAA'])).AAAA?.keyData;
  assert(restoredKey instanceof Uint8Array, 'app-state key must be bytes after a restart');
  assert.deepEqual(Buffer.from(restoredKey), Buffer.alloc(32, 1));
  assert.equal(
    await storeAppStateSyncKey(restartedKeys, 'AAAA', appStateKey(1)),
    false,
    'same key is not a new version',
  );
  assert.equal(await storeAppStateSyncKey(restartedKeys, 'AAAA', appStateKey(2)), true, 'the replaced key is kept');
  const reply = await bob.repo.encryptMessage({ jid: aliceJid, data: Buffer.from('reply after restart') });
  assert.equal(
    Buffer.from(await restored.repo.decryptMessage({ jid: bobJid, ...reply })).toString(),
    'reply after restart',
  );
  const group = '120363000000001@g.us';
  const groupAuthor = alice.auth.state.creds.me?.lid;
  assert(groupAuthor);
  const grouped = await restored.repo.encryptGroupMessage({ group, meId: groupAuthor, data: plaintext });
  assert.deepEqual(
    Buffer.from(await bob.repo.decryptGroupMessage({ group, authorJid: groupAuthor, msg: grouped.ciphertext })),
    plaintext,
  );
  for (const groupId of ['../../outside', '..\\outside', '123@g.us/../outside', 'invalid@g.us']) {
    await assert.rejects(
      async () =>
        bob.repo.processSenderKeyDistributionMessage({
          item: { groupId, axolotlSenderKeyDistributionMessage: grouped.senderKeyDistributionMessage },
          authorJid: aliceJid,
        }),
      /Invalid group ID/,
    );
  }
  // The vendored log patch: a session the retry path recovers is not an error, a corrupt message still is.
  const decryptLog: string[] = [];
  const recordingLogger = pino(
    { level: 'debug' },
    {
      write(line: string) {
        const entry = JSON.parse(line) as { level: number; msg: string };
        decryptLog.push(`${pino.levels.labels[entry.level]}: ${entry.msg}`);
      },
    },
  );
  const valid = await restored.repo.encryptMessage({ jid: bobJid, data: plaintext });
  for (const [from, content] of [
    ['15550000099:1@s.whatsapp.net', valid.ciphertext],
    [aliceJid, Buffer.alloc(64, 0x33)],
  ] as const) {
    const failed = decryptMessageNode(
      {
        tag: 'message',
        attrs: { id: 'offline-miss', from, type: 'text', t: '1' },
        content: [{ tag: 'enc', attrs: { type: valid.type, v: '2' }, content }],
      },
      bobJid,
      '',
      bob.repo,
      recordingLogger,
    );
    await failed.decrypt();
    assert.equal(failed.fullMessage.messageStubType, proto.WebMessageInfo.StubType.CIPHERTEXT);
  }
  assert.deepEqual(
    decryptLog.filter((line) => line.includes('decrypt')),
    ['debug: skipping transient decrypt miss; retry path will handle it', 'error: failed to decrypt message'],
  );
  process.stdout.write('PASS legacy credentials, DM sessions, sender keys, restart and unsafe group IDs\n');

  const creds = initAuthCreds();
  for (const syncFullHistory of [true, false]) {
    const config = { ...DEFAULT_CONNECTION_CONFIG, browser: Browsers.macOS('Desktop'), syncFullHistory };
    const login = generateLoginNode(aliceJid, config);
    assert.equal(login.userAgent?.platform, proto.ClientPayload.UserAgent.Platform.MACOS);
    assert.equal(login.webInfo?.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.DARWIN);
    for (const supportGroupHistory of [true, false]) {
      const registration = generateRegistrationNode(creds, { ...config, supportGroupHistory });
      assert.equal(
        proto.DeviceProps.decode(registration.devicePairingData?.deviceProps ?? new Uint8Array()).historySyncConfig
          ?.supportGroupHistory,
        supportGroupHistory,
      );
    }
  }
  assert.equal(
    generateLoginNode(aliceJid, {
      ...DEFAULT_CONNECTION_CONFIG,
      browser: Browsers.windows('Desktop'),
      syncFullHistory: true,
    }).webInfo?.webSubPlatform,
    proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID,
  );
  const sock = makeWASocket({ auth: alice.auth.state, logger, autoConnect: false });
  assert.equal(sock.status, 'idle');
  assert.equal(typeof sock.sendPasskeyResponse, 'function');
  assert.equal(typeof sock.sendPasskeyConfirmation, 'function');
  await sock.disconnect();
  assert.equal(sock.status, 'idle');
  await sock.destroy();
  assert.equal(sock.status, 'destroyed');
  // The unpatched socket client opens and closes on this Bun release (loopback only).
  const loopback = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response(null, { status: 400 })),
    websocket: { message() {} },
  });
  const client = new WebSocketClient(new URL(`ws://127.0.0.1:${loopback.port}`), DEFAULT_CONNECTION_CONFIG as never);
  const opened = new Promise<void>((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  client.connect();
  await opened;
  assert.equal(client.isOpen, true);
  await client.close();
  assert.equal(client.isClosed, true);
  await loopback.stop(true);
  const reconnect = {
    initiatedBy: 'transport' as const,
    attempt: 1,
    isLoggedIn: true,
    statusCode: undefined,
    error: undefined,
  };
  assert.equal(defaultReconnectPolicy({ ...reconnect, statusCode: DisconnectReason.restartRequired }), 0);
  assert.equal(defaultReconnectPolicy({ ...reconnect, statusCode: DisconnectReason.loggedOut }), false);
  assert.equal(defaultReconnectPolicy({ ...reconnect, initiatedBy: 'local' }), false);
  assert.equal(defaultReconnectPolicy({ ...reconnect, isLoggedIn: false }), false);
  const delay = defaultReconnectPolicy(reconnect);
  assert(typeof delay === 'number' && delay >= 1000 && delay < 1250);
  process.stdout.write(
    'PASS linked-device identities, group history options, idle socket lifecycle, WebSocket client and reconnect policy\n',
  );

  assert.throws(
    () => parsePasskeyRequestOptions(Buffer.from('{"rpId":"example.invalid","challenge":"AA"}')),
    /relying party/,
  );
  assert.equal(parsePasskeyRequestOptions(Buffer.from('{"rpId":"whatsapp.com","challenge":"AA"}')).challenge, 'AA');
  const credential = parsePasskeyCredentialResponse({
    id: 'AA',
    rawId: 'AA',
    type: 'public-key',
    response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA', userHandle: null },
  });
  const handoffKey = derivePasskeyHandoffKey(creds.advSecretKey);
  assert.equal(handoffKey.length, 32);
  const prologue = buildPasskeyPrologue({
    credential,
    pairingRef: 'offline-ref',
    browser: Browsers.macOS('Desktop'),
    handoffKey,
    companionNonce: Buffer.alloc(32, 1),
  });
  const continuation = continuePasskeyPairing({
    cache: prologue.cache,
    primaryIdentity: { publicKey: Curve.generateKeyPair().public, nonce: Buffer.alloc(32, 2) },
  });
  assert.match(continuation.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert(
    proto.EncryptedPairingRequest.decode(
      buildEncryptedPasskeyPairingRequest({
        cache: continuation.cache,
        noisePublicKey: creds.noiseKey.public,
        identityPublicKey: creds.signedIdentityKey.public,
        advSecretKey: creds.advSecretKey,
        iv: Buffer.alloc(12, 3),
      }),
    ).encryptedPayload?.length,
  );
  process.stdout.write(
    'PASS passkey relying party validation, handoff, prologue, continuation and encrypted confirmation\n',
  );

  // companion_reg_refresh rotates advSecretKey. A passkey ceremony is verified against that key, so the
  // vendored patch must ignore the refresh until pair-success, a failed ceremony or the connection close.
  const pairing = makeWASocket({
    auth: (await createStorageAuthState(storage(), 'passkey-refresh')).state,
    logger,
    autoConnect: false,
  });
  const server = '@s.whatsapp.net';
  const transport = pairing.ws as unknown as EventEmitter & {
    socket: unknown;
    connect: () => void;
    close: () => Promise<void>;
  };
  // No network: writes succeed, and every query gets the same reply.
  transport.connect = () => {
    transport.socket = { readyState: 1, send: (_data: unknown, done: () => void) => done() };
  };
  transport.close = async () => {
    transport.socket = null;
  };
  const listen = transport.on.bind(transport);
  transport.on = (event, listener) => {
    listen(event, listener);
    if (String(event).startsWith('TAG:')) {
      const content = [{ tag: 'ref', attrs: {}, content: Buffer.from('offline-ref') }];
      queueMicrotask(() => transport.emit(event, { tag: 'iq', attrs: {}, content }));
    }
    return transport;
  };
  const updates: Partial<ConnectionState>[] = [];
  pairing.ev.on('connection.update', (update) => updates.push(update));
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));
  const receive = async (event: string, attrs: Record<string, string>, tag: string, content: unknown) => {
    updates.length = 0;
    transport.emit(event, { tag: 'notification', attrs, content: [{ tag, attrs: {}, content }] });
    await settle();
  };
  const showQR = async () => {
    pairing.connect().catch(() => undefined);
    await receive('CB:iq,type:set,pair-device', { id: 'offline' }, 'pair-device', [
      { tag: 'ref', attrs: {}, content: Buffer.from('offline-ref') },
    ]);
    assert(updates.some((update) => update.qr));
  };
  const expectRefresh = async (honoured: boolean, when: string) => {
    const before = pairing.authState.creds.advSecretKey;
    await receive('CB:notification,type:companion_reg_refresh', { from: server }, 'companion_reg_refresh', undefined);
    const { advSecretKey } = pairing.authState.creds;
    assert.equal(advSecretKey !== before, honoured, `advSecretKey rotation ${when}`);
    assert.equal(
      updates.some((update) => update.qr?.includes(advSecretKey)),
      honoured,
      `new QR ${when}`,
    );
  };
  const passkeyRequest = (options: string) =>
    receive(
      'CB:notification,type:passkey_prologue_request',
      { from: server },
      'passkey_request_options',
      Buffer.from(options),
    );
  const passkeyContinuation = (identity: Uint8Array) =>
    receive('CB:notification,type:crsc_continuation', { from: server }, 'primary_ephemeral_identity', identity);
  const passkeyState = () => updates.find((update) => update.passkey)?.passkey?.state;
  const validOptions = '{"rpId":"whatsapp.com","challenge":"AA"}';
  const credentialInput = {
    id: 'AA',
    rawId: 'AA',
    type: 'public-key' as const,
    response: { clientDataJSON: 'AA', authenticatorData: 'AA', signature: 'AA', userHandle: null },
  };
  const primaryIdentity = proto.PrimaryEphemeralIdentity.encode({
    publicKey: Curve.generateKeyPair().public,
    nonce: Buffer.alloc(32, 2),
  }).finish();
  try {
    await showQR();
    await expectRefresh(true, 'while only a QR is shown');

    await passkeyRequest('{"rpId":"example.invalid","challenge":"AA"}');
    assert.equal(passkeyState(), 'error');
    await expectRefresh(true, 'after a refused passkey request');

    await passkeyRequest(validOptions);
    assert.equal(passkeyState(), 'request');
    await expectRefresh(false, 'while the passkey is requested');
    await pairing.sendPasskeyResponse(credentialInput);
    await expectRefresh(false, 'after the passkey response');
    await passkeyContinuation(Buffer.from([0xff]));
    assert.equal(passkeyState(), 'error');
    await expectRefresh(true, 'after a failed ceremony');

    await passkeyRequest(validOptions);
    await pairing.sendPasskeyResponse(credentialInput);
    await passkeyContinuation(primaryIdentity);
    assert.equal(passkeyState(), 'confirmation');
    await expectRefresh(false, 'while the confirmation is pending');
    await pairing.sendPasskeyConfirmation();
    await expectRefresh(false, 'between the confirmation and pair-success');
    await passkeyContinuation(primaryIdentity);
    assert.equal(passkeyState(), 'error');
    await expectRefresh(false, 'after a repeated continuation');

    await pairing.disconnect();
    await showQR();
    await expectRefresh(true, 'on the connection after a closed ceremony');
  } finally {
    await pairing.destroy();
  }
  process.stdout.write(
    'PASS passkey ceremony keeps its secret across a QR refresh, and QR refresh recovers after it\n',
  );

  const history = proto.HistorySync.encode({
    syncType: proto.HistorySync.HistorySyncType.RECENT,
    conversations: [
      {
        id: group,
        messages: [
          {
            message: {
              key: { id: 'offline-history', remoteJid: group, fromMe: false },
              message: { conversation: 'history text' },
              messageTimestamp: 1,
            },
          },
        ],
      },
    ],
  }).finish();
  const processed = await downloadAndProcessHistorySyncNotification(
    { initialHistBootstrapInlinePayload: deflateSync(history) },
    {},
    logger,
  );
  assert.equal(processed.chats[0]?.id, group);
  assert.equal(processed.messages[0]?.message?.conversation, 'history text');
  process.stdout.write('PASS compressed protobuf history and group IDs\n');

  const media = await encryptedStream(
    { stream: (await import('node:stream')).Readable.from([plaintext]) },
    'document',
    {
      logger,
    },
  );
  try {
    let bytes = await readFile(media.encFilePath);
    globalThis.fetch = (async (input: string | URL | Request) => {
      assert.equal(String(input), 'https://mmg.whatsapp.net/offline');
      return new Response(bytes);
    }) as typeof fetch;
    const message = { mediaKey: media.mediaKey, url: 'https://mmg.whatsapp.net/offline' };
    assert.deepEqual(await toBuffer(await downloadContentFromMessage(message, 'document')), plaintext);
    bytes = Buffer.from(bytes);
    const lastByte = bytes.at(-1);
    assert(lastByte !== undefined);
    bytes[bytes.length - 1] = lastByte ^ 1;
    await assert.rejects(async () => toBuffer(await downloadContentFromMessage(message, 'document')), /MAC|integrity/i);
    await assert.rejects(
      async () => downloadContentFromMessage({ ...message, url: 'http://127.0.0.1/offline' }, 'document'),
      /media host/i,
    );
  } finally {
    globalThis.fetch = deniedFetch;
    await unlink(media.encFilePath);
  }
  process.stdout.write('PASS real media encryption, download, MAC rejection and untrusted host rejection\n');
} finally {
  for (const repo of repos) repo.close?.();
}
