import type {
  Accent,
  DictionaryDefinition,
  DictionaryExample,
  IcibaEntry,
  OnlineSource,
  ParsedEntry,
} from './types.ts';
import { fetchWithTimeout, readBodyBuffer, MAX_HTML_BYTES, MAX_JSON_BYTES } from './http.ts';

export const SOURCE_REFERERS: Record<OnlineSource, string> = {
  iciba: 'https://www.iciba.com/',
  baidu: 'https://fanyi.baidu.com/',
  youdao: 'https://dict.youdao.com/',
};

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Trim, collapse whitespace and return null for empty values. */
export function cleanText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const cleaned = String(value).replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()];
    return named !== undefined ? named : match;
  });
}

/** Strip HTML tags and decode common entities. */
export function stripHtml(value: unknown): string {
  if (typeof value !== 'string') return '';
  return decodeEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function normalizePosToken(pos: string | null | undefined): string | null {
  const p = cleanText(pos);
  if (!p || p === '_no_') return null;
  return p.replace(/\s*&\s*/g, ' & ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Iciba (https://www.iciba.com/word?w=...)
// ---------------------------------------------------------------------------

function extractNextData(html: string): Record<string, any> | null {
  const match = html.match(/<script[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (!match) return null;
  try {
    const parsed: unknown = JSON.parse(match[1]);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Parse the server-rendered iciba word page. The page embeds
 * `__NEXT_DATA__.props.pageProps.initialReduxState.word.wordInfo`
 * (baesInfo.symbols for phonetics/definitions/audio, bidec for rich
 * definitions/examples). Returns null when the page has no dictionary entry.
 */
export function parseIcibaHtml(html: string, requestedWord?: string): IcibaEntry | null {
  if (typeof html !== 'string' || html.length === 0) return null;
  const data = extractNextData(html);
  if (!data) return null;
  const pageProps = isRecord(data.props) && isRecord(data.props.pageProps) ? data.props.pageProps : null;
  const redux =
    pageProps && isRecord(pageProps.initialReduxState) ? pageProps.initialReduxState : null;
  const wordState = redux && isRecord(redux.word) ? redux.word : null;
  const wordInfo =
    wordState && isRecord(wordState.wordInfo)
      ? wordState.wordInfo
      : pageProps && isRecord(pageProps.wordInfo)
        ? pageProps.wordInfo
        : null;
  if (!wordInfo) return null;

  const baesInfo = isRecord(wordInfo.baesInfo) ? wordInfo.baesInfo : null;
  const symbols = baesInfo ? asArray(baesInfo.symbols) : [];
  const primary = symbols.find((s): s is Record<string, any> => isRecord(s)) ?? null;
  const bidec = isRecord(wordInfo.bidec) ? wordInfo.bidec : null;

  const definitions: DictionaryDefinition[] = [];
  const seenDefs = new Set<string>();
  const addDefinition = (posRaw: unknown, zhRaw: unknown): void => {
    const zh = cleanText(stripHtml(zhRaw));
    if (!zh) return;
    const pos = normalizePosToken(typeof posRaw === 'string' ? posRaw : null);
    const key = `${pos ?? ''}|${zh}`;
    if (seenDefs.has(key)) return;
    seenDefs.add(key);
    const def: DictionaryDefinition = { zh };
    if (pos) def.pos = pos;
    definitions.push(def);
  };

  if (primary) {
    for (const part of asArray(primary.parts)) {
      if (!isRecord(part)) continue;
      const means = Array.isArray(part.means)
        ? part.means
        : part.means === undefined || part.means === null
          ? []
          : [part.means];
      for (const mean of means) {
        if (isRecord(mean)) addDefinition(part.part, mean.word_mean ?? mean.mean ?? '');
        else addDefinition(part.part, mean);
      }
    }
  }
  if (definitions.length === 0 && bidec) {
    for (const part of asArray(bidec.parts)) {
      if (!isRecord(part)) continue;
      for (const mean of asArray(part.means)) {
        if (isRecord(mean)) addDefinition(part.part_name, mean.word_mean);
      }
    }
  }
  if (!primary && definitions.length === 0) return null;

  const examples: DictionaryExample[] = [];
  const seenExamples = new Set<string>();
  const addExample = (enRaw: unknown, zhRaw: unknown): void => {
    if (examples.length >= 8) return;
    const en = cleanText(stripHtml(enRaw));
    if (!en) return;
    const key = en.toLowerCase();
    if (seenExamples.has(key)) return;
    seenExamples.add(key);
    const zh = cleanText(stripHtml(zhRaw));
    examples.push(zh ? { en, zh } : { en });
  };

  if (bidec) {
    for (const part of asArray(bidec.parts)) {
      if (!isRecord(part)) continue;
      for (const mean of asArray(part.means)) {
        if (!isRecord(mean)) continue;
        for (const s of asArray(mean.sentences)) {
          if (isRecord(s)) addExample(s.en, s.cn);
        }
      }
    }
  }
  if (examples.length === 0) {
    for (const group of asArray(wordInfo.new_sentence)) {
      if (!isRecord(group)) continue;
      for (const s of asArray(group.sentences)) {
        if (isRecord(s)) addExample(s.en, s.cn);
      }
    }
  }

  const phoneticUs = primary ? cleanText(primary.ph_am) : null;
  const phoneticUk = primary ? cleanText(primary.ph_en) : null;
  const audioUs = primary
    ? cleanText(primary.ph_am_mp3) ??
      cleanText(primary.ph_am_mp3_bk) ??
      cleanText(primary.ph_tts_mp3)
    : null;
  const audioUk = primary
    ? cleanText(primary.ph_en_mp3) ??
      cleanText(primary.ph_en_mp3_bk) ??
      cleanText(primary.ph_tts_mp3)
    : null;
  const audioTts = primary
    ? cleanText(primary.ph_tts_mp3) ?? cleanText(primary.ph_tts_mp3_bk)
    : null;

  const word =
    cleanText(baesInfo ? baesInfo.word_name : null) ??
    cleanText(wordInfo.word_name) ??
    cleanText(requestedWord) ??
    '';

  return {
    word,
    phoneticUs,
    phoneticUk,
    definitions,
    examples,
    audioUs,
    audioUk,
    audioTts,
  };
}

// ---------------------------------------------------------------------------
// Youdao (https://dict.youdao.com/jsonapi?q=...)
// ---------------------------------------------------------------------------

export function parseYoudaoJson(json: unknown, requestedWord?: string): ParsedEntry | null {
  if (!isRecord(json)) return null;
  const ec = isRecord(json.ec) ? json.ec : null;
  if (!ec) return null;
  const ecWord = asArray(ec.word).find((w): w is Record<string, any> => isRecord(w)) ?? null;
  if (!ecWord) return null;

  const definitions: DictionaryDefinition[] = [];
  const seenDefs = new Set<string>();
  for (const trs of asArray(ecWord.trs)) {
    if (!isRecord(trs)) continue;
    for (const tr of asArray(trs.tr)) {
      if (!isRecord(tr)) continue;
      const l = isRecord(tr.l) ? tr.l : null;
      if (!l) continue;
      const items = Array.isArray(l.i) ? l.i : l.i === undefined || l.i === null ? [] : [l.i];
      for (const rawItem of items) {
        const raw = cleanText(stripHtml(rawItem));
        if (!raw) continue;
        let pos: string | null = null;
        let zh = raw;
        const match = raw.match(/^([a-zA-Z]{1,6}\.(?:\s*&\s*[a-zA-Z]{1,6}\.)*)\s*(.+)$/);
        if (match) {
          pos = normalizePosToken(match[1]);
          zh = match[2].trim();
        }
        if (!zh) continue;
        const key = `${pos ?? ''}|${zh}`;
        if (seenDefs.has(key)) continue;
        seenDefs.add(key);
        const def: DictionaryDefinition = { zh };
        if (pos) def.pos = pos;
        definitions.push(def);
      }
    }
  }
  if (definitions.length === 0) return null;

  const examples: DictionaryExample[] = [];
  const seenExamples = new Set<string>();
  const addExample = (enRaw: unknown, zhRaw?: unknown): void => {
    if (examples.length >= 8) return;
    const en = cleanText(stripHtml(enRaw));
    if (!en) return;
    const key = en.toLowerCase();
    if (seenExamples.has(key)) return;
    seenExamples.add(key);
    const zh = cleanText(stripHtml(zhRaw));
    examples.push(zh ? { en, zh } : { en });
  };

  const bilingual = isRecord(json.blng_sents_part) ? json.blng_sents_part : null;
  for (const pair of asArray(bilingual ? bilingual['sentence-pair'] : undefined)) {
    if (!isRecord(pair)) continue;
    addExample(pair.sentence, pair['sentence-translation']);
  }
  if (examples.length === 0) {
    const auth = isRecord(json.auth_sents_part) ? json.auth_sents_part : null;
    for (const sent of asArray(auth ? auth.sent : undefined)) {
      if (isRecord(sent)) addExample(sent.foreign);
    }
  }

  const simple = isRecord(json.simple) ? json.simple : null;
  const simpleWord = simple
    ? asArray(simple.word).find((w): w is Record<string, any> => isRecord(w)) ?? null
    : null;

  const phoneticUs = cleanText(ecWord.usphone) ?? cleanText(simpleWord ? simpleWord.usphone : null);
  const phoneticUk = cleanText(ecWord.ukphone) ?? cleanText(simpleWord ? simpleWord.ukphone : null);

  const returnPhrase = isRecord(ecWord['return-phrase']) ? ecWord['return-phrase'] : null;
  let phrase: string | null = null;
  if (returnPhrase && isRecord(returnPhrase.l)) {
    const i = returnPhrase.l.i;
    if (typeof i === 'string') phrase = cleanText(i);
    else if (Array.isArray(i) && typeof i[0] === 'string') phrase = cleanText(i[0]);
  }
  const word = phrase ?? cleanText(json.input) ?? cleanText(requestedWord) ?? '';

  return { word, phoneticUs, phoneticUk, definitions, examples };
}

// ---------------------------------------------------------------------------
// Baidu (https://fanyi.baidu.com/sug?kw=...)
// ---------------------------------------------------------------------------

const BAIDU_POS_MARKER =
  /(^|[\s,，;；])((?:n|v|vt|vi|adj|adv|prep|conj|pron|num|art|int|interj|aux|abbr|det|pl|modal|phr|a|ad|pref|suf)\.(?:\s*&\s*(?:n|v|vt|vi|adj|adv|prep|conj|pron|num|art|int|interj|aux|abbr|det|pl|modal|phr|a|ad|pref|suf)\.)*)\s+/gi;

/**
 * Turn Baidu's "vt. 放弃，抛弃; 离弃，丢弃 n. 放任，放纵" gloss string into
 * definitions grouped by part of speech.
 */
export function parseBaiduDefinitionText(input: string): DictionaryDefinition[] {
  const text = cleanText(input);
  if (!text) return [];
  const marked = text.replace(
    BAIDU_POS_MARKER,
    (_full: string, sep: string, pos: string) => `${sep}\u0001${pos.trim()}\u0002`,
  );
  const markerRe = /\u0001([^\u0002]+)\u0002/g;
  const groups: Array<{ pos: string | null; zh: string[] }> = [];
  const pushText = (raw: string): void => {
    const t = cleanText(raw);
    if (!t) return;
    if (groups.length === 0) groups.push({ pos: null, zh: [t] });
    else groups[groups.length - 1].zh.push(t);
  };
  for (const rawChunk of marked.split(/[;；]/)) {
    const chunk = rawChunk.trim();
    if (!chunk) continue;
    const markers = [...chunk.matchAll(markerRe)];
    if (markers.length === 0) {
      pushText(chunk);
      continue;
    }
    const firstIndex = markers[0].index ?? 0;
    pushText(chunk.slice(0, firstIndex));
    for (let i = 0; i < markers.length; i += 1) {
      const marker = markers[i];
      const pos = normalizePosToken(marker[1]);
      const start = (marker.index ?? 0) + marker[0].length;
      const end = i + 1 < markers.length ? (markers[i + 1].index ?? chunk.length) : chunk.length;
      const t = cleanText(chunk.slice(start, end));
      groups.push({ pos, zh: t ? [t] : [] });
    }
  }
  const definitions: DictionaryDefinition[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    const zh = cleanText(group.zh.join('；'));
    if (!zh) continue;
    const key = `${group.pos ?? ''}|${zh}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const def: DictionaryDefinition = { zh };
    if (group.pos) def.pos = group.pos;
    definitions.push(def);
  }
  return definitions;
}

export function parseBaiduSug(json: unknown, word: string): ParsedEntry | null {
  if (!isRecord(json)) return null;
  if (json.errno !== undefined && Number(json.errno) !== 0) return null;
  const data = asArray(json.data).filter((d): d is Record<string, any> => isRecord(d));
  if (data.length === 0) return null;
  const raw = (word ?? '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const exact =
    data.find((d) => cleanText(d.k) === raw) ??
    data.find((d) => cleanText(d.k)?.toLowerCase() === lower);
  if (!exact) return null;
  const value = cleanText(exact.v);
  if (!value) return null;
  const definitions = parseBaiduDefinitionText(value);
  if (definitions.length === 0) return null;
  return {
    word: cleanText(exact.k) ?? raw,
    phoneticUs: null,
    phoneticUk: null,
    definitions,
    examples: [],
  };
}

// ---------------------------------------------------------------------------
// Network fetchers (server-side only; all requests are bounded by timeout)
// ---------------------------------------------------------------------------

export async function fetchIcibaEntry(word: string): Promise<IcibaEntry | null> {
  const res = await fetchWithTimeout(`https://www.iciba.com/word?w=${encodeURIComponent(word)}`, {
    headers: {
      Referer: SOURCE_REFERERS.iciba,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });
  if (!res.ok) return null;
  const html = (await readBodyBuffer(res, MAX_HTML_BYTES)).toString('utf8').replace(/^\uFEFF/, '');
  return parseIcibaHtml(html, word);
}

export async function fetchYoudaoEntry(word: string): Promise<ParsedEntry | null> {
  const res = await fetchWithTimeout(
    `https://dict.youdao.com/jsonapi?q=${encodeURIComponent(word)}`,
    {
      headers: {
        Referer: SOURCE_REFERERS.youdao,
        Accept: 'application/json,text/plain,*/*',
      },
    },
  );
  if (!res.ok) return null;
  const raw = (await readBodyBuffer(res, MAX_JSON_BYTES)).toString('utf8').replace(/^\uFEFF/, '');
  const json: unknown = JSON.parse(raw);
  return parseYoudaoJson(json, word);
}

export async function fetchBaiduEntry(word: string): Promise<ParsedEntry | null> {
  const res = await fetchWithTimeout(
    `https://fanyi.baidu.com/sug?kw=${encodeURIComponent(word)}`,
    {
      headers: {
        Referer: SOURCE_REFERERS.baidu,
        Accept: 'application/json,text/plain,*/*',
      },
    },
  );
  if (!res.ok) return null;
  const raw = (await readBodyBuffer(res, MAX_JSON_BYTES)).toString('utf8').replace(/^\uFEFF/, '');
  const json: unknown = JSON.parse(raw);
  return parseBaiduSug(json, word);
}

export function buildYoudaoAudioUrl(param: string, accent: Accent): string {
  const type = accent === 'uk' ? 1 : 2;
  return `https://dict.youdao.com/dictvoice?audio=${encodeURIComponent(param)}&type=${type}`;
}

export function buildBaiduAudioUrl(word: string): string {
  return `https://fanyi.baidu.com/gettts?lan=en&text=${encodeURIComponent(word)}&spd=3&source=web`;
}
