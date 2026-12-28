import {
  AI_STUDY_OPTION_COUNT,
  AI_STUDY_QUESTION_COUNT,
  addDays,
  buildAiStudyPrompt,
} from '@easily/shared';
import type { DB } from '../db/client.ts';
import { AppError, appError } from '../lib/errors.ts';
import { mapWord, type BankRow, type UserRow } from '../lib/rows.ts';
import type { AiStudyContent, AiStudyQuestion, AiStudySaved, AiStudySnapshot, AiStudySource } from '../lib/api-types.ts';
import { todayFor } from '../lib/time.ts';
import { getAccessibleBank } from './bankAccess.ts';
import { isAiProviderId, resolveUsableAiSettings } from './aiSettings.ts';
import { requestAiText, type AiTextDeps } from './aiText.ts';

/** 64KB request cap for raw AI text; the stored content itself is far smaller. */
export const AI_STUDY_BODY_LIMIT = 64 * 1024;
export const AI_STUDY_RAW_TEXT_MAX_CHARS = 60_000;
export const AI_STUDY_PASSAGE_MAX_CHARS = 20_000;
export const AI_STUDY_QUESTION_MAX_CHARS = 1_000;
export const AI_STUDY_OPTION_MAX_CHARS = 1_000;
export const AI_STUDY_EXPLANATION_MAX_CHARS = 4_000;
export const AI_STUDY_MODEL_MAX_CHARS = 200;
/** Upper bound of today's unknown words selected for an AI study prompt/snapshot. */
export const AI_STUDY_DAILY_WORD_LIMIT = 300;
/** One automatic retry after the first failed model call or invalid model output. */
export const AI_STUDY_MAX_ATTEMPTS = 2;

const NO_STUDY_WORDS_MESSAGE = '今天还没有筛出不认识的单词，请先完成今天的筛词';

const tzOffsetFormatters = new Map<string, Intl.DateTimeFormat>();

function getTzOffsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = tzOffsetFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    tzOffsetFormatters.set(timeZone, formatter);
  }
  return formatter;
}

function timeZoneOffsetMs(atMs: number, timeZone: string): number {
  const parts: Record<string, number> = {};
  for (const part of getTzOffsetFormatter(timeZone).formatToParts(new Date(atMs))) {
    if (
      part.type === 'year' || part.type === 'month' || part.type === 'day'
      || part.type === 'hour' || part.type === 'minute' || part.type === 'second'
    ) {
      parts[part.type] = Number(part.value);
    }
  }
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour === 24 ? 0 : parts.hour!, parts.minute!, parts.second!);
  return asUtc - Math.floor(atMs / 1000) * 1000;
}

/** UTC instant (ms) of local midnight 00:00:00 on localDate in timeZone (DST-safe via iterative offset refinement). */
function localMidnightUtcMs(localDate: string, timeZone: string): number {
  const [year, month, day] = localDate.split('-').map(Number);
  const guessUtc = Date.UTC(year!, month! - 1, day!, 0, 0, 0);
  let start = guessUtc - timeZoneOffsetMs(guessUtc, timeZone);
  for (let i = 0; i < 4; i += 1) {
    const next = guessUtc - timeZoneOffsetMs(start, timeZone);
    if (next === start) break;
    start = next;
  }
  return start;
}

/** Half-open UTC ISO window [start, end) covering the civil day localDate in timeZone. */
export function localDayUtcWindow(localDate: string, timeZone: string): { startIso: string; endIso: string } {
  const startMs = localMidnightUtcMs(localDate, timeZone);
  const endMs = localMidnightUtcMs(addDays(localDate, 1), timeZone);
  return { startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString() };
}

interface StudyWordRow {
  id: number;
  headword: string;
  phonetic_us: string | null;
  phonetic_uk: string | null;
  meaning_zh: string;
  pos: string | null;
  step_created_at: string;
}

export type AiStudyWord = Omit<StudyWordRow, 'step_created_at'>;

interface AiStudyDailyRow {
  user_id: number;
  bank_id: number;
  local_date: string;
  word_ids_json: string;
  content_json: string;
  source: AiStudySource;
  provider_id: string | null;
  model: string | null;
  generated_at: string;
  updated_at: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalidOutput(): AppError {
  return appError(422, 'AI_STUDY_INVALID_OUTPUT', 'AI 生成的短文或题目不符合要求，请重试');
}

/**
 * Target words for today's AI study: words screened as unknown today (account timezone),
 * still active in the current bank, whose user_words status is not known, in screening order.
 * A word counts on the local day its screening step was made, even if the learn session
 * itself was opened on an earlier day.
 */
export function getTodayStudyWords(
  db: DB, userId: number, bankId: number, today: string, timezone: string,
): AiStudyWord[] {
  const { startIso, endIso } = localDayUtcWindow(today, timezone);
  const rows = db.prepare(
    `SELECT id, headword, phonetic_us, phonetic_uk, meaning_zh, pos
     FROM (
       SELECT w.id AS id, w.headword AS headword, w.phonetic_us AS phonetic_us, w.phonetic_uk AS phonetic_uk,
              w.meaning_zh AS meaning_zh, w.pos AS pos,
              fs.created_at AS step_created_at, fs.id AS step_id,
              ROW_NUMBER() OVER (PARTITION BY w.id ORDER BY fs.created_at ASC, fs.id ASC) AS rn
       FROM session_filter_steps fs
       JOIN study_sessions s ON s.id = fs.session_id
       JOIN words w ON w.id = fs.word_id AND w.bank_id = s.bank_id
       JOIN user_words uw ON uw.user_id = s.user_id AND uw.word_id = fs.word_id AND uw.bank_id = s.bank_id
       WHERE s.user_id = ? AND s.bank_id = ? AND s.kind = 'learn'
         AND fs.decision = 'unknown' AND fs.undone_at IS NULL
         AND fs.created_at >= ? AND fs.created_at < ?
         AND uw.status IN ('to_learn', 'learning', 'learned')
     ) ranked
     WHERE rn = 1
     ORDER BY step_created_at ASC, step_id ASC
     LIMIT ?`,
  ).all(userId, bankId, startIso, endIso, AI_STUDY_DAILY_WORD_LIMIT) as Omit<StudyWordRow, 'step_created_at'>[];

  return rows.map((row) => ({
    id: row.id,
    headword: row.headword,
    phonetic_us: row.phonetic_us,
    phonetic_uk: row.phonetic_uk,
    meaning_zh: row.meaning_zh,
    pos: row.pos,
  }));
}

function parseStoredContent(json: string): AiStudyContent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.passage !== 'string' || !Array.isArray(parsed.questions)) return null;
  const questions: AiStudyQuestion[] = [];
  for (const entry of parsed.questions) {
    if (!isRecord(entry)) return null;
    if (typeof entry.question !== 'string' || !Array.isArray(entry.options) || typeof entry.explanation !== 'string') return null;
    if (typeof entry.answerIndex !== 'number' || !Number.isInteger(entry.answerIndex)) return null;
    const options: string[] = [];
    for (const option of entry.options) {
      if (typeof option !== 'string') return null;
      options.push(option);
    }
    questions.push({
      question: entry.question,
      options,
      answerIndex: entry.answerIndex,
      explanation: entry.explanation,
    });
  }
  return { passage: parsed.passage, questions };
}

function parseStoredWordIds(json: string): number[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is number => typeof value === 'number' && Number.isInteger(value));
  } catch {
    return [];
  }
}

/** Saved record for the day, or null when absent/unreadable. Saved content is returned as stored. */
export function readSavedAiStudy(db: DB, userId: number, bankId: number, localDate: string): AiStudySaved | null {
  const row = db.prepare(
    'SELECT * FROM ai_study_daily WHERE user_id = ? AND bank_id = ? AND local_date = ?',
  ).get(userId, bankId, localDate) as AiStudyDailyRow | undefined;
  if (!row) return null;
  const content = parseStoredContent(row.content_json);
  if (!content) return null;
  return {
    content,
    wordIds: parseStoredWordIds(row.word_ids_json),
    source: row.source === 'site' ? 'site' : 'local',
    providerId: row.provider_id,
    model: row.model,
    generatedAt: row.generated_at,
  };
}

function buildAiStudySnapshot(
  db: DB, user: UserRow, bank: BankRow, today: string, words: readonly AiStudyWord[],
): AiStudySnapshot {
  return {
    bankId: bank.id,
    bankTitle: bank.title,
    date: today,
    words: words.map((word) => mapWord(word)),
    saved: readSavedAiStudy(db, user.id, bank.id, today),
  };
}

export function getAiStudySnapshot(db: DB, user: UserRow, bankId: number, now: Date): AiStudySnapshot {
  const bank = getAccessibleBank(db, user.id, bankId);
  const today = todayFor(user.timezone, now);
  const words = getTodayStudyWords(db, user.id, bank.id, today, user.timezone);
  return buildAiStudySnapshot(db, user, bank, today, words);
}

function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Accept bare JSON, a fenced code block, or a JSON object surrounded by brief commentary. */
function extractAiStudyObject(rawText: string): Record<string, unknown> {
  const text = rawText.replace(/^\uFEFF/, '').trim();
  if (!text) throw invalidOutput();
  const fence = /```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)```/.exec(text);
  const candidate = fence && fence[1] !== undefined ? fence[1].trim() : text;
  if (!candidate) throw invalidOutput();
  const direct = tryParseJsonObject(candidate);
  if (direct) return direct;
  // Tolerate brief commentary around a JSON object, but never turn a root array into an object.
  if (!candidate.startsWith('[')) {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      const wrapped = tryParseJsonObject(candidate.slice(start, end + 1));
      if (wrapped) return wrapped;
    }
  }
  throw invalidOutput();
}

function validateAiStudyObject(obj: Record<string, unknown>): AiStudyContent {
  if (typeof obj.passage !== 'string') throw invalidOutput();
  const passage = obj.passage.trim();
  if (!passage || passage.length > AI_STUDY_PASSAGE_MAX_CHARS) throw invalidOutput();
  if (!Array.isArray(obj.questions) || obj.questions.length !== AI_STUDY_QUESTION_COUNT) throw invalidOutput();
  const questions: AiStudyQuestion[] = [];
  for (const raw of obj.questions) {
    if (!isRecord(raw)) throw invalidOutput();
    if (typeof raw.question !== 'string') throw invalidOutput();
    const question = raw.question.trim();
    if (!question || question.length > AI_STUDY_QUESTION_MAX_CHARS) throw invalidOutput();
    if (!Array.isArray(raw.options) || raw.options.length !== AI_STUDY_OPTION_COUNT) throw invalidOutput();
    const options: string[] = [];
    for (const rawOption of raw.options) {
      if (typeof rawOption !== 'string') throw invalidOutput();
      const option = rawOption.trim();
      if (!option || option.length > AI_STUDY_OPTION_MAX_CHARS) throw invalidOutput();
      options.push(option);
    }
    const answerIndex = raw.answerIndex;
    if (
      typeof answerIndex !== 'number' || !Number.isInteger(answerIndex)
      || answerIndex < 0 || answerIndex >= AI_STUDY_OPTION_COUNT
    ) throw invalidOutput();
    if (typeof raw.explanation !== 'string') throw invalidOutput();
    const explanation = raw.explanation.trim();
    if (explanation.length > AI_STUDY_EXPLANATION_MAX_CHARS) throw invalidOutput();
    questions.push({ question, options, answerIndex, explanation });
  }
  return { passage, questions };
}

/** Parse and structurally validate model/local AI output. Throws AI_STUDY_INVALID_OUTPUT (422). */
export function parseAiStudyRawText(rawText: string): AiStudyContent {
  return validateAiStudyObject(extractAiStudyObject(rawText));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whole-word, case-insensitive check; an inflected or partial form does not count. */
export function passageContainsHeadword(passage: string, headword: string): boolean {
  const word = headword.trim();
  if (!word) return false;
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(word)}(?![\\p{L}\\p{N}_])`, 'iu');
  return pattern.test(passage);
}

function validateTargetCoverage(content: AiStudyContent, targets: readonly AiStudyWord[]): void {
  const checked = new Set<string>();
  for (const target of targets) {
    const key = target.headword.trim().toLowerCase();
    if (checked.has(key)) continue;
    checked.add(key);
    if (!passageContainsHeadword(content.passage, target.headword)) throw invalidOutput();
  }
}

interface WriteAiStudyArgs {
  userId: number;
  bankId: number;
  localDate: string;
  wordIds: number[];
  content: AiStudyContent;
  source: AiStudySource;
  providerId: string | null;
  model: string | null;
  nowIso: string;
}

/** Same-day save/regenerate replaces the record and refreshes generated_at/updated_at. */
function writeAiStudyDaily(db: DB, args: WriteAiStudyArgs): void {
  db.prepare(
    `INSERT INTO ai_study_daily
       (user_id, bank_id, local_date, word_ids_json, content_json, source, provider_id, model, generated_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, bank_id, local_date) DO UPDATE SET
       word_ids_json = excluded.word_ids_json,
       content_json = excluded.content_json,
       source = excluded.source,
       provider_id = excluded.provider_id,
       model = excluded.model,
       generated_at = excluded.generated_at,
       updated_at = excluded.updated_at`,
  ).run(
    args.userId,
    args.bankId,
    args.localDate,
    JSON.stringify(args.wordIds),
    JSON.stringify(args.content),
    args.source,
    args.providerId,
    args.model,
    args.nowIso,
    args.nowIso,
  );
}

export interface SaveLocalAiStudyInput {
  bankId: number;
  rawText: string;
  providerId: string;
  model?: string;
}

/** Save text produced by the user's local AI after parsing and validating it against today's words. */
export function saveLocalAiStudy(db: DB, user: UserRow, input: SaveLocalAiStudyInput, now: Date): AiStudySnapshot {
  if (!isAiProviderId(input.providerId)) throw appError(400, 'VALIDATION_ERROR', '不支持的 AI 提供商');
  const modelRaw = (input.model ?? '').trim();
  if (modelRaw.length > AI_STUDY_MODEL_MAX_CHARS) {
    throw appError(400, 'VALIDATION_ERROR', `模型名称最多 ${AI_STUDY_MODEL_MAX_CHARS} 个字符`);
  }
  if (typeof input.rawText !== 'string') throw appError(400, 'VALIDATION_ERROR', 'rawText 不能为空');
  if (input.rawText.length > AI_STUDY_RAW_TEXT_MAX_CHARS) {
    throw appError(400, 'VALIDATION_ERROR', `rawText 最多 ${AI_STUDY_RAW_TEXT_MAX_CHARS} 个字符`);
  }

  const bank = getAccessibleBank(db, user.id, input.bankId);
  const today = todayFor(user.timezone, now);
  const words = getTodayStudyWords(db, user.id, bank.id, today, user.timezone);
  if (words.length === 0) throw appError(409, 'NO_STUDY_WORDS', NO_STUDY_WORDS_MESSAGE);

  const content = parseAiStudyRawText(input.rawText);
  validateTargetCoverage(content, words);

  writeAiStudyDaily(db, {
    userId: user.id,
    bankId: bank.id,
    localDate: today,
    wordIds: words.map((word) => word.id),
    content,
    source: 'local',
    providerId: input.providerId,
    model: modelRaw || null,
    nowIso: now.toISOString(),
  });
  return buildAiStudySnapshot(db, user, bank, today, words);
}

/**
 * Generate via the admin site-default AI (independent of the image feature switch),
 * retrying once on upstream/format failure. The stored prompt uses only today's target words.
 */
export async function generateSiteAiStudy(
  db: DB, user: UserRow, bankId: number, now: Date, deps: AiTextDeps = {},
): Promise<AiStudySnapshot> {
  const bank = getAccessibleBank(db, user.id, bankId);
  const today = todayFor(user.timezone, now);
  const words = getTodayStudyWords(db, user.id, bank.id, today, user.timezone);
  if (words.length === 0) throw appError(409, 'NO_STUDY_WORDS', NO_STUDY_WORDS_MESSAGE);

  const nowIso = now.toISOString();
  // true here intentionally bypasses the AI-image feature flag: AI 助学 uses the same
  // admin default only when it is enabled and completely configured.
  const settings = resolveUsableAiSettings(db, nowIso, true);
  if (!settings) throw appError(409, 'AI_DEFAULT_NOT_CONFIGURED');

  const prompt = buildAiStudyPrompt(words.map((word) => ({ headword: word.headword, meaningZh: word.meaning_zh })));
  let content: AiStudyContent | null = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt < AI_STUDY_MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await requestAiText({ settings, prompt }, deps);
      const parsed = parseAiStudyRawText(result.text);
      validateTargetCoverage(parsed, words);
      content = parsed;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!content) {
    if (lastError instanceof AppError) throw lastError;
    throw appError(502, 'AI_UPSTREAM_FAILED');
  }

  writeAiStudyDaily(db, {
    userId: user.id,
    bankId: bank.id,
    localDate: today,
    wordIds: words.map((word) => word.id),
    content,
    source: 'site',
    providerId: settings.providerId,
    model: settings.model,
    nowIso,
  });
  return buildAiStudySnapshot(db, user, bank, today, words);
}
