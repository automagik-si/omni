/**
 * The postgres driver Bun resolves carries patches/postgres@3.4.9.patch.
 *
 * The patch keeps a transaction whose connection closed from crashing the process
 * (driver-closed-connection-postgres.test.ts proves the behavior against a real
 * server). This offline check fails when a driver bump or an install that skipped
 * patchedDependencies leaves the unpatched code in place.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const root = join(import.meta.dir, '..', '..', '..');
const patched: Record<string, string> = JSON.parse(
  readFileSync(join(root, 'package.json'), 'utf-8'),
).patchedDependencies;

describe('postgres driver patch', () => {
  test('the resolved driver version is the one the patch is for', () => {
    const entry = Bun.resolveSync('postgres', import.meta.dir);
    const pkg = JSON.parse(readFileSync(join(dirname(entry), '..', 'package.json'), 'utf-8'));
    expect(Object.keys(patched)).toContain(`postgres@${pkg.version}`);
  });

  test('the resolved driver rejects queries on a closed socket and after a transaction lost its connection', () => {
    const entry = Bun.resolveSync('postgres', import.meta.dir);
    const connection = readFileSync(join(dirname(entry), 'connection.js'), 'utf-8');
    expect(connection).toContain(
      "if (!socket) {\n      queryError(q, Errors.connection('CONNECTION_CLOSED', options))\n      return true\n    }",
    );
    const index = readFileSync(entry, 'utf-8');
    expect(index).toContain('connection.onclose = e => reject(lost = e)');
    expect(index).toContain('if (lost)\n          return q.reject(lost)');
  });
});
