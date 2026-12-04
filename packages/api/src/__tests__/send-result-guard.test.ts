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
      out.push('$', '{');
      i = stripCommentsRange(source, i + 2, out, true);
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return i;
}

/** Keywords after which a `/` begins a regular-expression literal, not a division. */
const REGEX_PRECEDING_KEYWORDS = new Set([
  'await',
  'case',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);

/** Statement keywords whose `( ... )` header may be followed by a regex literal. */
const CONTROL_HEADER_KEYWORDS = new Set(['for', 'if', 'while', 'with']);

const IDENTIFIER_CHAR = /[\w$]/;

/** Output indexes where a regex literal (including its flags) ends, per output buffer. */
const regexLiteralEnds = new WeakMap<string[], Set<number>>();

function markRegexLiteralEnd(out: string[]): void {
  let ends = regexLiteralEnds.get(out);
  if (!ends) {
    ends = new Set();
    regexLiteralEnds.set(out, ends);
  }
  ends.add(out.length - 1);
}

function skipWhitespaceBack(out: string[], from: number): number {
  let j = from;
  while (j >= 0 && /\s/.test(out[j] as string)) j -= 1;
  return j;
}

interface WordBefore {
  word: string;
  /** Index of the first character of `word` in the output. */
  start: number;
  /** `true` when the word is a property name (`obj.word`), never a keyword. */
  isProperty: boolean;
}

function wordEndingAt(out: string[], end: number): WordBefore {
  let j = end;
  let word = '';
  while (j >= 0 && IDENTIFIER_CHAR.test(out[j] as string)) {
    word = (out[j] as string) + word;
    j -= 1;
  }
  const beforeWord = skipWhitespaceBack(out, j);
  return { word, start: j + 1, isProperty: beforeWord >= 0 && out[beforeWord] === '.' };
}

/** `of` is contextual: a keyword only inside an unclosed `for (... of` header. */
function isForOfKeyword(out: string[], wordStart: number): boolean {
  const before = out.slice(Math.max(0, wordStart - 200), wordStart).join('');
  return /\bfor\s*(?:await\s*)?\([^;()]*$/.test(before);
}

/** Whether the `)` at `closeIdx` closes an `if|for|while|with ( ... )` header. */
function closesControlHeader(out: string[], closeIdx: number): boolean {
  let depth = 0;
  for (let j = closeIdx; j >= 0; j -= 1) {
    const ch = out[j];
    if (ch === ')') depth += 1;
    else if (ch === '(') depth -= 1;
    if (depth === 0) {
      const before = wordEndingAt(out, skipWhitespaceBack(out, j - 1));
      return !before.isProperty && CONTROL_HEADER_KEYWORDS.has(before.word);
    }
  }
  return false;
}

/**
 * Decide whether a `/` (already known not to open a comment) starts a regex
 * literal, using the previous significant token of the cleaned output.
 * After an operand (identifier, number, closing bracket, string or a whole
 * regex literal) it is a division; after an operator, punctuation, line start,
 * a control-statement header `if (...)`, or one of `REGEX_PRECEDING_KEYWORDS`
 * it is a regex. Postfix `++`/`--` and the TS non-null `!` end an operand.
 */
function slashStartsRegex(out: string[], end = out.length - 1): boolean {
  const j = skipWhitespaceBack(out, end);
  if (j < 0) return true;
  if (regexLiteralEnds.get(out)?.has(j)) return false;
  const prev = out[j] as string;
  if (prev === ')') return closesControlHeader(out, j);
  // `++`/`--` right before `/` can only be postfix (`i++ / 2`): a division.
  if ((prev === '+' || prev === '-') && out[j - 1] === prev) return false;
  // A trailing `.` after a digit ends a number literal (`1. / 2`).
  if (prev === '.' && /\d/.test(out[j - 1] ?? '')) return false;
  // `!` after an operand is a TS non-null assertion (`total! / n`, a division);
  // otherwise it is the prefix not (`!/re/.test(s)`, a regex).
  if (prev === '!') return slashStartsRegex(out, j - 1);
  if (!IDENTIFIER_CHAR.test(prev)) return !/[\]}'"`]/.test(prev);
  const { word, start, isProperty } = wordEndingAt(out, j);
  if (isProperty || !REGEX_PRECEDING_KEYWORDS.has(word)) return false;
  return word !== 'of' || isForOfKeyword(out, start);
}

function consumeRegexFlags(source: string, start: number, out: string[]): number {
  let i = start;
  while (i < source.length && /[a-z]/i.test(source[i] as string)) {
    out.push(source[i] as string);
    i += 1;
  }
  markRegexLiteralEnd(out);
  return i;
}

/**
 * Consume a regex literal starting at `start` (the opening `/`), emitting the
 * delimiters and flags but blanking the body, so neither comment markers
 * (`/\//`) nor quotes (`/'/`) inside it are mistaken for comments or strings
 * by this pass or by the later scans of the cleaned source. Length is kept.
 * Regex literals cannot span lines: when no closing `/` appears before the end
 * of the line, the guess was wrong, so nothing is consumed and -1 tells the
 * caller to keep the `/` as a division instead of blanking the rest of the line.
 */
function consumeRegexLiteral(source: string, start: number, out: string[]): number {
  const outStart = out.length;
  out.push('/');
  let i = start + 1;
  let inClass = false;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === '\n') break;
    if (ch === '\\' && i + 1 < source.length && source[i + 1] !== '\n') {
      out.push(' ', ' ');
      i += 2;
      continue;
    }
    if (ch === '/' && !inClass) {
      out.push('/');
      return consumeRegexFlags(source, i + 1, out);
    }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    out.push(' ');
    i += 1;
  }
  out.length = outStart;
  return -1;
}

function consumeCommentOrLiteral(source: string, i: number, out: string[]): number {
  const ch = source[i] as string;
  const next = source[i + 1];
  if (ch === "'" || ch === '"') return consumeQuotedLiteral(source, i, out);
  if (ch === '`') return consumeTemplateLiteral(source, i, out);
  if (ch !== '/') return -1;
  if (next === '/') return consumeLineComment(source, i, out);
  if (next === '*') return consumeBlockComment(source, i, out);
  if (slashStartsRegex(out)) return consumeRegexLiteral(source, i, out);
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
 * Regex literals are recognized before comment markers and their bodies are
 * blanked, so `/\//` or `/'/` never hide or re-quote the code that follows.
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

  test('self-test keeps calls after a regex literal with an escaped slash (same line and next line)', () => {
    const sameLine = `
      async function send(plugin: any, id: string, message: any) {
        const slash = /\\//; await plugin.sendMessage(id, message);
      }
    `;
    const sameLineHits = findUncheckedPluginSendMessages(sameLine, 'synthetic-regex-same-line.ts');
    expect(sameLineHits).toHaveLength(1);
    expect(sameLineHits[0]?.reason).toBe('bare-await');
    expect(sameLineHits[0]?.line).toBe(3);

    const nextLine = `
      async function send(plugin: any, id: string, message: any) {
        const slash = /\\//;
        await plugin.sendMessage(id, message);
      }
    `;
    const nextLineHits = findUncheckedPluginSendMessages(nextLine, 'synthetic-regex-next-line.ts');
    expect(nextLineHits).toHaveLength(1);
    expect(nextLineHits[0]?.reason).toBe('bare-await');
    expect(nextLineHits[0]?.line).toBe(4);
  });

  test('self-test keeps calls after regex literals with quotes, classes and flags', () => {
    // A quote inside a regex must not open a string: otherwise the real string
    // below is read as code and its `res.success` text passes as a check.
    const quoteInRegex = `
      async function send(plugin: any, id: string, message: any) {
        const res = await plugin.sendMessage(id, message);
        const quotes = /['"\`/]+/g;
        const label = 'res.success';
      }
    `;
    const quoteHits = findUncheckedPluginSendMessages(quoteInRegex, 'synthetic-regex-quotes.ts');
    expect(quoteHits).toHaveLength(1);
    expect(quoteHits[0]?.reason).toBe('unchecked-result');

    const afterKeyword = `
      function isPath(s: string) { return /^\\/\\//.test(s); }
      async function send(plugin: any, id: string, message: any) {
        await plugin.sendMessage(id, message);
      }
    `;
    const keywordHits = findUncheckedPluginSendMessages(afterKeyword, 'synthetic-regex-keyword.ts');
    expect(keywordHits).toHaveLength(1);
    expect(keywordHits[0]?.line).toBe(4);

    const checkedAfterRegex = `
      async function send(plugin: any, id: string, message: any) {
        const re = /\\//; const res = await plugin.sendMessage(id, message);
        if (!res.success) throw new Error(res.error);
      }
    `;
    expect(findUncheckedPluginSendMessages(checkedAfterRegex, 'synthetic-regex-checked.ts')).toEqual([]);
  });

  test('self-test still strips comments that follow a regex literal or a division', () => {
    const commentAfterRegex = `
      async function send(plugin: any, id: string, message: any) {
        const slash = /\\//; // await plugin.sendMessage(id, message);
        const half = total / 2; // await plugin.sendMessage(id, message);
        const ratio = a / b / c; /* await plugin.sendMessage(id, message); */
      }
    `;
    expect(findUncheckedPluginSendMessages(commentAfterRegex, 'synthetic-regex-comment.ts')).toEqual([]);

    const divisionThenCall = `
      async function send(plugin: any, id: string, message: any) {
        const ratio = a / b / c; await plugin.sendMessage(id, message);
      }
    `;
    const divisionHits = findUncheckedPluginSendMessages(divisionThenCall, 'synthetic-division.ts');
    expect(divisionHits).toHaveLength(1);
    expect(divisionHits[0]?.reason).toBe('bare-await');
  });

  test('self-test classifies slash after a flagless regex, an identifier named of, and parentheses', () => {
    const cases: Array<[string, string]> = [
      // A whole regex literal without flags is an operand: the next `/` divides.
      ['regex-then-division', 'const n = +/x/ / 2; await plugin.sendMessage(id, message);'],
      // `of` outside a for header is an identifier, so `/` divides.
      ['identifier-of', 'const half = of / 2; await plugin.sendMessage(id, message);'],
      // `of` inside a for header is the keyword, so `/` opens a regex.
      ['for-of-regex', 'for (const s of /\\/\\//.exec(text) ?? []) {} await plugin.sendMessage(id, message);'],
      // `)` closing an `if` header is not an operand, so `/` opens a regex.
      ['if-header-regex', 'if (ready) /\\/\\//.test(text); await plugin.sendMessage(id, message);'],
      // `)` closing an expression is an operand, so `/` divides.
      ['paren-division', 'const half = (total) / 2; await plugin.sendMessage(id, message);'],
      // Postfix update and the TS non-null assertion end an operand, so `/` divides.
      ['postfix-increment-division', 'const half = i++ / 2; await plugin.sendMessage(id, message);'],
      ['postfix-decrement-division', 'const half = i-- / 2; await plugin.sendMessage(id, message);'],
      ['non-null-division', 'const avg = total! / count; await plugin.sendMessage(id, message);'],
      ['non-null-property-division', 'const avg = o.len! / count; await plugin.sendMessage(id, message);'],
      ['non-null-call-division', 'const avg = f()! / count; await plugin.sendMessage(id, message);'],
      // Prefix `!` is an operator, so `/` opens a regex.
      ['prefix-not-regex', 'const ok = !/\\/\\//.test(text); await plugin.sendMessage(id, message);'],
      ['double-not-regex', 'const ok = !!/\\/\\//.test(text); await plugin.sendMessage(id, message);'],
      // A number literal with a trailing dot is an operand, so `/` divides.
      ['number-dot-division', 'const half = 1. / 2; await plugin.sendMessage(id, message);'],
      // Safety net for any wrong regex guess: a `/` read as a regex that never
      // closes on its line is kept as a plain character, never blanking the line.
      ['unterminated-guess-kept', 'count; / count; await plugin.sendMessage(id, message);'],
    ];
    for (const [label, line] of cases) {
      const src = `
      async function send(plugin: any, id: string, message: any, text: string, ready: boolean, total: number, count: number, i: number) {
        ${line}
      }
    `;
      const hits = findUncheckedPluginSendMessages(src, `synthetic-${label}.ts`);
      expect({ label, hits: hits.map((h) => [h.reason, h.line]) }).toEqual({ label, hits: [['bare-await', 3]] });
    }

    const commentsStayStripped = `
      async function send(plugin: any, id: string, message: any) {
        const n = +/x/ / 2; // await plugin.sendMessage(id, message);
        const half = of / 2; // await plugin.sendMessage(id, message);
        const ratio = (total) / 2; // await plugin.sendMessage(id, message);
        if (ready) /\\//.test(text); // await plugin.sendMessage(id, message);
        const avg = total! / count; // await plugin.sendMessage(id, message);
        const next = i-- / 2; // await plugin.sendMessage(id, message);
        const odd = 1. / 2; // await plugin.sendMessage(id, message);
      }
    `;
    expect(findUncheckedPluginSendMessages(commentsStayStripped, 'synthetic-slash-comments.ts')).toEqual([]);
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
