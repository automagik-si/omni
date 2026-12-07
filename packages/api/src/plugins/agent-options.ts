/**
 * Parse agent reply option markers before channel chunking (GH #1818).
 * Known button renderers receive buttons only when the whole reply fits.
 * Other send paths, and replies with no body, receive every option as text
 * lines. Malformed markers remain unchanged. Pure: the caller owns the send.
 */

import type { OutgoingContent } from '@omni/channel-sdk';

/**
 * `[[opções: …]]` / `[[options: …]]`, case-insensitive, no nested brackets inside.
 * One greedy capture keeps an unclosed marker linear; cleanOption trims each label.
 */
const OPTIONS_BLOCK = /\[\[\s*(?:op[cç][õo]es|options)\s*:([^[\]]*)\]\]/iu;

const MIN_OPTIONS = 2;
const MAX_INLINE_BUTTONS = 3;
const MAX_LIST_ROWS = 10;
const MAX_NATIVE_BODY_CHARS = 1024;
const MAX_NATIVE_LABEL_CHARS = 20;
const MAX_NATIVE_LABEL_BYTES = 64;

/** What the dispatcher sends instead of the raw text. */
export interface AgentOptionsParse {
  /** Text with the marker removed (the input, unchanged, when nothing parsed). */
  text: string;
  /** Inline buttons, when the marker parsed. */
  buttons?: OutgoingContent['buttons'];
  /** List presentation, when the option count makes a list the right shape. */
  list?: OutgoingContent['list'];
}

/** Trim an option and drop a leading list bullet the model may add. */
function cleanOption(value: string): string {
  return value
    .trim()
    .replace(/^(?:[-*]\s+|•\s*)/, '')
    .trim();
}

/** The complete reply, retaining the provider's text part boundaries. */
export interface AgentReplyOptions extends Omit<AgentOptionsParse, 'text'> {
  parts: string[];
}

/** Remove a marker range without joining the surrounding response parts. */
function removeOptionsBlock(parts: string[], start: number, length: number): string[] {
  let offset = 0;
  return parts
    .map((part) => {
      const localStart = Math.max(0, Math.min(part.length, start - offset));
      const localEnd = Math.max(0, Math.min(part.length, start + length - offset));
      offset += part.length + 2; // The blank line used to join response parts.
      return (part.slice(0, localStart) + part.slice(localEnd))
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    })
    .filter(Boolean);
}

function appendOptionLines(parts: string[], options: string[]): string[] {
  if (!options.length) return parts;
  const lines = options.map((option) => `• ${option}`).join('\n');
  const last = parts.at(-1);
  return last ? [...parts.slice(0, -1), `${last}\n\n${lines}`] : [lines];
}

/** Parse a complete sanitized reply before the caller chunks it for a channel. */
export function extractAgentReplyOptions(
  parts: string[],
  { buttonsSupported = false }: { buttonsSupported?: boolean } = {},
): AgentReplyOptions {
  const text = parts.join('\n\n');
  const match = OPTIONS_BLOCK.exec(text);
  if (!match) return { parts };

  const options = (match[1] ?? '').split('|').map(cleanOption).filter(Boolean);
  if (options.length < MIN_OPTIONS) return { parts };

  const bodyParts = removeOptionsBlock(parts, match.index, match[0].length);
  // Interactive messages need a body. With no body, send only the option lines
  // instead of inventing a prompt or exposing the internal marker.
  if (
    !buttonsSupported ||
    !bodyParts.length ||
    bodyParts.join('\n\n').length > MAX_NATIVE_BODY_CHARS ||
    options.length > MAX_LIST_ROWS ||
    new Set(options).size !== options.length ||
    options.some(
      (label) =>
        label.length > MAX_NATIVE_LABEL_CHARS || new TextEncoder().encode(label).length > MAX_NATIVE_LABEL_BYTES,
    )
  ) {
    return { parts: appendOptionLines(bodyParts, options) };
  }

  return {
    parts: appendOptionLines(bodyParts, options.slice(MAX_LIST_ROWS)),
    buttons: options.slice(0, MAX_LIST_ROWS).map((option) => ({ text: option })),
    ...(options.length > MAX_INLINE_BUTTONS ? { list: { forceList: true } } : {}),
  };
}

/** Parse a single sanitized message; buttonsSupported describes its text sender. */
export function extractAgentOptions(text: string, options: { buttonsSupported?: boolean } = {}): AgentOptionsParse {
  const { parts, ...content } = extractAgentReplyOptions([text], options);
  return { text: parts.join('\n\n'), ...content };
}
