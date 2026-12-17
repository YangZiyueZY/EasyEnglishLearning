import { describe, expect, it } from 'vitest';
import { isValidHeadword, normalizeHeadword, parseWordInputText } from '../src/index.ts';

describe('word input parsing', () => {
  it('normalizes case, curly apostrophes and unicode hyphens', () => {
    expect(normalizeHeadword('  Apple ')).toBe('apple');
    expect(normalizeHeadword('don\u2019t')).toBe("don't");
    expect(normalizeHeadword('well\u2014known')).toBe('well-known');
  });

  it('accepts single words with internal apostrophes/hyphens and rejects phrases', () => {
    expect(isValidHeadword('apple')).toBe(true);
    expect(isValidHeadword("don't")).toBe(true);
    expect(isValidHeadword('well-known')).toBe(true);
    expect(isValidHeadword('look forward to')).toBe(false);
    expect(isValidHeadword('123')).toBe(false);
    expect(isValidHeadword('a'.repeat(65))).toBe(false);
  });

  it('parses lines, numbering, bullets, commas and deduplicates case-insensitively', () => {
    const parsed = parseWordInputText('1. Apple\n2) banana, Cherry\n- apple\nwell-known; don\u2019t\n123\n');
    expect(parsed.words).toEqual(['Apple', 'banana', 'Cherry', 'well-known', "don't"]);
    expect(parsed.duplicates).toEqual(['apple']);
    expect(parsed.invalid).toContain('123');
  });

  it('returns empty lists for empty input', () => {
    expect(parseWordInputText('   \n\n')).toEqual({ words: [], duplicates: [], invalid: [] });
  });
});
