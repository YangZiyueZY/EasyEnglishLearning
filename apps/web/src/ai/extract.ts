import { isValidHeadword, normalizeHeadword } from '@easily/shared';
import { getActiveRuntime } from './config';
import { AiError } from './errors';
import type { PreparedImage } from './image';
import { requestVision } from './providers';
import type { AiConfig, ProviderId } from './types';

export const MAX_EXTRACTED_WORDS = 2000;
const MAX_REJECTED = 100;

export const EXTRACTION_PROMPT = [
  '你是一个英语单词识别助手。请仔细查看图片，找出图片中出现的所有英文单词（印刷体、手写、标签、书页、屏幕文字都可以）。',
  '要求：',
  '1. 只提取英文单词，不要提取中文、数字、音标、标点或整句。',
  '2. 每个单词必须是单个英文单词（可包含词内撇号或连字符，例如 don\'t、well-known）；遇到短语请拆成单个单词，但不要输出词组。',
  '3. 统一转为小写，去掉重复词。',
  '4. 只返回一个 JSON 对象，格式为 {"words": ["apple", "banana"]}。',
  '5. 不要输出任何解释、Markdown 代码块、编号或额外文字。',
].join('\n');

export function buildExtractionPrompt(): string {
  return EXTRACTION_PROMPT;
}

export interface ExtractedWords {
  /** 清洗、过滤、去重后的英文单词（小写，按出现顺序）。 */
  words: string[];
  /** 被过滤的非单词内容（最多保留 100 条，仅用于提示）。 */
  rejected: string[];
  /** 有效单词超过上限被截断。 */
  truncated: boolean;
}

const LIST_MARKER = /^\s*(?:\d+\s*[.)、:：]|[-*•·]+)\s*/;
const EDGE_NOISE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const LIST_SPLIT = /[,;，；、\n\r\t]+/;

function splitListString(value: string): string[] {
  return value
    .split(LIST_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

export interface CleanTokenResult {
  word?: string;
  rejected?: string;
}

/** 清洗单个候选：去掉列表标记和边缘标点；保留词内撇号/连字符；拒绝短语与非法字符。 */
export function cleanWordToken(raw: unknown): CleanTokenResult {
  if (typeof raw !== 'string') {
    if (raw === null || raw === undefined) return {};
    return { rejected: String(raw).slice(0, 80) };
  }
  const original = raw.trim();
  if (!original) return {};
  const withoutMarker = original.replace(LIST_MARKER, '').trim();
  if (!withoutMarker) return {};
  const stripped = withoutMarker.replace(EDGE_NOISE, '');
  if (!stripped) return { rejected: original.slice(0, 80) };
  if (/\s/.test(stripped)) return { rejected: original.slice(0, 80) };
  if (!isValidHeadword(stripped)) return { rejected: original.slice(0, 80) };
  return { word: normalizeHeadword(stripped) };
}

function safeJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** 扫描出从 start 开始、字符串感知的配对括号位置；失败返回 -1。 */
function findMatchingBracket(text: string, start: number): number {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === '}' || ch === ']') {
      const expected = stack.pop();
      if (expected !== ch) return -1;
      if (stack.length === 0) return i;
    }
  }
  return -1;
}

function parseFirstBalanced(text: string): unknown | undefined {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const end = findMatchingBracket(text, i);
    if (end === -1) continue;
    const parsed = safeJsonParse(text.slice(i, end + 1));
    if (parsed.ok) return parsed.value;
  }
  return undefined;
}

const FENCE_RE = /[\u0060]{3}[a-zA-Z0-9_-]*\s*([\s\S]*?)[\u0060]{3}/g;
const FENCE_OPEN_RE = /[\u0060]{3}[a-zA-Z0-9_-]*/g;

/** 容错解析模型文本里的 JSON：裸 JSON、Markdown 代码围栏、或夹在说明文字里的单个 JSON 对象/数组。 */
function tryParseJsonPayload(text: string): unknown | undefined {
  const direct = safeJsonParse(text);
  if (direct.ok) return direct.value;

  const fenced: string[] = [];
  FENCE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(text)) !== null) fenced.push(match[1]);
  for (const block of fenced) {
    const candidate = block.trim();
    const parsed = safeJsonParse(candidate);
    if (parsed.ok) return parsed.value;
    const inner = parseFirstBalanced(candidate);
    if (inner !== undefined) return inner;
  }

  const unfenced = text.replace(FENCE_OPEN_RE, '').trim();
  if (unfenced && unfenced !== text) {
    const parsed = safeJsonParse(unfenced);
    if (parsed.ok) return parsed.value;
  }
  return parseFirstBalanced(text);
}

const WORD_KEYS = ['words', 'wordList', 'word_list', 'result', 'items', 'data', 'list'];
const ITEM_KEYS = ['word', 'headword', 'text', 'value', 'term', 'wordText', 'word_text'];

function extractRawItems(payload: unknown): unknown[] | null {
  if (Array.isArray(payload)) return payload;
  if (typeof payload === 'string') return splitListString(payload);
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>;
    for (const key of WORD_KEYS) {
      const value = obj[key];
      if (Array.isArray(value)) return value;
      if (typeof value === 'string') return splitListString(value);
    }
  }
  return null;
}

function toItemString(item: unknown): unknown {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const obj = item as Record<string, unknown>;
    for (const key of ITEM_KEYS) {
      if (typeof obj[key] === 'string') return obj[key];
    }
    return undefined;
  }
  return item;
}

/**
 * 解析模型返回文本为干净单词列表。
 * 仅接受 JSON（对象 words 数组/字符串、数组、或常见包装键）；非 JSON 抛 AiError('parse')。
 */
export function parseModelWords(rawText: string): ExtractedWords {
  const text = (rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new AiError('parse', '模型返回了空内容，请重试或更换模型。');
  const payload = tryParseJsonPayload(text);
  if (payload === undefined) {
    throw new AiError('parse', '模型返回的内容不是有效的 JSON 单词列表，请重试或更换模型。');
  }
  const rawItems = extractRawItems(payload);
  if (rawItems === null) {
    throw new AiError('parse', '模型返回的 JSON 中没有 words 单词数组，请重试或更换模型。');
  }

  const words: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  const rejectedSeen = new Set<string>();
  let truncated = false;

  const reject = (value: string | undefined) => {
    if (!value) return;
    if (rejectedSeen.has(value) || rejected.length >= MAX_REJECTED) return;
    rejectedSeen.add(value);
    rejected.push(value);
  };

  const visit = (item: unknown) => {
    const value = toItemString(item);
    if (value === undefined) {
      if (item !== null && item !== undefined) reject(JSON.stringify(item).slice(0, 80));
      return;
    }
    if (typeof value === 'string' && LIST_SPLIT.test(value)) {
      for (const part of splitListString(value)) visit(part);
      return;
    }
    const cleaned = cleanWordToken(value);
    if (cleaned.word) {
      if (seen.has(cleaned.word)) return;
      if (words.length >= MAX_EXTRACTED_WORDS) {
        truncated = true;
        return;
      }
      seen.add(cleaned.word);
      words.push(cleaned.word);
    } else {
      reject(cleaned.rejected);
    }
  };

  for (const item of rawItems) visit(item);
  return { words, rejected, truncated };
}

export interface WordCandidate {
  word: string;
  /** 该词（按 normalized 比较）已存在于当前词库。 */
  exists: boolean;
}

export function markExistingWords(words: string[], existingWords: readonly string[] = []): WordCandidate[] {
  const existing = new Set<string>();
  for (const raw of existingWords) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeHeadword(raw.trim());
    if (normalized) existing.add(normalized);
  }
  const seen = new Set<string>();
  const out: WordCandidate[] = [];
  for (const raw of words) {
    const normalized = normalizeHeadword(String(raw));
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push({ word: raw, exists: existing.has(normalized) });
  }
  return out;
}

export interface ExtractWordsInput {
  providerId: ProviderId;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  image: Pick<PreparedImage, 'base64' | 'mimeType'>;
  signal?: AbortSignal;
}

export interface ExtractWordsResult extends ExtractedWords {
  rawText: string;
  model: string;
  providerId: ProviderId;
}

/** 直接调用 provider 视觉接口并解析为单词；图片 base64 只随本次请求发送给所选 provider。 */
export async function extractWordsFromImage(input: ExtractWordsInput): Promise<ExtractWordsResult> {
  const vision = await requestVision({
    providerId: input.providerId,
    apiKey: input.apiKey,
    baseUrl: input.baseUrl,
    model: input.model,
    imageBase64: input.image.base64,
    mimeType: input.image.mimeType,
    prompt: buildExtractionPrompt(),
    signal: input.signal,
  });
  const parsed = parseModelWords(vision.text);
  return { ...parsed, rawText: vision.text, model: vision.model, providerId: vision.providerId };
}

/** 使用已保存的本地 AI 配置（activeProvider）识别图片。 */
export async function extractWordsWithConfig(
  config: AiConfig,
  image: Pick<PreparedImage, 'base64' | 'mimeType'>,
  signal?: AbortSignal,
): Promise<ExtractWordsResult> {
  const runtime = getActiveRuntime(config);
  if (!runtime.ready) {
    throw new AiError('config', `AI 配置不完整：${runtime.problems.join('；')}。请前往 AI 配置补全。`);
  }
  return extractWordsFromImage({
    providerId: runtime.providerId,
    apiKey: runtime.profile?.apiKey,
    baseUrl: runtime.profile?.baseUrl,
    model: runtime.model,
    image,
    signal,
  });
}
