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
    expect(script).toContain("if (claimLink) { $('openApp').href = claimLink; $('openHere').hidden = false; }");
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
