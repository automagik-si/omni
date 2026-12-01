/**
 * Regression test for `omni-F9`: GET /api/v2/_internal/health must enforce
 * actual socket peer loopback IP and reject forwarded headers or Host spoofing.
 */

import { describe, expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { Hono } from 'hono';
import { ipToBytes, isLoopbackAddress } from '../lib/loopback-address';
import { healthRoutes } from '../routes/health';
import { openApiSpec } from '../routes/openapi';
import type { AppVariables } from '../types';

function createInternalHealthApp() {
  const app = new Hono<{ Variables: AppVariables }>();
  app.route('/api/v2', healthRoutes);
  return app;
}

describe('GET /api/v2/_internal/health loopback guard (omni-F9)', () => {
  test('rejects with 403 when socket peer is absent even with no X-Forwarded-For and Host: localhost', async () => {
    const app = createInternalHealthApp();
    const res = await app.request('/api/v2/_internal/health', {
      headers: { host: 'localhost' },
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN');
  });

  test('rejects with 403 when Host is evil.example.com and no X-Forwarded-For', async () => {
    const app = createInternalHealthApp();
    const res = await app.request('/api/v2/_internal/health', {
      headers: { host: 'evil.example.com' },
    });
    expect(res.status).toBe(403);
  });

  test('rejects with 403 when remote socket peer spoofs Host: localhost', async () => {
    const app = createInternalHealthApp();
    const res = await app.request(
      '/api/v2/_internal/health',
      { headers: { host: 'localhost.attacker.com' } },
      { remoteAddr: '203.0.113.10' },
    );
    expect(res.status).toBe(403);
  });

  test('rejects with 403 when loopback socket peer carries forwarding headers (reverse-proxied remote traffic)', async () => {
    const app = createInternalHealthApp();
    const forwardingHeaders: Record<string, string>[] = [
      { 'x-forwarded-for': '203.0.113.10' },
      { 'x-forwarded-for': '' },
      { 'x-real-ip': '203.0.113.10' },
      { 'x-real-ip': '' },
      { forwarded: 'for=203.0.113.10' },
      { forwarded: '' },
    ];
    for (const header of forwardingHeaders) {
      const res = await app.request('/api/v2/_internal/health', { headers: header }, { remoteAddr: '127.0.0.1' });
      expect(res.status).toBe(403);
    }
  });

  test('allows real loopback socket peers (127.0.0.1, ::1, ::ffff:127.0.0.1 via requestIP) without forwarding headers', async () => {
    const app = createInternalHealthApp();

    const r1 = await app.request(
      '/api/v2/_internal/health',
      { headers: { host: 'evil.example.com' } },
      { remoteAddr: '127.0.0.1' },
    );
    expect(r1.status).toBe(200);
    const b1 = (await r1.json()) as { status: string; pid: number };
    expect(b1.status).toBe('healthy');
    expect(b1.pid).toBe(process.pid);

    const r2 = await app.request('/api/v2/_internal/health', {}, { remoteAddr: '::1' });
    expect(r2.status).toBe(200);

    const r3 = await app.request(
      '/api/v2/_internal/health',
      {},
      { requestIP: () => ({ address: '::ffff:127.0.0.1' }) },
    );
    expect(r3.status).toBe(200);
  });
});

/** Every textual form of the three contract ranges that a socket peer can take. */
const LOOPBACK_FORMS = [
  // 127.0.0.0/8
  '127.0.0.1',
  '127.0.0.0',
  '127.1.2.3',
  '127.255.255.255',
  // ::1
  '::1',
  '0:0:0:0:0:0:0:1',
  '0000:0000:0000:0000:0000:0000:0000:0001',
  '::0:1',
  '0::1',
  // ::ffff:127.0.0.0/104 — dotted tail
  '::ffff:127.0.0.1',
  '::FFFF:127.0.0.1',
  '::ffff:127.255.255.255',
  '0:0:0:0:0:ffff:127.0.0.1',
  '0000:0000:0000:0000:0000:ffff:127.10.20.30',
  // ::ffff:127.0.0.0/104 — hexadecimal tail
  '::ffff:7f00:1',
  '::ffff:7f00:0001',
  '::FFFF:7F00:1',
  '::ffff:7f01:203',
  '::ffff:7fff:ffff',
  '::ffff:7f00:0',
  '0:0:0:0:0:ffff:7f00:1',
  '0000:0000:0000:0000:0000:ffff:7f00:0001',
  '0::ffff:7f00:1',
];

const NON_LOOPBACK_FORMS = [
  '128.0.0.1',
  '126.255.255.255',
  '10.0.0.1',
  '0.0.0.0',
  '203.0.113.10',
  '::ffff:128.0.0.1',
  '::ffff:126.255.255.255',
  '::ffff:8000:1',
  '::ffff:7eff:ffff',
  '::ffff:10.0.0.1',
  '::127.0.0.1', // IPv4-compatible (deprecated), not in the contract
  '::7f00:1',
  '::ffff:0:127.0.0.1', // IPv4-translated
  '64:ff9b::127.0.0.1', // NAT64
  '1::ffff:127.0.0.1',
  '::2',
  '::',
  '::0',
  'fe80::1',
  '1::1',
  '::1%lo0',
  'fe80::1%eth0',
  '127.1',
  '0177.0.0.1',
  '127.0.0.01',
  '127.0.0.256',
  '127.0.0.1.5',
  '::ffff:127.0.0.1.5',
  '::ffff:127.1',
  ':::1',
  '::1::',
  '1:2:3:4:5:6:7:8:9',
  '0:0:0:0:0:0:0:0:1',
  '::ffff:7f00:00001',
  '[::1]',
  'localhost',
  '',
];

describe('isLoopbackAddress normalizes the contract ranges (omni-F9 successor)', () => {
  test.each(LOOPBACK_FORMS)('accepts %s', (address) => {
    expect(isLoopbackAddress(address)).toBe(true);
  });

  test.each(NON_LOOPBACK_FORMS)('rejects %p', (address) => {
    expect(isLoopbackAddress(address)).toBe(false);
  });

  test('rejects non-string peers', () => {
    expect(isLoopbackAddress(undefined)).toBe(false);
    expect(isLoopbackAddress(null)).toBe(false);
  });

  test('every spelling of one address parses to the same bytes', () => {
    const forms = [
      '127.0.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '0:0:0:0:0:ffff:7f00:1',
      '0000:0000:0000:0000:0000:FFFF:7F00:0001',
    ];
    const expected = Array.from(ipToBytes('::ffff:127.0.0.1') as Uint8Array);
    for (const form of forms) expect(Array.from(ipToBytes(form) as Uint8Array)).toEqual(expected);
  });
});

describe('GET /api/v2/_internal/health accepts every supported loopback form', () => {
  test.each(LOOPBACK_FORMS)('allows peer %s via remoteAddr and via requestIP', async (address) => {
    const app = createInternalHealthApp();
    const viaRemoteAddr = await app.request('/api/v2/_internal/health', {}, { remoteAddr: address });
    expect(viaRemoteAddr.status).toBe(200);
    const viaRequestIp = await app.request('/api/v2/_internal/health', {}, { requestIP: () => ({ address }) });
    expect(viaRequestIp.status).toBe(200);
  });

  test.each(NON_LOOPBACK_FORMS)('forbids peer %p', async (address) => {
    const app = createInternalHealthApp();
    const res = await app.request('/api/v2/_internal/health', {}, { remoteAddr: address });
    expect(res.status).toBe(403);
  });

  test('a loopback peer in any form is still refused when a forwarding header is present', async () => {
    const app = createInternalHealthApp();
    for (const address of ['::ffff:7f00:1', '0:0:0:0:0:0:0:1', '127.9.9.9']) {
      const res = await app.request(
        '/api/v2/_internal/health',
        { headers: { 'x-forwarded-for': '203.0.113.10' } },
        { remoteAddr: address },
      );
      expect(res.status).toBe(403);
    }
  });
});

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  $ref?: string;
};

/** Minimal validator for the subset the generated spec uses here (object/string, properties, required, $ref). */
function schemaErrors(value: unknown, schema: JsonSchema, path = '$'): string[] {
  if (schema.$ref) {
    const name = schema.$ref.replace('#/components/schemas/', '');
    const target = (openApiSpec as { components?: { schemas?: Record<string, JsonSchema> } }).components?.schemas?.[
      name
    ];
    if (!target) return [`${path}: unresolved ${schema.$ref}`];
    return schemaErrors(value, target, path);
  }
  if (schema.type === 'string') return typeof value === 'string' ? [] : [`${path}: expected string`];
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [`${path}: expected object`];
    const record = value as Record<string, unknown>;
    const errors = (schema.required ?? []).filter((key) => !(key in record)).map((key) => `${path}.${key}: required`);
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (key in record) errors.push(...schemaErrors(record[key], child, `${path}.${key}`));
    }
    return errors;
  }
  return [];
}

describe('GET /_internal/health 403 matches its OpenAPI contract', () => {
  test('the real 403 body validates against the documented 403 schema (error envelope, not a string)', async () => {
    const app = createInternalHealthApp();
    const res = await app.request('/api/v2/_internal/health', {}, { remoteAddr: '203.0.113.10' });
    expect(res.status).toBe(403);
    const body = await res.json();

    const operation = (
      openApiSpec as {
        paths: Record<
          string,
          { get?: { responses?: Record<string, { content?: Record<string, { schema: JsonSchema }> }> } }
        >;
      }
    ).paths['/_internal/health']?.get;
    const schema = operation?.responses?.['403']?.content?.['application/json']?.schema;
    expect(schema).toBeDefined();

    expect(schemaErrors(body, schema as JsonSchema)).toEqual([]);
    expect(body).toEqual({ error: { code: 'FORBIDDEN', message: 'Internal endpoint' } });
    // The schema #1842 shipped (`error: string`) rejects this very body.
    expect(
      schemaErrors(body, { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] }),
    ).toEqual(['$.error: expected string']);
  });
});

describe('GET /_internal/health over a real socket (Bun requestIP)', () => {
  function serve(hostname: string) {
    const app = createInternalHealthApp();
    return Bun.serve({ hostname, port: 0, fetch: (req, server) => app.fetch(req, server) });
  }

  function dualStack() {
    try {
      return serve('::');
    } catch {
      return null; // host without IPv6: the IPv4-only listener below still runs
    }
  }

  test('a loopback client gets 200 on an IPv4 listener', async () => {
    const server = serve('127.0.0.1');
    try {
      const res = await fetch(`http://127.0.0.1:${server.port}/api/v2/_internal/health`);
      expect(res.status).toBe(200);
    } finally {
      server.stop(true);
    }
  });

  test('on a dual-stack listener, IPv4 loopback (seen as ::ffff:127.0.0.1) and ::1 both get 200', async () => {
    const server = dualStack();
    if (!server) return;
    try {
      const v4 = await fetch(`http://127.0.0.1:${server.port}/api/v2/_internal/health`);
      expect(v4.status).toBe(200);
      const v6 = await fetch(`http://[::1]:${server.port}/api/v2/_internal/health`);
      expect(v6.status).toBe(200);
    } finally {
      server.stop(true);
    }
  });

  test('a client reaching a non-loopback local address gets 403', async () => {
    const external = Object.values(networkInterfaces())
      .flat()
      .find((info) => info && info.family === 'IPv4' && !info.internal)?.address;
    if (!external) return; // no non-loopback interface on this host
    const server = serve('0.0.0.0');
    try {
      const res = await fetch(`http://${external}:${server.port}/api/v2/_internal/health`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: { code: 'FORBIDDEN', message: 'Internal endpoint' } });
    } finally {
      server.stop(true);
    }
  });
});
