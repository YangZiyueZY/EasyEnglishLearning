// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ExampleSentence, tokenizeExample } from '../ExampleSentence';

afterEach(cleanup);

describe('tokenizeExample', () => {
  it('keeps punctuation, case and spaces while isolating English words', () => {
    const text = "Hello, World! Don't stop—it's well-known in 2026.";
    const tokens = tokenizeExample(text);
    expect(tokens.map((t) => t.text).join('')).toBe(text);
    const words = tokens.filter((t) => t.type === 'word');
    expect(words.map((t) => t.text)).toEqual(['Hello', 'World', "Don't", 'stop', "it's", 'well', 'known', 'in']);
    expect(words.map((t) => (t.type === 'word' ? t.index : -1))).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    // hyphens stay as plain text between two clickable words
    const hyphen = tokens.findIndex((t) => t.type === 'text' && t.text.includes('-'));
    expect(hyphen).toBeGreaterThan(0);
  });

  it('returns a single text token for text without English letters', () => {
    expect(tokenizeExample('123 —— ！')).toEqual([{ type: 'text', text: '123 —— ！' }]);
  });
});

describe('ExampleSentence', () => {
  it('renders clickable word buttons, keeps punctuation, and highlights the selected token', () => {
    const onClick = vi.fn();
    const { container } = render(<ExampleSentence text="Hello, world!" selectedIndex={1} onWordClick={onClick} />);
    expect(container.textContent).toBe('Hello, world!');
    const hello = screen.getByRole('button', { name: 'Hello' });
    const world = screen.getByRole('button', { name: 'world' });
    expect(hello.className).not.toContain('is-selected');
    expect(world.className).toContain('is-selected');
    expect(world.getAttribute('aria-expanded')).toBe('true');
    expect(hello.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(hello);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0][0]).toBe('Hello');
    expect(onClick.mock.calls[0][1]).toBe(0);
    expect(onClick.mock.calls[0][2]).toBe(hello);
  });
});
