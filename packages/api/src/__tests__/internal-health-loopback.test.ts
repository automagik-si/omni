/**
 * Regression test for `omni-F9`: GET /api/v2/_internal/health must enforce
 * actual socket peer loopback IP and reject forwarded headers or Host spoofing.
 */

import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { healthRoutes } from '../routes/health';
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
