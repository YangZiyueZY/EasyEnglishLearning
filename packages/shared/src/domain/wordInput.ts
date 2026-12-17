export const MAX_HEADWORD_LENGTH = 64;

/** Normalize a user-entered English headword for storage / uniqueness checks. */
export function normalizeHeadword(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[\u2010-\u2015]/g, '-')
    .trim()
    .toLowerCase();
}

/**
 * Custom banks accept single English words only (letters plus internal
 * apostrophes / hyphens). Phrases and sentences are intentionally rejected.
 */
export function isValidHeadword(raw: string): boolean {
  const value = normalizeHeadword(raw);
  if (value.length === 0 || value.length > MAX_HEADWORD_LENGTH) return false;
  return /^[a-z]+(?:['-][a-z]+)*$/.test(value);
}

export interface ParsedWordInput {
  /** Unique valid headwords, first spelling preserved. */
  words: string[];
  /** Entries skipped because their normalized form was already seen. */
  duplicates: string[];
  /** Entries skipped because they are not a single English word. */
  invalid: string[];
}

/**
 * Parse pasted text (one word per line, comma/semicolon separated, or
 * whitespace separated) into unique valid headwords. List markers such as
 * "1." / "-" / bullets are stripped. See plan: no multi-word phrases.
 */
export function parseWordInputText(text: string): ParsedWordInput {
  const words: string[] = [];
  const duplicates: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  const normalizedText = text.normalize('NFKC').replace(/[\u2018\u2019\u02BC]/g, "'");

  for (const rawLine of normalizedText.split(/\r?\n/)) {
    const line = rawLine
      .replace(/^\s*(?:[-*\u2022\u00b7]+|\d+\s*[.)\u3001\uff0e:\uff1a])\s*/, '')
      .trim();
    if (!line) continue;
    const tokens = line.split(/[\s,;\uff0c\uff1b\u3001]+/);
    for (const rawToken of tokens) {
      const token = rawToken.replace(/^[^A-Za-z]+/, '').replace(/[^A-Za-z]+$/, '').trim();
      if (!token) {
        invalid.push(rawToken.slice(0, MAX_HEADWORD_LENGTH + 8));
        continue;
      }
      if (!isValidHeadword(token)) {
        invalid.push(rawToken.slice(0, MAX_HEADWORD_LENGTH + 8));
        continue;
      }
      const key = normalizeHeadword(token);
      if (seen.has(key)) {
        duplicates.push(key);
        continue;
      }
      seen.add(key);
      words.push(token);
    }
  }
  return { words, duplicates, invalid };
}
