import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { DB } from '../db/client.ts';
import { config } from '../config.ts';

export interface ImportResult {
  banks: number;
  words: number;
  perBank: Array<{ slug: string; inserted: number; skipped: number }>;
}

interface ManifestBook {
  slug: string;
  title: string;
  sourceBookId?: string;
  file: string;
  wordCount?: number;
  sortOrder?: number;
  description?: string;
}

/** One row ready to be inserted into `words`. */
export interface MappedWord {
  rank: number;
  headword: string;
  normalized: string;
  phoneticUs: string | null;
  phoneticUk: string | null;
  meaningZh: string;
  pos: string | null;
  definitions: Array<{ pos?: string; zh: string; en?: string }>;
  examples: Array<{ en: string; zh: string }>;
  synonyms: Array<{ kind: 'synonym' | 'related'; pos?: string; zh?: string; words: string[] }>;
  phrases: Array<{ en: string; zh: string }>;
  memoryNote: string | null;
  audioUsParam: string | null;
  audioUkParam: string | null;
}

/** Trim, collapse runs of whitespace and return null for empty values. */
function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const cleaned = String(value).replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/**
 * Extract the value that should be passed as the Youdao `audio` query
 * parameter from `usspeech` / `ukspeech` (e.g. "bedding&type=2" -> "bedding").
 */
export function extractAudioParam(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const amp = raw.indexOf('&');
  const param = text(amp >= 0 ? raw.slice(0, amp) : raw);
  return param;
}

/** lower + trim normalization used for the unique (bank_id, normalized) key. */
export function normalizeWord(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * Map one decoded JSONL entry (the Youdao wordbook shape) into a words row.
 * Returns null when the entry is unusable (no headword).
 */
export function mapWordEntry(entry: unknown, fallbackRank: number): MappedWord | null {
  if (!isRecord(entry)) return null;
  const wordNode = isRecord(entry.content) && isRecord(entry.content.word) ? entry.content.word : null;
  const c = wordNode && isRecord(wordNode.content) ? wordNode.content : null;
  if (!c) return null;

  const rawHeadword =
    entry.headWord ?? (wordNode ? wordNode.wordHead : undefined) ?? (c.headWord as unknown);
  const headword = text(rawHeadword);
  if (!headword) return null;
  const normalized = normalizeWord(headword);
  if (!normalized) return null;

  const rawRank = Number(entry.wordRank ?? (wordNode ? wordNode.wordRank : undefined));
  const rank = Number.isFinite(rawRank) && rawRank > 0 ? Math.trunc(rawRank) : fallbackRank;

  // --- translations -> meaning_zh / pos / definitions ---
  const definitions: Array<{ pos?: string; zh: string; en?: string }> = [];
  const posList: string[] = [];
  const zhParts: string[] = [];
  for (const t of asArray(c.trans)) {
    if (!isRecord(t)) continue;
    const zh = text(t.tranCn);
    if (!zh) continue;
    const pos = text(t.pos);
    const en = text(t.tranOther);
    zhParts.push(zh);
    if (pos && !posList.includes(pos)) posList.push(pos);
    const def: { pos?: string; zh: string; en?: string } = { zh };
    if (pos) def.pos = pos;
    if (en) def.en = en;
    definitions.push(def);
  }
  const meaningZh = zhParts.join('；');
  const pos = posList.length > 0 ? posList.join('/') : null;

  // --- example sentences (max 8) ---
  const examples: Array<{ en: string; zh: string }> = [];
  const seenExamples = new Set<string>();
  const sentenceNode = isRecord(c.sentence) ? c.sentence : null;
  for (const s of asArray(sentenceNode ? sentenceNode.sentences : undefined)) {
    if (!isRecord(s)) continue;
    const en = text(s.sContent);
    if (!en) continue;
    const key = en.toLowerCase();
    if (seenExamples.has(key)) continue;
    seenExamples.add(key);
    examples.push({ en, zh: text(s.sCn) ?? '' });
    if (examples.length >= 8) break;
  }

  // --- synonyms + related words (relWord) ---
  const synonyms: MappedWord['synonyms'] = [];
  const synoNode = isRecord(c.syno) ? c.syno : null;
  for (const s of asArray(synoNode ? synoNode.synos : undefined)) {
    if (!isRecord(s)) continue;
    const words: string[] = [];
    for (const h of asArray(s.hwds)) {
      if (isRecord(h)) {
        const w = text(h.w) ?? text(h.hwd);
        if (w) words.push(w);
      } else {
        const w = text(h);
        if (w) words.push(w);
      }
    }
    const zh = text(s.tran);
    const spos = text(s.pos);
    if (words.length === 0 && !zh) continue;
    const item: MappedWord['synonyms'][number] = { kind: 'synonym', zh: zh ?? '', words };
    if (spos) item.pos = spos;
    synonyms.push(item);
  }
  const relNode = isRecord(c.relWord) ? c.relWord : null;
  for (const r of asArray(relNode ? relNode.rels : undefined)) {
    if (!isRecord(r)) continue;
    const words: string[] = [];
    for (const w of asArray(r.words)) {
      if (!isRecord(w)) continue;
      const hwd = text(w.hwd) ?? text(w.w);
      if (!hwd) continue;
      const tran = text(w.tran);
      words.push(tran ? `${hwd} ${tran}` : hwd);
    }
    if (words.length === 0) continue;
    const rpos = text(r.pos);
    const item: MappedWord['synonyms'][number] = { kind: 'related', zh: '', words };
    if (rpos) item.pos = rpos;
    synonyms.push(item);
  }

  // --- phrases ---
  const phrases: Array<{ en: string; zh: string }> = [];
  const seenPhrases = new Set<string>();
  const phraseNode = isRecord(c.phrase) ? c.phrase : null;
  for (const p of asArray(phraseNode ? phraseNode.phrases : undefined)) {
    if (!isRecord(p)) continue;
    const en = text(p.pContent);
    if (!en) continue;
    const dedupeKey = en.toLowerCase();
    if (seenPhrases.has(dedupeKey)) continue;
    seenPhrases.add(dedupeKey);
    phrases.push({ en, zh: text(p.pCn) ?? '' });
  }

  // --- memory note ---
  const remNode = isRecord(c.remMethod) ? c.remMethod : null;
  const memoryNote = text(remNode ? remNode.val : undefined);

  // --- audio params ---
  const speechParam = extractAudioParam(c.speech) ?? extractAudioParam(c.phone);
  const audioUsParam = extractAudioParam(c.usspeech) ?? speechParam;
  const audioUkParam = extractAudioParam(c.ukspeech) ?? speechParam;

  return {
    rank,
    headword,
    normalized,
    phoneticUs: text(c.usphone),
    phoneticUk: text(c.ukphone),
    meaningZh,
    pos,
    definitions,
    examples,
    synonyms,
    phrases,
    memoryNote,
    audioUsParam,
    audioUkParam,
  };
}

/** Read a source-book zip and return every JSONL record's mapped word. */
export function readWordbookZip(zipPath: string): { words: MappedWord[]; skipped: number } {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Wordbook zip not found: ${zipPath}. 本仓库不随附第三方词库；请阅读 data/source-books/README.md，从来源仓库自备对应 zip 后重试。`);
  }
  const zip = new AdmZip(zipPath);
  const entry = zip
    .getEntries()
    .find(
      (e) =>
        !e.isDirectory &&
        /\.json$/i.test(e.entryName) &&
        !e.entryName.startsWith('__MACOSX/') &&
        !path.basename(e.entryName).startsWith('.'),
    );
  if (!entry) {
    throw new Error(`No JSON data file inside wordbook zip: ${zipPath}`);
  }
  const raw = zip.readAsText(entry);
  const words: MappedWord[] = [];
  let skipped = 0;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      skipped += 1;
      continue;
    }
    const mapped = mapWordEntry(parsed, i + 1);
    if (!mapped) {
      skipped += 1;
      continue;
    }
    words.push(mapped);
  }
  return { words, skipped };
}

function readManifest(): ManifestBook[] {
  const manifestPath = path.join(config.sourceBooksDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Wordbook manifest not found: ${manifestPath}`);
  }
  const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(parsed)) throw new Error('manifest.json must contain an array');
  const books: ManifestBook[] = [];
  for (const item of parsed) {
    if (!isRecord(item)) continue;
    const slug = text(item.slug);
    const title = text(item.title);
    const file = text(item.file);
    if (!slug || !title || !file) continue;
    books.push({
      slug,
      title,
      file,
      sourceBookId: text(item.sourceBookId) ?? undefined,
      description: text(item.description) ?? '',
      sortOrder: typeof item.sortOrder === 'number' && Number.isFinite(item.sortOrder) ? item.sortOrder : books.length + 1,
      wordCount: typeof item.wordCount === 'number' ? item.wordCount : undefined,
    });
  }
  books.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  return books;
}

/**
 * Import every wordbook listed in data/source-books/manifest.json.
 *
 * - Creates/updates banks by slug (`source_book_id`, title, description, sort_order).
 * - Inserts words keeping the first occurrence of each normalized headword.
 * - Fully idempotent: a second call inserts nothing and leaves existing rows untouched.
 *
 * `words` in the result is the number of rows inserted by this call;
 * `skipped` counts duplicate/invalid lines and rows that already existed.
 */
export function importWordbooks(db: DB): ImportResult {
  const manifest = readManifest();
  const now = new Date().toISOString();

  const upsertBank = db.prepare(`
    INSERT INTO banks (slug, title, description, source_book_id, sort_order, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug) DO UPDATE SET
      title = excluded.title,
      description = excluded.description,
      source_book_id = excluded.source_book_id,
      sort_order = excluded.sort_order
  `);
  const selectBankId = db.prepare('SELECT id FROM banks WHERE slug = ?');
  const selectExisting = db.prepare('SELECT normalized FROM words WHERE bank_id = ?');
  const insertWord = db.prepare(`
    INSERT INTO words (
      bank_id, rank, headword, normalized, phonetic_us, phonetic_uk,
      meaning_zh, pos, definitions_json, examples_json, synonyms_json, phrases_json,
      memory_note, audio_us_param, audio_uk_param, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const perBank: ImportResult['perBank'] = [];
  let totalInserted = 0;
  let banksProcessed = 0;

  const run = db.transaction(() => {
    for (const book of manifest) {
      const zipPath = path.join(config.sourceBooksDir, book.file);
      const { words, skipped: parseSkipped } = readWordbookZip(zipPath);

      upsertBank.run(
        book.slug,
        book.title,
        book.description ?? '',
        book.sourceBookId ?? null,
        book.sortOrder ?? 0,
        now,
      );
      const bankRow = selectBankId.get(book.slug) as { id: number } | undefined;
      if (!bankRow) throw new Error(`Failed to create bank for slug ${book.slug}`);
      const bankId = bankRow.id;

      const seen = new Set<string>();
      for (const row of selectExisting.all(bankId) as Array<{ normalized: string }>) {
        seen.add(row.normalized);
      }

      let inserted = 0;
      let skipped = parseSkipped;
      for (const word of words) {
        if (seen.has(word.normalized)) {
          skipped += 1;
          continue;
        }
        seen.add(word.normalized);
        insertWord.run(
          bankId,
          word.rank,
          word.headword,
          word.normalized,
          word.phoneticUs,
          word.phoneticUk,
          word.meaningZh,
          word.pos,
          JSON.stringify(word.definitions),
          JSON.stringify(word.examples),
          JSON.stringify(word.synonyms),
          JSON.stringify(word.phrases),
          word.memoryNote,
          word.audioUsParam,
          word.audioUkParam,
          now,
        );
        inserted += 1;
      }

      perBank.push({ slug: book.slug, inserted, skipped });
      totalInserted += inserted;
      banksProcessed += 1;
    }
  });

  run();

  return { banks: banksProcessed, words: totalInserted, perBank };
}
