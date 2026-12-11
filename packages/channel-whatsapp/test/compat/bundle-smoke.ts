// Built and executed without loading the API entry point or starting services.
import assert from 'node:assert/strict';
import { Curve, initAuthCreds, proto } from 'baileys';
const key = Curve.generateKeyPair();
assert.equal(key.private.length, 32);
assert.equal(initAuthCreds().signedPreKey.keyPair.public.length, 32);
assert.equal(proto.HistorySync.decode(proto.HistorySync.encode({ syncType: 0 }).finish()).syncType, 0);
process.stdout.write('PASS bundled Baileys and installed WASM\n');
