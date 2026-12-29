import { afterAll, beforeAll, expect, it } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import decode from 'audio-decode';
import { getAudioWaveform } from 'baileys/lib/Utils/messages-media.js';

// A stand-in ffmpeg that returns its input file, so the test never depends on
// (or skips without) a real ffmpeg. The synthetic clip is already raw PCM.
const originalPath = process.env.PATH;
let bin = '';

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'omni-fake-ffmpeg-'));
  writeFileSync(join(bin, 'ffmpeg'), '#!/bin/sh\n[ "$1" = "-i" ] && exec cat "$2"\nexit 1\n');
  chmodSync(join(bin, 'ffmpeg'), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
});

afterAll(() => {
  process.env.PATH = originalPath;
  rmSync(bin, { recursive: true, force: true });
});

/** 32 silent blocks, then 32 at half scale: Baileys averages the clip into 64 blocks. */
function clip(): Buffer {
  const pcm = Buffer.alloc(64 * 10 * 2);
  for (let sample = 32 * 10; sample < 64 * 10; sample++) pcm.writeInt16LE(16384, sample * 2);
  return pcm;
}

it('gives a voice note its waveform through the Baileys audio path', async () => {
  const waveform = await getAudioWaveform(clip());
  expect(Array.from(waveform ?? [])).toEqual([...Array(32).fill(0), ...Array(32).fill(100)]);
});

it('decodes only the bytes a Uint8Array view covers', async () => {
  const pcm = clip();
  const surrounded = new Uint8Array(pcm.length + 20).fill(0x7f);
  surrounded.set(pcm, 10);
  const audio = await decode(surrounded.subarray(10, 10 + pcm.length));
  expect(audio.length).toBe(640);
  expect(audio.getChannelData(0)[0]).toBe(0);
  expect(audio.getChannelData(0)[639]).toBe(0.5);
});
