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

/**
 * Strip single-line and block comments while preserving newlines so line
 * numbers stay accurate. String literals are left intact except when scanning
 * for call sites outside quotes.
 */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, (match) => match.replace(/[^\n]/g, ' '));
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

    // Check if the call is bare: starts with `await <plugin>.sendMessage(` or `<plugin>.sendMessage(`
    if (/^\s*(?:await\s+)?$/.test(linePrefix)) {
      violations.push({ file: fileLabel, line: lineNumber, reason: 'bare-await', snippet });
      continue;
    }

    // If returned directly, caller handles SendResult
    if (/\breturn\s+(?:await\s+)?$/.test(linePrefix)) {
      continue;
    }

    // Must be assigned to a variable (`const foo = await ...` or `let foo = ...` or `foo = ...`)
    const assignMatch = linePrefix.match(/(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/);
    if (!assignMatch?.[1]) {
      violations.push({ file: fileLabel, line: lineNumber, reason: 'bare-await', snippet });
      continue;
    }

    const varName = assignMatch[1];
    // Look ahead within a bounded window (next 25 lines) for `.success`, `?.success`, or `handleSendResult(varName`
    const tail = clean.slice(idx).split('\n').slice(0, 25).join('\n');
    const escapedVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const checkedRe = new RegExp(
      `\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*success\\b|\\bhandleSendResult\\s*\\(\\s*${escapedVar}\\b`,
    );
    if (!checkedRe.test(tail)) {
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
