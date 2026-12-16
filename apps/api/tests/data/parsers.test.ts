import { describe, expect, it } from 'vitest';
import {
  buildBaiduAudioUrl,
  buildYoudaoAudioUrl,
  cleanText,
  decodeEntities,
  parseBaiduDefinitionText,
  parseBaiduSug,
  parseIcibaHtml,
  parseYoudaoJson,
  stripHtml,
} from '../../src/providers/parsers.ts';
import { readFixtureJson, readFixtureText } from './helpers/fixtures.ts';

describe('iciba parser', () => {
  it('parses definitions, phonetics, examples and audio URLs from the apple fixture', () => {
    const html = readFixtureText('iciba-apple.html');
    const entry = parseIcibaHtml(html, 'apple');
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(entry.word).toBe('apple');
    expect(entry.phoneticUs).toBe('ˈæpl');
    expect(entry.phoneticUk).toBe('ˈæpl');
    expect(entry.definitions).toContainEqual({ pos: 'n.', zh: '苹果' });
    expect(entry.examples.length).toBeGreaterThanOrEqual(3);
    expect(entry.examples[0]).toEqual({
      en: 'Freshly baked apple pie makes a tasty dessert.',
      zh: '新烤的苹果派是很可口的饭后点心。',
    });
    expect(entry.audioUs).toContain('res.iciba.com/resource/amp3/1/');
    expect(entry.audioUk).toContain('res.iciba.com/resource/amp3/oxford/');
    expect(entry.audioTts).toContain('res-tts.iciba.com');
  });

  it('returns null for pages without a dictionary entry or without embedded data', () => {
    const missing = readFixtureText('iciba-missing.html');
    expect(parseIcibaHtml(missing, 'qzxwv')).toBeNull();
    expect(parseIcibaHtml('<html><body>no data</body></html>', 'apple')).toBeNull();
    expect(
      parseIcibaHtml('<script id="__NEXT_DATA__" type="application/json">{broken</script>', 'apple'),
    ).toBeNull();
    expect(parseIcibaHtml('', 'apple')).toBeNull();
  });
});

describe('youdao parser', () => {
  it('parses definitions, phonetics and bilingual examples from the apple fixture', () => {
    const json = readFixtureJson('youdao-apple.json');
    const entry = parseYoudaoJson(json, 'apple');
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(entry.word).toBe('apple');
    expect(entry.phoneticUs).toBe('ˈæp(ə)l');
    expect(entry.phoneticUk).toBe('ˈæp(ə)l');
    expect(entry.definitions).toEqual([
      { pos: 'n.', zh: '苹果；苹果树；苹果公司（Apple Inc.）' },
    ]);
    expect(entry.examples.length).toBe(3);
    expect(entry.examples[0]).toEqual({
      en: 'He ate the apple, stalk and all.',
      zh: '他把那个苹果吃了个干净，连梗都没剩下。',
    });
  });

  it('returns null for missing words and malformed payloads', () => {
    expect(parseYoudaoJson(readFixtureJson('youdao-missing.json'), 'qzxwv')).toBeNull();
    expect(parseYoudaoJson({}, 'apple')).toBeNull();
    expect(parseYoudaoJson(null, 'apple')).toBeNull();
    expect(parseYoudaoJson({ ec: { word: [{}] } }, 'apple')).toBeNull();
  });
});

describe('baidu parser', () => {
  it('parses the exact-match suggestion and groups glosses by part of speech', () => {
    const json = readFixtureJson('baidu-apple.json');
    const entry = parseBaiduSug(json, 'apple');
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(entry.word).toBe('apple');
    expect(entry.phoneticUs).toBeNull();
    expect(entry.phoneticUk).toBeNull();
    expect(entry.definitions).toEqual([{ pos: 'n.', zh: '苹果；苹果公司；苹果树' }]);
    expect(entry.examples).toEqual([]);
  });

  it('handles pos markers that appear mid-segment (abandon fixture)', () => {
    const json = readFixtureJson('baidu-abandon.json');
    const entry = parseBaiduSug(json, 'abandon');
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(entry.definitions).toHaveLength(2);
    expect(entry.definitions[0]).toMatchObject({ pos: 'vt.' });
    expect(entry.definitions[0].zh).toContain('放弃，抛弃');
    expect(entry.definitions[0].zh).toContain('停止进行，终止');
    expect(entry.definitions[1]).toMatchObject({ pos: 'n.' });
    expect(entry.definitions[1].zh).toContain('放任，放纵');
    expect(entry.definitions[1].zh).toContain('完全屈从于压制');
  });

  it('rejects non-matching suggestions, error payloads and plain glosses', () => {
    const json = readFixtureJson('baidu-apple.json');
    expect(parseBaiduSug(json, 'zzz-not-there')).toBeNull();
    expect(parseBaiduSug({ errno: 1, data: [{ k: 'apple', v: 'n. 苹果' }] }, 'apple')).toBeNull();
    expect(parseBaiduSug({ errno: 0, data: [] }, 'apple')).toBeNull();
    expect(parseBaiduDefinitionText('苹果')).toEqual([{ zh: '苹果' }]);
    expect(parseBaiduDefinitionText('')).toEqual([]);
    expect(parseBaiduDefinitionText('n. 苹果; 苹果树')).toEqual([{ pos: 'n.', zh: '苹果；苹果树' }]);
  });
});

describe('text helpers and audio URL builders', () => {
  it('cleans text, strips HTML and decodes entities', () => {
    expect(cleanText('  a   b  ')).toBe('a b');
    expect(cleanText('')).toBeNull();
    expect(cleanText(undefined)).toBeNull();
    expect(stripHtml('<b>apple</b> &amp; <i>pie</i>')).toBe('apple & pie');
    expect(decodeEntities('&#x82F9;&#26524; &quot;x&quot;')).toBe('苹果 "x"');
    expect(decodeEntities('A&nbsp;B')).toBe('A B');
  });

  it('builds Youdao and Baidu audio URLs', () => {
    expect(buildYoudaoAudioUrl('apple', 'us')).toBe(
      'https://dict.youdao.com/dictvoice?audio=apple&type=2',
    );
    expect(buildYoudaoAudioUrl('apple', 'uk')).toBe(
      'https://dict.youdao.com/dictvoice?audio=apple&type=1',
    );
    expect(buildYoudaoAudioUrl('take off', 'us')).toBe(
      'https://dict.youdao.com/dictvoice?audio=take%20off&type=2',
    );
    expect(buildBaiduAudioUrl('apple')).toBe(
      'https://fanyi.baidu.com/gettts?lan=en&text=apple&spd=3&source=web',
    );
  });
});
