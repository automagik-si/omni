import { describe, expect, it } from 'bun:test';
import { extractAgentOptions } from '../agent-options';

/** Every test that expects buttons opts in, mirroring a canSendButtons channel. */
const supported = { buttonsSupported: true };

describe('extractAgentOptions', () => {
  it('turns two options into inline buttons and removes the block', () => {
    const parsed = extractAgentOptions(
      'Certo! Qual é o nível do curso?\n\n[[opções: Graduação | Pós-graduação]]',
      supported,
    );

    expect(parsed.buttons).toEqual([{ text: 'Graduação' }, { text: 'Pós-graduação' }]);
    expect(parsed.list).toBeUndefined();
    expect(parsed.text).toBe('Certo! Qual é o nível do curso?');
  });

  it('keeps three options inline (the provider renders reply buttons)', () => {
    const parsed = extractAgentOptions('Escolha: [[opções: Presencial | EAD | Semipresencial]]', supported);

    expect(parsed.buttons?.map((button) => button.text)).toEqual(['Presencial', 'EAD', 'Semipresencial']);
    expect(parsed.list).toBeUndefined();
    expect(parsed.text).toBe('Escolha:');
  });

  it('asks for a list when there are 4 to 10 options', () => {
    const parsed = extractAgentOptions('Qual delas? [[opções: A | B | C | D | E | F | G | H | I | J]]', supported);

    expect(parsed.buttons).toHaveLength(10);
    expect(parsed.list).toEqual({ forceList: true });
  });

  it('uses plain lines for every option above 10 rows', () => {
    const options = Array.from({ length: 12 }, (_, index) => `Opção ${index + 1}`);
    const parsed = extractAgentOptions(`Qual delas? [[opções: ${options.join(' | ')}]]`, supported);

    expect(parsed.buttons).toBeUndefined();
    expect(parsed.list).toBeUndefined();
    expect(parsed.text).toBe(`Qual delas?\n\n${options.map((o) => `• ${o}`).join('\n')}`);
  });

  it('accepts labels at 20 characters and 60 UTF-8 bytes', () => {
    const label = '界'.repeat(20);
    expect(extractAgentOptions(`Pick: [[options: ${label} | Other]]`, supported).buttons).toEqual([
      { text: label },
      { text: 'Other' },
    ]);
  });

  it('leaves a malformed block untouched', () => {
    const unterminated = 'Qual é o nível? [[opções: Graduação | Pós-graduação';
    const single = 'Qual é o nível? [[opções: Graduação | ]]';

    expect(extractAgentOptions(unterminated, supported)).toEqual({ text: unterminated });
    expect(extractAgentOptions(single, supported)).toEqual({ text: single });
  });

  it('returns the text exactly as received when there is no block', () => {
    const text = 'Certo! Para falar do semipresencial, qual é o nível do curso?';

    expect(extractAgentOptions(text, supported)).toEqual({ text });
  });

  it('uses plain lines on a channel without button rendering', () => {
    const text = 'Escolha: [[opções: A | B]]';

    expect(extractAgentOptions(text)).toEqual({ text: 'Escolha:\n\n• A\n• B' });
    expect(extractAgentOptions(text, { buttonsSupported: false })).toEqual({ text: 'Escolha:\n\n• A\n• B' });
  });

  it('accepts the English marker', () => {
    const parsed = extractAgentOptions('Pick one: [[options: On campus | Online]]', supported);

    expect(parsed.buttons).toEqual([{ text: 'On campus' }, { text: 'Online' }]);
    expect(parsed.text).toBe('Pick one:');
  });

  it('sends option lines when the block is the whole message (no body left)', () => {
    const text = '[[opções: A | B]]';

    expect(extractAgentOptions(text, supported)).toEqual({ text: '• A\n• B' });
  });

  it('drops bullet prefixes the model may add to the items', () => {
    const parsed = extractAgentOptions('Qual? [[opções: - A | • B | * C]]', supported);

    expect(parsed.buttons?.map((button) => button.text)).toEqual(['A', 'B', 'C']);
  });
  it('preserves negative values while stripping actual bullet prefixes', () => {
    const parsed = extractAgentOptions('Pick: [[options: -10°C | -5% | - a | * b | •c]]', supported);

    expect(parsed.buttons?.map((button) => button.text)).toEqual(['-10°C', '-5%', 'a', 'b', 'c']);
  });

  it('rejects an unclosed marker with long whitespace in linear time', () => {
    const text = `[[options:${' '.repeat(3200)}A`;
    const start = performance.now();
    expect(extractAgentOptions(text, supported)).toEqual({ text });
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('trims long whitespace runs around a closed marker and its labels', () => {
    const pad = ' '.repeat(500);
    const parsed = extractAgentOptions(`Pick: [[${pad}options${pad}:${pad}A${pad}|${pad}B${pad}]] end`, supported);

    expect(parsed.buttons).toEqual([{ text: 'A' }, { text: 'B' }]);
    expect(parsed.text).toBe('Pick:  end');
  });
});
