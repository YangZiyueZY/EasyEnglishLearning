import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DB } from '../db/client.ts';
import { config, ensureDir } from '../config.ts';
import { appError } from '../lib/errors.ts';
import type { CustomFontInfo } from '../lib/api-types.ts';
import type { FontFormat, UserFontRow } from '../lib/rows.ts';

/** Supported custom word-font formats (one font per account). */
export const FONT_FORMATS: readonly FontFormat[] = ['ttf', 'otf', 'woff', 'woff2'];
export const MAX_FONT_BYTES = 10 * 1024 * 1024;
/** JSON request cap: a 10MB font is ~13.4MB once base64-encoded; add JSON/file-name headroom. */
export const FONT_UPLOAD_BODY_LIMIT = 16 * 1024 * 1024;

export const FONT_MIME_TYPES: Record<FontFormat, string> = {
  ttf: 'font/ttf',
  otf: 'font/otf',
  woff: 'font/woff',
  woff2: 'font/woff2',
};

/** Minimum header size for each sfnt/webfont container, used as a cheap sanity check. */
const FONT_MIN_BYTES: Record<FontFormat, number> = {
  ttf: 12,
  otf: 12,
  woff: 44,
  woff2: 48,
};

/** Return the supported format for a file name extension (case-insensitive), or null. */
export function fontFormatFromFileName(fileName: string): FontFormat | null {
  const ext = path.extname(fileName.trim().toLowerCase()).replace(/^\./, '');
  return (FONT_FORMATS as readonly string[]).includes(ext) ? (ext as FontFormat) : null;
}

/** Detect the container format from the font magic bytes; null when not a supported font. */
export function detectFontFormat(data: Buffer): FontFormat | null {
  if (data.length < 4) return null;
  return sniffMagic(data);
}

function sniffMagic(data: Buffer): FontFormat | null {
  const magic = data.subarray(0, 4).toString('latin1');
  if (magic === 'OTTO') return 'otf';
  if (magic === 'wOFF') return 'woff';
  if (magic === 'wOF2') return 'woff2';
  // TrueType outlines: 0x00010000 or Apple's 'true' tag.
  if (data[0] === 0x00 && data[1] === 0x01 && data[2] === 0x00 && data[3] === 0x00) return 'ttf';
  if (magic === 'true') return 'ttf';
  return null;
}

/**
 * Strip any path component and control characters from a user-supplied file
 * name; the result is only stored for display, never used as a disk path.
 */
export function sanitizeFontFileName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
}

/** Decode a base64 payload (raw, or a data: URL) into bytes; rejects malformed input. */
export function decodeFontBase64(input: string): Buffer {
  let text = input.trim();
  if (text.startsWith('data:')) {
    const comma = text.indexOf(',');
    const header = comma >= 0 ? text.slice(0, comma) : '';
    if (comma < 0 || !/;base64$/i.test(header)) {
      throw appError(400, 'FONT_INVALID', '字体数据格式不正确');
    }
    text = text.slice(comma + 1);
  }
  text = text.replace(/\s+/g, '');
  if (text.length === 0 || text.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    throw appError(400, 'FONT_INVALID', '字体数据不是有效的 Base64');
  }
  return Buffer.from(text, 'base64');
}

/** Resolve the on-disk path for a stored font name; never trusts path syntax from the database. */
export function resolveStoredFontPath(storedName: string): string {
  const base = path.resolve(config.fontsDir);
  const safe = path.basename(storedName);
  if (!safe || safe !== storedName || safe.startsWith('.')) {
    throw appError(404, 'FONT_NOT_FOUND', '未找到自定义字体');
  }
  const full = path.resolve(base, safe);
  if (path.dirname(full) !== base) throw appError(404, 'FONT_NOT_FOUND', '未找到自定义字体');
  return full;
}

export function getFontRow(db: DB, userId: number): UserFontRow | undefined {
  return db.prepare('SELECT * FROM user_fonts WHERE user_id = ?').get(userId) as UserFontRow | undefined;
}

export function mapFontInfo(row: UserFontRow): CustomFontInfo {
  return {
    fileName: row.original_name,
    format: row.format,
    sizeBytes: row.size_bytes,
    updatedAt: row.updated_at,
  };
}

/** Custom font metadata for a user, or null when none is uploaded. */
export function getFontInfo(db: DB, userId: number): CustomFontInfo | null {
  const row = getFontRow(db, userId);
  return row ? mapFontInfo(row) : null;
}

/**
 * Validate and persist a per-account font. Replaces the previous file and row
 * atomically enough: the new file is written first, the row is upserted, and
 * only then is the old file removed. Exactly one font is kept per account.
 */
export function saveUserFont(
  db: DB,
  userId: number,
  rawFileName: string,
  dataBase64: string,
  nowIso: string,
): UserFontRow {
  const fileName = sanitizeFontFileName(rawFileName);
  if (!fileName) throw appError(400, 'FONT_INVALID', '缺少字体文件名');
  const format = fontFormatFromFileName(fileName);
  if (!format) {
    throw appError(400, 'FONT_UNSUPPORTED_TYPE', '仅支持 .ttf、.otf、.woff、.woff2 字体文件');
  }
  const data = decodeFontBase64(dataBase64);
  if (data.length > MAX_FONT_BYTES) {
    throw appError(413, 'FONT_TOO_LARGE', '字体文件不能超过 10MB');
  }
  const detected = detectFontFormat(data);
  if (!detected || data.length < FONT_MIN_BYTES[detected]) {
    throw appError(400, 'FONT_INVALID', '字体文件内容无法识别');
  }
  if (detected !== format) {
    throw appError(400, 'FONT_INVALID', '字体文件扩展名与内容不一致');
  }

  ensureDir(config.fontsDir);
  const previous = getFontRow(db, userId);
  // Server-generated storage name: never derived from the uploaded file name.
  const storedName = `user-${userId}-${crypto.randomBytes(12).toString('hex')}.${format}`;
  const target = resolveStoredFontPath(storedName);
  fs.writeFileSync(target, data, { flag: 'wx' });
  try {
    db.prepare(
      `INSERT INTO user_fonts (user_id, original_name, stored_name, format, size_bytes, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         original_name = excluded.original_name,
         stored_name = excluded.stored_name,
         format = excluded.format,
         size_bytes = excluded.size_bytes,
         updated_at = excluded.updated_at`,
    ).run(userId, fileName, storedName, format, data.length, nowIso);
  } catch (error) {
    try { fs.unlinkSync(target); } catch { /* ignore cleanup failure */ }
    throw error;
  }
  if (previous && previous.stored_name !== storedName) {
    try { fs.unlinkSync(resolveStoredFontPath(previous.stored_name)); } catch { /* missing old file is fine */ }
  }
  const row = getFontRow(db, userId);
  if (!row) throw new Error(`user_fonts missing for user ${userId}`);
  return row;
}

/** Resolve the stored font file for a user; 404 FONT_NOT_FOUND when absent. */
export function getUserFontFile(db: DB, userId: number): { row: UserFontRow; filePath: string; contentType: string } {
  const row = getFontRow(db, userId);
  if (!row) throw appError(404, 'FONT_NOT_FOUND', '尚未上传自定义字体');
  const filePath = resolveStoredFontPath(row.stored_name);
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    throw appError(404, 'FONT_NOT_FOUND', '未找到自定义字体文件');
  }
  return { row, filePath, contentType: FONT_MIME_TYPES[row.format] ?? 'application/octet-stream' };
}

/** Remove the user's font record and file. Idempotent: returns false when none existed. */
export function deleteUserFont(db: DB, userId: number): boolean {
  const row = getFontRow(db, userId);
  if (!row) return false;
  db.prepare('DELETE FROM user_fonts WHERE user_id = ?').run(userId);
  try {
    fs.unlinkSync(resolveStoredFontPath(row.stored_name));
  } catch {
    /* file already gone or unreadable: the record is what matters */
  }
  return true;
}
