import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import { type CloudIdentity, createCloudApp } from '../app';

const publicUrl = 'https://cloud.example';
const issuer = 'https://id.example/api/auth';
const resource = `${publicUrl}/mcp`;
const protectedPath = '/.well-known/oauth-protected-resource/mcp';
const cardPath = '/.well-known/mcp.json';
const headers = {
  accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
  host: 'other.invalid',
  forwarded: 'host=other.invalid;proto=http',
  'x-forwarded-proto': 'http',
  'x-forwarded-host': 'other.invalid',
};

describe('standalone Cloud preview', () => {
  const app = createCloudApp({ publicUrl });

  test('requires an exact canonical HTTPS origin', () => {
    for (const value of [
      '',
      'invalid',
      'http://cloud.example',
      'https://Cloud.example',
      'https://cloud.example:08443',
      resource,
      `${publicUrl}/`,
      `${publicUrl}:443`,
      `${publicUrl}?q`,
      `${publicUrl}#frag`,
      ` ${publicUrl}`,
      'https://user@cloud.example',
      'https://@cloud.example',
    ]) {
      expect(() => createCloudApp({ publicUrl: value })).toThrow('OMNI_PUBLIC_URL');
    }
  });

  test('indexable browser card uses the configured origin and only preview actions', async () => {
    const response = await app.request('http://internal.invalid/', { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('vary')).toBe('Accept');
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(response.headers.get('x-robots-tag')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    const page = await response.text();
    expect(page).toContain(`rel="canonical" href="${publicUrl}/"`);
    expect(page).toContain('https://github.com/automagik-si/omni/blob/dev/docs/api/cloud.md');
    expect(page).toContain('Pairing is unavailable');
    expect(page).toContain('A compatible local connector');
    expect(page).not.toMatch(/<button|tabs.js|ask your agent|alex-mcp/i);
    expect(page).not.toMatch(/noindex|\.invalid|\/mcp|mcp add|mcpServers|oauth-protected-resource|omni:\/\/|sign in/i);
  });

  test('non-browser requests keep the JSON 404 and vary on Accept', async () => {
    for (const accept of ['', 'application/json', '*/*', 'text/html;q=0, */*', 'text/html+xml']) {
      const response = await app.request('/', { headers: { accept } });
      expect(response.status).toBe(404);
      expect(response.headers.get('vary')).toBe('Accept');
      expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Endpoint not found: GET /' } });
    }
  });

  test('preview notes do not advertise discovery and ordinary Omni routes are absent', async () => {
    const notes = await (await app.request('/llms.txt')).text();
    expect(notes).toContain('Preview only');
    expect(notes).not.toMatch(/\/mcp|oauth|omni:attachments/i);
    for (const path of [
      protectedPath,
      cardPath,
      '/.well-known/oauth-protected-resource',
      '/api',
      '/api/login',
      '/api/auth',
      '/api/v2/login',
      '/chat',
      '/mcp',
      '/assets/unknown',
    ]) {
      expect((await app.request(path, { headers })).status).toBe(404);
    }
    expect((await app.request('/mcp', { method: 'POST' })).status).toBe(404);
  });

  test('both themes, fonts, copy script and licenses are served locally', async () => {
    for (const [file, type] of [
      ['card.css', 'text/css'],
      ['tabs.js', 'javascript'],
      ['dm-sans-latin.woff2', 'font/woff2'],
      ['manrope-latin.woff2', 'font/woff2'],
      ['automagik-lockup-three-colours-ink-header.svg', 'image/svg+xml'],
      ['automagik-lockup-three-colours-cream-header.svg', 'image/svg+xml'],
      ['OFL-Manrope.txt', 'text/plain'],
      ['OFL-DM-Sans.txt', 'text/plain'],
      ['NOTICE', ''],
    ] as const) {
      const response = await app.request(`/assets/${file}`);
      expect(response.status).toBe(200);
      if (type) expect(response.headers.get('content-type')).toContain(type);
      expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(100);
    }
  });
});

describe('MCP integration contract', () => {
  const mcp = (identity: CloudIdentity) =>
    new Hono().post('/', (c) => {
      c.header('WWW-Authenticate', `Bearer resource_metadata="${identity.publicUrl + protectedPath}"`);
      return c.text('Injected handler', 401);
    });
  const app = createCloudApp({ publicUrl, issuer, mcp });

  test('rejects invalid settings before constructing the handler', () => {
    let calls = 0;
    const factory = (identity: CloudIdentity) => {
      calls++;
      return mcp(identity);
    };
    expect(() => createCloudApp({ publicUrl: `${publicUrl}/`, issuer, mcp: factory })).toThrow('OMNI_PUBLIC_URL');
    expect(() => createCloudApp({ publicUrl, mcp: factory })).toThrow('OMNI_CLOUD_ISSUER');
    for (const value of [
      '',
      'invalid',
      'https://id.example',
      'http://id.example/api/auth',
      'https://user@id.example/api/auth',
      'https://ID.example/api/auth',
      'https://id.example:443/api/auth',
      'https://id.example/other/../api/auth',
      'https://id.example/api/Auth',
      `${issuer}/`,
      `${issuer}?`,
      `${issuer}#`,
      `${issuer} `,
    ]) {
      expect(() => createCloudApp({ publicUrl, issuer: value, mcp: factory })).toThrow('OMNI_CLOUD_ISSUER');
    }
    expect(calls).toBe(0);
  });

  test('shares a second deployment identity between the factory and discovery', async () => {
    const pair = { publicUrl: 'https://second.cloud.example:8443', issuer: 'https://second.id.example:9443/api/auth' };
    const received: CloudIdentity[] = [];
    const second = createCloudApp({
      ...pair,
      mcp(identity) {
        received.push(identity);
        return mcp(identity);
      },
    });
    expect(received).toEqual([pair]);
    expect(await (await second.request(protectedPath, { headers })).json()).toMatchObject({
      resource: `${pair.publicUrl}/mcp`,
      authorization_servers: [pair.issuer],
    });
    const response = await second.request('/mcp', { method: 'POST', headers });
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${pair.publicUrl + protectedPath}"`,
    );
  });

  test('requires a real root POST handler to publish discovery', () => {
    for (const stub of [
      new Hono(),
      new Hono().get('/', (c) => c.text('get')),
      new Hono().post('/mcp', (c) => c.text('nested')),
    ]) {
      expect(() => createCloudApp({ publicUrl, issuer, mcp: () => stub })).toThrow('POST /');
    }
  });

  test('forwards the exact POST and preserves the handler challenge', async () => {
    const response = await app.request('/mcp', { method: 'POST' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${publicUrl + protectedPath}"`);
    expect(await response.text()).toBe('Injected handler');
    for (const path of ['/mcp/', '/mcp/mcp']) expect((await app.request(path, { method: 'POST' })).status).toBe(404);
  });

  test('publishes the path resource only and never aliases the separate pilot', async () => {
    expect((await app.request('/.well-known/oauth-protected-resource')).status).toBe(404);
    const response = await app.request(protectedPath, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      resource,
      authorization_servers: [issuer],
      scopes_supported: ['omni:attachments:read', 'omni:attachments:write'],
      bearer_methods_supported: ['header'],
    });
  });

  test('card, guide for agents, and client examples agree despite forwarded headers', async () => {
    const card = await (await app.request(cardPath, { headers })).json();
    expect(card).toMatchObject({
      url: resource,
      transport: 'streamable-http',
      authentication: { type: 'oauth2', resource_metadata: publicUrl + protectedPath },
    });
    const notes = await (await app.request('/llms.txt', { headers })).text();
    const page = await (await app.request('/', { headers })).text();
    for (const body of [page, notes]) {
      for (const url of [resource, publicUrl + protectedPath, publicUrl + cardPath]) expect(body).toContain(url);
      expect(body).not.toMatch(/\.invalid|offline_access|openid/);
    }
    expect(notes).toContain(issuer);
    expect(page).toContain(`claude mcp add --transport http omni ${resource}`);
    expect(page).toContain(`codex mcp add omni --url ${resource}`);
    expect(page).toContain('mcpServers');
    expect(page).toContain(`alex-mcp pair omni --url ${resource} --transport streamable-http`);
    expect(page).toContain('Transport example only. OAuth support is unverified.');
    expect(page).toContain('Messages are designed to travel directly between your workspace and your Omni.');
    expect(page).toContain('role="tablist"');
    expect(page.match(/role="tab"/g)).toHaveLength(4);
    expect(page.match(/role="tabpanel"/g)).toHaveLength(4);
    expect(page.match(/class="copy"/g)).toHaveLength(4);
    expect(page).toContain('Client support is unverified');
  });
});
