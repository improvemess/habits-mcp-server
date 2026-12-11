import { describe, expect, it } from 'vitest';
import { generateConnectCode, parseConnectCode } from './connect-code.js';

describe('connect code', () => {
  it('generates grouped codes that round-trip to 16 bytes', () => {
    const code = generateConnectCode();
    expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){5}[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(parseConnectCode(code)?.length).toBe(16);
  });

  it('generates distinct codes', () => {
    expect(generateConnectCode()).not.toBe(generateConnectCode());
  });

  it('is tolerant of case, spaces and missing dashes', () => {
    const code = generateConnectCode();
    const bytes = parseConnectCode(code);
    expect(parseConnectCode(code.toLowerCase())).toEqual(bytes);
    expect(parseConnectCode(code.replaceAll('-', ' '))).toEqual(bytes);
    expect(parseConnectCode(` ${code.replaceAll('-', '')}\n`)).toEqual(bytes);
  });

  it('maps Crockford confusables', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateConnectCode();
      const confused = code.replaceAll('0', 'O').replaceAll('1', i % 2 ? 'I' : 'l');
      expect(parseConnectCode(confused)).toEqual(parseConnectCode(code));
    }
  });

  it('rejects any single-character typo', () => {
    const code = generateConnectCode().replaceAll('-', '');
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    for (let i = 0; i < code.length; i++) {
      const other = alphabet.charAt((alphabet.indexOf(code.charAt(i)) + 1) % 32);
      const typo = code.slice(0, i) + other + code.slice(i + 1);
      expect(parseConnectCode(typo)).toBeUndefined();
    }
  });

  it('rejects malformed input', () => {
    expect(parseConnectCode('')).toBeUndefined();
    expect(parseConnectCode('ABCDE-FGHJK')).toBeUndefined();
    expect(parseConnectCode('U'.repeat(30))).toBeUndefined();
    expect(parseConnectCode(`${generateConnectCode()}0`)).toBeUndefined();
    expect(parseConnectCode('A'.repeat(500))).toBeUndefined();
    expect(parseConnectCode('!'.repeat(30))).toBeUndefined();
  });

  it('rejects non-canonical padding bits', () => {
    const code = generateConnectCode().replaceAll('-', '');
    const last = code.charAt(25) === 'Z' ? '0' : 'Z';
    expect(parseConnectCode(code.slice(0, 25) + last + code.slice(26))).toBeUndefined();
  });
});
