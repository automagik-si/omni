import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appPage, claimPage, devicePage, landingPage } from '../pages';

/** The one inline script a page runs: the shared helpers and the page's own, in one scope. */
const scriptOf = (html: string) =>
  html.slice(html.indexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));

describe('login pages', () => {
  // A page's script shares one scope with the shared helpers: a name declared twice there is a
  // SyntaxError, and the whole page does nothing.
  test('every page script parses', () => {
    for (const [name, html] of [
      ['claim', claimPage()],
      ['device', devicePage({ 'omni-dsh': 'Automagik' })],
      ['app', appPage()],
      ['app with a grant', appPage({ grant: 'A'.repeat(24) })],
      ['landing', landingPage({ publicUrl: 'https://omni.example.com' })],
    ] as const) {
      expect(() => new Function(scriptOf(html)), name).not.toThrow();
    }
  });

  test("the claim page's last step opens Automagik with the link the claim hands back", () => {
    const html = claimPage();
    expect(html).toContain('<a class="btn primary" id="openApp">Open in Automagik</a>');
    const script = scriptOf(html);
    expect(script).toContain("claimLink = (await claim('POST', '/token')).appLink || null;");
    expect(script).toContain("$('openApp').href = claimLink;");
    expect(script).toContain("$('openHere').hidden = false;");
  });
});

describe('the DSH fallback beside "Open in Automagik"', () => {
  const FALLBACK = 'In DSH: <strong>Channels → Connect your Omni</strong>, and enter this address:';

  test('every page with "Open in Automagik" says how to connect from DSH instead, without JS', () => {
    for (const [name, html] of [
      ['claim', claimPage()],
      ['app', appPage()],
      ['app with a grant', appPage({ grant: 'A'.repeat(24) })],
      ['landing', landingPage({ publicUrl: 'https://omni.example.com' })],
    ] as const) {
      expect(html, name).toContain('id="openApp"');
      expect(html, name).toContain('<div id="openFallback">');
      expect(html, name).toContain(FALLBACK);
      expect(html, name).toContain("there's no Windows version yet");
    }
    // No app link, no fallback.
    expect(landingPage({ publicUrl: null })).not.toContain('openFallback"');
  });

  test('the landing page prints its address in the fallback, escaped', () => {
    expect(landingPage({ publicUrl: 'https://omni.example.com' })).toContain(
      '<code class="cmd" id="openAddress">https://omni.example.com</code>',
    );
    expect(landingPage({ publicUrl: 'https://x.example/<b>"&' })).toContain(
      'id="openAddress">https://x.example/&#60;b&#62;&#34;&#38;</code>',
    );
  });

  /** Runs the landing page's own script against just enough of a browser, and returns its handles. */
  function landing(userAgent: string) {
    type Handlers = Record<string, () => void>;
    const listen =
      (on: Handlers, prefix = '') =>
      (t: string, f: () => void) => {
        on[prefix + t] = f;
      };
    const el = (props: Record<string, unknown> = {}) => {
      const on: Handlers = {};
      return { hidden: false, textContent: '', on, addEventListener: listen(on), ...props };
    };
    const els: Record<string, ReturnType<typeof el>> = {
      openApp: el({ href: 'omni://connect?url=https%3A%2F%2Fomni.example.com' }),
      openFallback: el(),
      openAddress: el(),
      copyAddress: el({ hidden: true }),
      status: el(),
    };
    const windowOn: Handlers = {};
    const timers: (() => void)[] = [];
    const document = {
      hidden: false,
      getElementById: (id: string) => els[id] ?? null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: listen(windowOn, 'document:'),
    };
    new Function(
      'document',
      'location',
      'navigator',
      'addEventListener',
      'setTimeout',
      'matchMedia',
      scriptOf(landingPage({ publicUrl: 'https://omni.example.com' })),
    )(
      document,
      { href: 'https://omni.example.com/', host: 'omni.example.com' },
      { userAgent, clipboard: {} },
      listen(windowOn),
      (f: () => void) => timers.push(f),
      () => ({ matches: true }),
    );
    const click = () => {
      els.openApp?.on.click?.();
      return () => {
        for (const f of timers.splice(0)) f();
      };
    };
    return { els, windowOn, click };
  }

  test('on Windows it shows up front, with the address and a copy button', () => {
    const { els } = landing('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0');
    expect(els.openFallback?.hidden).toBe(false);
    expect(els.openAddress?.textContent).toBe('https://omni.example.com');
    expect(els.copyAddress?.hidden).toBe(false);
  });

  test('on Windows the claim step shows the public address from the late app link', () => {
    const elements = new Map<string, { textContent: string }>();
    const document = {
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, { textContent: '' });
        return elements.get(id);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    new Function(
      'document',
      'location',
      'navigator',
      'matchMedia',
      'link',
      `${scriptOf(claimPage())}
claimLink = link; finish(false);`,
    )(
      document,
      { href: 'http://localhost:8882/api/login/claim', host: 'localhost:8882', search: '' },
      { userAgent: 'Windows NT 10.0' },
      () => ({ matches: true }),
      'omni://connect?url=https%3A%2F%2Fpublic.example.com&grant=example',
    );
    expect(elements.get('openAddress')?.textContent).toBe('https://public.example.com');
  });

  test('elsewhere it waits, and shows only when a click leaves the page in front', () => {
    const ua = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0';
    const handled = landing(ua);
    expect(handled.els.openFallback?.hidden).toBe(true);
    const later = handled.click();
    handled.windowOn.blur?.(); // the app (or its "open?" prompt) took the focus
    later();
    expect(handled.els.openFallback?.hidden).toBe(true);

    const unhandled = landing(ua);
    unhandled.click()();
    expect(unhandled.els.openFallback?.hidden).toBe(false);
    expect(unhandled.els.openAddress?.textContent).toBe('https://omni.example.com');
  });
});

describe('the desktop install command on the login pages', () => {
  const decode = (s: string) =>
    s
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
  const commandsOf = (html: string) =>
    [...html.matchAll(/<code class="cmd">([^<]*)<\/code>/g)].map((m) => decode(m[1] ?? ''));

  // A computer without Bun: install.sh puts Bun and omni into ~/.bun/bin on its own PATH only,
  // so the `omni desktop` after `&&`, in the person's shell, has to find it there itself.
  test('installs from the release and runs omni desktop even when Bun was just installed', () => {
    for (const [name, html] of [
      ['claim', claimPage()],
      ['app', appPage()],
    ] as const) {
      const cmds = commandsOf(html).filter((c) => c.includes('install.sh'));
      expect(cmds.length, name).toBe(1);
      expect(cmds[0]).not.toContain('npx');
      const home = mkdtempSync(join(tmpdir(), 'omni-page-cmd-'));
      try {
        const stubs = join(home, 'stubs');
        mkdirSync(stubs);
        // curl serves an "install.sh" that installs omni into ~/.bun/bin, as the real one does.
        writeFileSync(
          join(stubs, 'curl'),
          `#!/bin/sh\ncat <<'S'\nmkdir -p "$HOME/.bun/bin"; printf '#!/bin/sh\\necho desktop-ok\\n' > "$HOME/.bun/bin/omni"; chmod +x "$HOME/.bun/bin/omni"\nS\n`,
        );
        chmodSync(join(stubs, 'curl'), 0o755);
        const run = Bun.spawnSync(['bash', '-c', cmds[0] as string], {
          env: { HOME: home, PATH: `${stubs}:/usr/bin:/bin` },
        });
        expect(run.stdout.toString(), `${name}: ${run.stderr.toString()}`).toContain('desktop-ok');
        expect(run.exitCode, name).toBe(0);
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
