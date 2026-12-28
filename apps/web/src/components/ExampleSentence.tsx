import { useMemo } from 'react';

export interface ExampleWordToken { type: 'word'; text: string; index: number }
export interface ExampleTextToken { type: 'text'; text: string }
export type ExampleToken = ExampleWordToken | ExampleTextToken;

// Latin letters, with apostrophes kept inside contractions (don't, it's). Hyphens split into
// separate clickable words while the hyphen itself stays in the plain-text token.
const WORD_RE = /[A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]+(?:['\u2019][A-Za-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u00FF]+)*/g;

/** Split an English example into clickable word tokens and untouched punctuation/space tokens. */
export function tokenizeExample(text: string): ExampleToken[] {
  const tokens: ExampleToken[] = [];
  let lastIndex = 0;
  let wordIndex = 0;
  const re = new RegExp(WORD_RE.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    if (start > lastIndex) tokens.push({ type: 'text', text: text.slice(lastIndex, start) });
    tokens.push({ type: 'word', text: match[0], index: wordIndex++ });
    lastIndex = start + match[0].length;
  }
  if (lastIndex < text.length) tokens.push({ type: 'text', text: text.slice(lastIndex) });
  return tokens;
}

export type ExampleWordClick = (word: string, tokenIndex: number, anchor: HTMLButtonElement) => void;

export function ExampleSentence({
  text, selectedIndex = null, onWordClick, className = '',
}: {
  text: string;
  /** Index of the highlighted word token, in tokenizer order. */
  selectedIndex?: number | null;
  onWordClick: ExampleWordClick;
  className?: string;
}) {
  const tokens = useMemo(() => tokenizeExample(text), [text]);
  return (
    <span className={`example-sentence ${className}`.trim()}>
      {tokens.map((token, i) => token.type === 'text' ? (
        <span key={i}>{token.text}</span>
      ) : (
        <button
          key={i}
          type="button"
          className={`example-word${selectedIndex === token.index ? ' is-selected' : ''}`}
          data-lookup-word={token.text}
          aria-haspopup="dialog"
          aria-expanded={selectedIndex === token.index}
          onClick={(e) => onWordClick(token.text, token.index, e.currentTarget)}
        >
          {token.text}
        </button>
      ))}
    </span>
  );
}
