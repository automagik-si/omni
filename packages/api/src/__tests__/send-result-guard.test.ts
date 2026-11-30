/**
 * Static guard for `omni-F1`: every `plugin.sendMessage()` call in non-test
 * `packages/api/src/` source must capture and inspect `.success` (or delegate
 * to `handleSendResult`).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const API_SRC_ROOT = join(import.meta.dir, '..');

function collectNonTestTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'dist' || entry === 'node_modules') continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectNonTestTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.spec.ts')) {
      results.push(full);
    }
  }
  return results;
}

function consumeQuotedLiteral(source: string, start: number, out?: string[]): number {
  const quote = source[start] as string;
  out?.push(quote);
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i] as string;
    out?.push(ch);
    if (ch === '\\' && i + 1 < source.length) {
      out?.push(source[i + 1] as string);
      i += 2;
      continue;
    }
    i += 1;
    if (ch === quote) return i;
  }
  return i;
}

function consumeLineComment(source: string, start: number, out: string[]): number {
  let i = start;
  while (i < source.length && source[i] !== '\n') {
    out.push(' ');
    i += 1;
  }
  return i;
}

function consumeBlockComment(source: string, start: number, out: string[]): number {
  out.push(' ', ' ');
  let i = start + 2;
  while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
    out.push(source[i] === '\n' ? '\n' : ' ');
    i += 1;
  }
  if (i + 1 < source.length) {
    out.push(' ', ' ');
    i += 2;
  }
  return i;
}

function consumeTemplateLiteral(source: string, start: number, out: string[]): number {
  out.push('`');
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '\\' && i + 1 < source.length) {
      out.push(ch, source[i + 1] as string);
      i += 2;
      continue;
    }
    if (ch === '`') {
      out.push(ch);
      return i + 1;
    }
    if (ch === '$' && source[i + 1] === '{') {
      out.push('${');
      i = stripCommentsRange(source, i + 2, out, true);
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return i;
}

function consumeCommentOrLiteral(source: string, i: number, out: string[]): number {
  const ch = source[i] as string;
  const next = source[i + 1];
  if (ch === "'" || ch === '"') return consumeQuotedLiteral(source, i, out);
  if (ch === '`') return consumeTemplateLiteral(source, i, out);
  if (ch === '/' && next === '/') return consumeLineComment(source, i, out);
  if (ch === '/' && next === '*') return consumeBlockComment(source, i, out);
  return -1;
}

function stripCommentsRange(source: string, start: number, out: string[], stopOnCloseBrace: boolean): number {
  let i = start;
  let braceDepth = stopOnCloseBrace ? 1 : 0;

  while (i < source.length) {
    const advanced = consumeCommentOrLiteral(source, i, out);
    if (advanced !== -1) {
      i = advanced;
      continue;
    }
    const ch = source[i] as string;
    out.push(ch);
    i += 1;
    if (!stopOnCloseBrace) continue;
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) return i;
    }
  }
  return i;
}

/**
 * Token-aware comment stripper: blanks `//` and `/* ... *\/` comments while
 * preserving newlines and leaving string literals (single, double, and
 * template literals including nested `${...}` expressions) intact so comment
 * markers inside strings (e.g. `'https://example.com'`) never hide code.
 */
function stripComments(source: string): string {
  const out: string[] = [];
  stripCommentsRange(source, 0, out, false);
  return out.join('');
}

function advancePastCallArgs(clean: string, startIdx: number): number {
  const openParen = clean.indexOf('(', startIdx);
  if (openParen === -1) return startIdx;
  let i = openParen;
  let parenDepth = 0;

  while (i < clean.length) {
    const ch = clean[i] as string;
    if (ch === "'" || ch === '"' || ch === '`') {
      i = consumeQuotedLiteral(clean, i);
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      parenDepth -= 1;
      if (parenDepth <= 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

/**
 * For a bare assignment (`sendResult = await plugin.sendMessage(...)` without
 * `const|let|var`), walk backward to locate the block where `varName` was
 * declared (e.g., `let sendResult;` before a `try { ... } catch {}` block) and
 * return how many closing braces may be exited while remaining in the binding's
 * own declaring scope.
 */
function countBlocksToDeclaration(clean: string, callIdx: number, varName: string): number {
  const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declRe = new RegExp(`\\b(?:let|var)\\s+${escapedVar}\\b`);
  let unclosedOpens = 0;
  let closeBalance = 0;

  for (let i = callIdx - 1; i >= 0; i -= 1) {
    const ch = clean[i] as string;
    if (ch === '}') {
      closeBalance += 1;
    } else if (ch === '{') {
      if (closeBalance > 0) {
        closeBalance -= 1;
      } else {
        unclosedOpens += 1;
        // Look at the preceding slice up to the previous block boundary for `let|var <varName>`
        const windowStart = Math.max(0, i - 300);
        const beforeBrace = clean.slice(windowStart, i);
        if (declRe.test(beforeBrace)) {
          return unclosedOpens;
        }
        // Don't cross function boundaries
        if (/\bfunction\b|=>\s*$/.test(beforeBrace.slice(-80))) {
          return 0;
        }
      }
    }
  }
  return 0;
}

/**
 * Extract the slice of `clean` belonging to the SAME enclosing declaring scope
 * after the sendMessage call (stopping when brace depth drops below
 * `-allowedOuterExits`), blanking string literals so only real code tokens are
 * inspected and skipping any nested block where `varName` is shadowed.
 */
function isQuoteChar(ch: string): boolean {
  return ch === "'" || ch === '"' || ch === '`';
}

function nextShadowDepth(
  clean: string,
  index: number,
  braceDepth: number,
  allowedOuterExits: number,
  shadowedAtDepth: number | null,
  shadowDeclRe: RegExp,
): number | null {
  if (shadowedAtDepth !== null || braceDepth <= -allowedOuterExits) return shadowedAtDepth;
  return shadowDeclRe.test(clean.slice(index, index + 32)) ? braceDepth : null;
}

function extractSameScopeAfterCall(clean: string, startIdx: number, varName: string, allowedOuterExits = 0): string {
  let i = advancePastCallArgs(clean, startIdx);
  const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shadowDeclRe = new RegExp(`^(?:const|let|var)\\s+${escapedVar}\\b`);

  const out: string[] = [];
  let braceDepth = 0;
  let shadowedAtDepth: number | null = null;
  let linesSeen = 0;

  while (i < clean.length && linesSeen < 40) {
    const ch = clean[i] as string;
    if (ch === '\n') linesSeen += 1;

    if (isQuoteChar(ch)) {
      i = consumeQuotedLiteral(clean, i);
      out.push(' ');
      continue;
    }

    if (ch === '{') {
      braceDepth += 1;
    } else if (ch === '}') {
      if (braceDepth <= -allowedOuterExits) break;
      if (shadowedAtDepth !== null && braceDepth <= shadowedAtDepth) shadowedAtDepth = null;
      braceDepth -= 1;
    } else {
      shadowedAtDepth = nextShadowDepth(clean, i, braceDepth, allowedOuterExits, shadowedAtDepth, shadowDeclRe);
    }

    out.push(shadowedAtDepth === null || ch === '\n' ? ch : ' ');
    i += 1;
  }

  return out.join('');
}

interface SendMessageViolation {
  file: string;
  line: number;
  reason: 'bare-await' | 'unchecked-result';
  snippet: string;
}

function findUncheckedPluginSendMessages(source: string, fileLabel: string): SendMessageViolation[] {
  const clean = stripComments(source);
  const violations: SendMessageViolation[] = [];
  const callRe = /\b(\w*[pP]lugin)\.sendMessage\s*\(/g;

  for (const match of clean.matchAll(callRe)) {
    const idx = match.index ?? 0;
    const lineStart = clean.lastIndexOf('\n', idx) + 1;
    const linePrefix = clean.slice(lineStart, idx);
    const lineNumber = clean.slice(0, idx).split('\n').length;
    const lineEnd = clean.indexOf('\n', idx);
    const snippet = clean.slice(lineStart, lineEnd === -1 ? clean.length : lineEnd).trim();

    // Trim any preceding statement on the same line (e.g. `const url = 'https://...'; await plugin.sendMessage(...)`)
    const stmtPrefix = linePrefix.slice(linePrefix.lastIndexOf(';') + 1);

    // Check if the call is bare: starts with `await <plugin>.sendMessage(` or `<plugin>.sendMessage(`
    if (/^\s*(?:await\s+)?$/.test(stmtPrefix)) {
      violations.push({ file: fileLabel, line: lineNumber, reason: 'bare-await', snippet });
      continue;
    }

    // If returned directly, caller handles SendResult
    if (/\breturn\s+(?:await\s+)?$/.test(stmtPrefix)) {
      continue;
    }

    // Must be assigned to a variable (`const foo = await ...` or `let foo = ...` or `foo = ...`)
    const assignMatch = stmtPrefix.match(/(const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/);
    if (!assignMatch?.[2]) {
      violations.push({ file: fileLabel, line: lineNumber, reason: 'bare-await', snippet });
      continue;
    }

    const isFreshDeclaration = Boolean(assignMatch[1]);
    const varName = assignMatch[2];
    const allowedOuterExits = isFreshDeclaration ? 0 : countBlocksToDeclaration(clean, idx, varName);
    // Search only within the binding's declaring scope (never crossing into an adjacent function or shadowed binding)
    const sameScopeTail = extractSameScopeAfterCall(clean, idx, varName, allowedOuterExits);
    const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const checkedRe = new RegExp(
      `\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*success\\b|\\bhandleSendResult\\s*\\(\\s*${escapedVar}\\b`,
    );
    if (!checkedRe.test(sameScopeTail)) {
      violations.push({ file: fileLabel, line: lineNumber, reason: 'unchecked-result', snippet });
    }
  }

  return violations;
}

describe('send-result static guard (omni-F1)', () => {
  test('self-test catches bare await plugin.sendMessage()', () => {
    const bad = `
      async function send(plugin: any) {
        await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'hi' } });
      }
    `;
    const hits = findUncheckedPluginSendMessages(bad, 'synthetic-bare.ts');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.reason).toBe('bare-await');
  });

  test('self-test catches assigned-but-unchecked const res = await plugin.sendMessage()', () => {
    const bad = `
      async function send(plugin: any) {
        const res = await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'hi' } });
        return;
      }
    `;
    const hits = findUncheckedPluginSendMessages(bad, 'synthetic-unchecked.ts');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.reason).toBe('unchecked-result');
  });

  test('self-test allows checked SendResult', () => {
    const good = `
      async function send(plugin: any) {
        const res = await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'hi' } });
        if (!res?.success) {
          throw new Error(res?.error ?? 'Channel sendMessage failed');
        }
      }
    `;
    expect(findUncheckedPluginSendMessages(good, 'synthetic-good.ts')).toEqual([]);
  });

  test('self-test preserves comment markers inside URL string literals and still ignores real comments', () => {
    const urlBeforeUnchecked = `
      async function send(plugin: any) {
        const url = 'https://example.com'; await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: url } });
      }
    `;
    const hits = findUncheckedPluginSendMessages(urlBeforeUnchecked, 'synthetic-url.ts');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.reason).toBe('bare-await');

    const commentedOut = `
      async function send(plugin: any) {
        // await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'commented' } });
        /* await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'block' } }); */
      }
    `;
    expect(findUncheckedPluginSendMessages(commentedOut, 'synthetic-commented.ts')).toEqual([]);
  });

  test('self-test does NOT accept another function or shadowed variable success check', () => {
    const adjacentFunctions = `
      async function firstUnchecked(plugin: any) {
        const result = await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'a' } });
        return;
      }
      async function secondChecked(plugin: any) {
        const result = await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'b' } });
        if (!result.success) throw new Error(result.error);
      }
    `;
    const hits = findUncheckedPluginSendMessages(adjacentFunctions, 'synthetic-adjacent.ts');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.reason).toBe('unchecked-result');
    expect(hits[0]?.line).toBe(3);

    const innerShadow = `
      async function outerUnchecked(plugin: any) {
        const result = await plugin.sendMessage('inst-1', { to: 'x', content: { type: 'text', text: 'a' } });
        {
          const result = { success: true };
          if (!result.success) throw new Error('inner');
        }
      }
    `;
    const shadowHits = findUncheckedPluginSendMessages(innerShadow, 'synthetic-shadow.ts');
    expect(shadowHits).toHaveLength(1);
    expect(shadowHits[0]?.reason).toBe('unchecked-result');
  });

  test('all non-test plugin.sendMessage() calls in packages/api/src inspect SendResult.success', () => {
    const files = collectNonTestTsFiles(API_SRC_ROOT);
    const allViolations: SendMessageViolation[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf-8');
      allViolations.push(...findUncheckedPluginSendMessages(src, relative(API_SRC_ROOT, file)));
    }
    expect(allViolations).toEqual([]);
  });
});
