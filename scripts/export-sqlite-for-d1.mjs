#!/usr/bin/env node
// Export data/easily-english.db (all 16 tables) into D1-importable SQL + JSON.
//
// Usage:
//   node scripts/export-sqlite-for-d1.mjs [--source data/easily-english.db] [--out data/migration]
//        [--skip-cache] [--exclude table1,table2] [--no-checkpoint] [--plain-insert]
//        [--max-statement-bytes 50000] [--max-file-bytes 1000000]
//
// The output directory contains user data (including password hashes) and is
// self-ignored via a nested .gitignore. NEVER commit or publish its contents.
//
// Requires Node.js with built-in node:sqlite (Node 24+; Node 22.5+ with --experimental-sqlite).

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  REPO_ROOT,
  MIGRATION_DIR,
  parseArgs,
  csvList,
  repoRelative,
  ensurePrivateDir,
  fail,
  warn,
} from './lib/wrangler-config.mjs';

// Foreign-key-safe order: parents before children. Keep in sync with the D1 baseline tables.
const TABLES = [
  'users',
  'site_settings',
  'banks',
  'words',
  'user_settings',
  'user_words',
  'study_sessions',
  'session_filter_steps',
  'session_words',
  'anti_cycles',
  'anti_occurrences',
  'anti_day_answers',
  'auth_sessions',
  'dictionary_cache',
  'wordbook_catalog',
  'app_meta',
];

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  fail('需要 Node.js 内置 node:sqlite（推荐 Node 24+；Node 22.5+ 可加 --experimental-sqlite）。当前 ' + process.version);
}

const args = parseArgs(process.argv.slice(2));
const sourcePath = path.resolve(REPO_ROOT, typeof args.source === 'string' ? args.source : 'data/easily-english.db');
const outDir = path.resolve(REPO_ROOT, typeof args.out === 'string' ? args.out : path.relative(REPO_ROOT, MIGRATION_DIR));
const excluded = new Set(csvList(args.exclude));
if (args.skipCache) excluded.add('dictionary_cache');
for (const table of excluded) {
  if (!TABLES.includes(table)) fail(`--exclude 包含未知表: ${table}（可选: ${TABLES.join(', ')}）`);
}
const includeTables = TABLES.filter((table) => !excluded.has(table));

function intArg(value, fallback, name) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1000) fail(`--${name} 必须是 >= 1000 的数字`);
  return Math.floor(n);
}
const MAX_STATEMENT_BYTES = Math.min(intArg(args.maxStatementBytes, 50_000, 'max-statement-bytes'), 95_000);
const MAX_FILE_BYTES = Math.max(intArg(args.maxFileBytes, 1_000_000, 'max-file-bytes'), 10_000);

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}
function sqlLiteral(value) {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (value instanceof Uint8Array) return "X'" + Buffer.from(value).toString('hex') + "'";
  return "'" + String(value).replace(/'/g, "''") + "'";
}

if (!fs.existsSync(sourcePath)) fail(`源数据库不存在: ${sourcePath}`);
// Keep the whole output directory (data + snapshots) out of git without touching the root .gitignore.
ensurePrivateDir(outDir);

const snapshotPath = path.join(outDir, 'source-snapshot.db');
for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(snapshotPath + suffix, { force: true });

// 1) WAL checkpoint (best effort) + VACUUM INTO consistent snapshot.
const walPath = sourcePath + '-wal';
const walBytesBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
let checkpoint = { skipped: true, walBytesBefore };
const sourceDb = new DatabaseSync(sourcePath);
try {
  if (walBytesBefore > 0 && !args.noCheckpoint) {
    try {
      const row = sourceDb.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
      const walBytesAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
      checkpoint = { skipped: false, busy: Number(row?.busy ?? 0), log: Number(row?.log ?? -1), checkpointed: Number(row?.checkpointed ?? -1), walBytesBefore, walBytesAfter };
      if (checkpoint.busy !== 0) warn('WAL checkpoint 返回 busy：本机 API 可能仍持有数据库连接。请先停止写入再执行最终迁移；快照仍是一致读数。');
    } catch (error) {
      warn(`WAL checkpoint 失败（继续使用 VACUUM INTO 一致快照）: ${error.message}`);
      checkpoint = { skipped: false, error: String(error.message), walBytesBefore };
    }
  }
  // VACUUM INTO writes a standalone consistent copy (including committed WAL frames) without modifying the source.
  sourceDb.exec('VACUUM INTO ' + sqlLiteral(snapshotPath));
} finally {
  sourceDb.close();
}
const snapshotBytes = fs.statSync(snapshotPath).size;
const snapshotSha256 = sha256File(snapshotPath);

// 2) Validate the snapshot and read all rows.
const db = new DatabaseSync(snapshotPath, { readOnly: true });
let sequenceRows = [];
let tableInfo = new Map();
const counts = {};
try {
  const integrity = db.prepare('PRAGMA integrity_check').all();
  const integrityValue = integrity.length === 1 ? Object.values(integrity[0])[0] : null;
  if (integrityValue !== 'ok') fail('快照 integrity_check 失败: ' + JSON.stringify(integrity).slice(0, 500));
  const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
  if (fkViolations.length > 0) fail('快照存在外键不一致，请先排查后再迁移: ' + JSON.stringify(fkViolations.slice(0, 10)));

  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name),
  );
  const missing = TABLES.filter((table) => !existingTables.has(table));
  if (missing.length > 0) fail('源数据库缺少表: ' + missing.join(', '));
  const extraTables = [...existingTables].filter((table) => !TABLES.includes(table));
  if (extraTables.length > 0) warn('源数据库存在未纳入导出的额外表（已忽略）: ' + extraTables.join(', '));

  for (const table of includeTables) {
    const columns = db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((row) => ({
      name: row.name,
      type: row.type ?? '',
      pk: Number(row.pk ?? 0),
    }));
    const pkCols = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const orderBy = pkCols.length > 0 ? pkCols.map(quoteIdent).join(', ') : 'rowid';
    const rows = db.prepare(`SELECT * FROM ${quoteIdent(table)} ORDER BY ${orderBy}`).all();
    tableInfo.set(table, { columns, pkCols, rows });
    counts[table] = rows.length;
  }
  try {
    sequenceRows = db
      .prepare('SELECT name, seq FROM sqlite_sequence ORDER BY name')
      .all()
      .filter((row) => includeTables.includes(row.name));
  } catch {
    sequenceRows = [];
  }
} finally {
  db.close();
}

// 3) Write one or more SQL files per table. Every statement stays below the D1
// single-statement limit; every file is small enough for one d1 execute --file call.
const files = [];
let order = 10;
for (const table of includeTables) {
  const info = tableInfo.get(table);
  // Upsert by primary key keeps the import idempotent and never deletes rows (REPLACE would cascade).
  // site_settings is always upserted because migration 0002 seeds the singleton row.
  const useUpsert = !args.plainInsert || table === 'site_settings';
  const nonPk = info.columns.filter((c) => !info.pkCols.includes(c.name));
  let suffix = ';';
  if (useUpsert && info.pkCols.length > 0) {
    const conflict = info.pkCols.map(quoteIdent).join(', ');
    const action = nonPk.length > 0
      ? 'UPDATE SET ' + nonPk.map((c) => `${quoteIdent(c.name)} = excluded.${quoteIdent(c.name)}`).join(', ')
      : 'NOTHING';
    suffix = ` ON CONFLICT (${conflict}) DO ${action};`;
  }
  const prefix = 'INSERT INTO ' + quoteIdent(table) + ' (' + info.columns.map((c) => quoteIdent(c.name)).join(', ') + ') VALUES ';
  const statements = [];
  let pending = [];
  let pendingBytes = prefix.length + suffix.length;
  let maxRowBytes = 0;
  const flush = () => {
    if (pending.length === 0) return;
    statements.push({ sql: prefix + pending.join(',') + suffix, rows: pending.length });
    pending = [];
    pendingBytes = prefix.length + suffix.length;
  };
  for (const row of info.rows) {
    const literal = '(' + info.columns.map((c) => sqlLiteral(row[c.name])).join(', ') + ')';
    const literalBytes = Buffer.byteLength(literal);
    maxRowBytes = Math.max(maxRowBytes, literalBytes);
    if (literalBytes + Buffer.byteLength(prefix) + Buffer.byteLength(suffix) > 95_000) {
      warn(`表 ${table} 有一行 SQL 超过 95KB，可能超过 D1 单条语句 100KB 上限，请拆分该行。`);
    }
    const add = literalBytes + (pending.length > 0 ? 1 : 0);
    if (pending.length > 0 && pendingBytes + add > MAX_STATEMENT_BYTES) flush();
    pending.push(literal);
    pendingBytes += add;
  }
  flush();

  const modeNote = useUpsert ? 'upsert by primary key' : 'plain insert';
  const header = [
    '-- Easily English Learning — D1 data import',
    `-- table: ${table}; mode: ${modeNote}; rows in table: ${info.rows.length}`,
    '-- Generated by scripts/export-sqlite-for-d1.mjs from a frozen SQLite snapshot.',
    '-- Contains user data (and password hashes for users): DO NOT COMMIT OR PUBLISH.',
    '',
    '',
  ].join('\n');

  let part = 1;
  let buf = [];
  let bufBytes = 0;
  let fileRows = 0;
  const writePart = () => {
    if (buf.length === 0) return;
    const fileName = `${String(order).padStart(3, '0')}_${table}_${String(part).padStart(3, '0')}.sql`;
    const content = header + buf.join('\n') + '\n';
    const filePath = path.join(outDir, fileName);
    fs.writeFileSync(filePath, content, 'utf8');
    files.push({ order, table, file: fileName, part, rows: fileRows, bytes: Buffer.byteLength(content), sha256: sha256File(filePath) });
    part += 1;
    buf = [];
    bufBytes = 0;
    fileRows = 0;
  };
  for (const statement of statements) {
    const add = Buffer.byteLength(statement.sql) + 1;
    if (buf.length > 0 && bufBytes + add > MAX_FILE_BYTES) writePart();
    buf.push(statement.sql);
    bufBytes += add;
    fileRows += statement.rows;
  }
  writePart();
  order += 10;
}

// 4) Restore AUTOINCREMENT high-water marks (which can exceed the largest surviving id).
let sequenceFile = null;
if (sequenceRows.length > 0) {
  const seqLines = [
    '-- Restore AUTOINCREMENT high-water marks from the source database sqlite_sequence.',
    '-- These may be higher than the largest surviving row id because rows were deleted.',
    '-- Keeps newly inserted ids from colliding with historical ids.',
  ];
  for (const row of sequenceRows) {
    const name = sqlLiteral(row.name);
    const seq = Number(row.seq);
    if (!Number.isSafeInteger(seq) || seq < 0) { warn(`sqlite_sequence ${row.name} 的值无效: ${row.seq}`); continue; }
    seqLines.push(`-- ${row.name}: source seq = ${seq}`);
    seqLines.push(`UPDATE sqlite_sequence SET seq = CASE WHEN seq < ${seq} THEN ${seq} ELSE seq END WHERE name = ${name};`);
    seqLines.push(`INSERT INTO sqlite_sequence (name, seq) SELECT ${name}, ${seq} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ${name});`);
  }
  const fileName = '900_sqlite_sequence.sql';
  const content = seqLines.join('\n') + '\n';
  const filePath = path.join(outDir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  sequenceFile = { order: 900, table: 'sqlite_sequence', file: fileName, part: 1, rows: sequenceRows.length, bytes: Buffer.byteLength(content), sha256: sha256File(filePath) };
  files.push(sequenceFile);
}

// 5) Read-only verification queries (no password hashes or invite codes are selected).
const verify = [];
verify.push('-- Read-only post-import verification. Run with wrangler d1 execute <DB> --remote --file <this file>.');
if (includeTables.length > 0) {
  // One SELECT per table: D1 rejects long UNION ALL chains ("too many terms in compound SELECT").
  for (const table of includeTables) {
    verify.push(`SELECT '${table}' AS tbl, COUNT(*) AS rows FROM ${quoteIdent(table)};`);
  }
}
if (includeTables.includes('users')) verify.push('SELECT id, username, role, disabled_at, last_login_at FROM users ORDER BY id;');
if (includeTables.includes('site_settings')) verify.push("SELECT id, site_name, registration_enabled, (invite_code <> '') AS has_invite_code, maintenance_mode, default_timezone FROM site_settings;");
if (includeTables.includes('banks')) verify.push('SELECT id, slug, kind, owner_user_id, version FROM banks ORDER BY id;');
if (includeTables.includes('words')) verify.push('SELECT COUNT(*) AS words, COUNT(DISTINCT bank_id) AS banks_with_words FROM words;');
if (includeTables.includes('wordbook_catalog')) verify.push('SELECT status, COUNT(*) AS n FROM wordbook_catalog GROUP BY status ORDER BY status;');
if (sequenceRows.length > 0) verify.push('SELECT name, seq FROM sqlite_sequence ORDER BY name;');
fs.writeFileSync(path.join(outDir, 'verify.sql'), verify.join('\n') + '\n', 'utf8');

// 6) JSON export (full data, for tooling/audits) and import manifest (used by the D1 import script).
const generatedAt = new Date().toISOString();
const tablesJson = {};
for (const table of includeTables) tablesJson[table] = tableInfo.get(table).rows;
fs.writeFileSync(
  path.join(outDir, 'export.json'),
  JSON.stringify({ generatedAt, source: repoRelative(sourcePath), excluded: [...excluded], counts, sqliteSequence: sequenceRows, tables: tablesJson }),
  'utf8',
);
const manifest = {
  format: 1,
  generatedAt,
  source: {
    file: repoRelative(sourcePath),
    snapshot: 'source-snapshot.db',
    snapshotBytes,
    snapshotSha256,
    walCheckpoint: checkpoint,
  },
  excluded: [...excluded],
  counts,
  sqliteSequence: sequenceRows,
  tables: includeTables.map((table) => ({
    table,
    rows: counts[table],
    columns: tableInfo.get(table).columns.map((c) => c.name),
    pk: tableInfo.get(table).pkCols,
  })),
  files,
  totalFiles: files.length,
  totalRows: Object.values(counts).reduce((sum, n) => sum + n, 0),
};
fs.writeFileSync(path.join(outDir, 'import-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// 7) Summary + sanity checks (never print password hashes or invite codes).
console.log(`\n导出完成: ${repoRelative(outDir)}`);
console.log(`源: ${repoRelative(sourcePath)} -> 快照 ${snapshotBytes} bytes (sha256 ${snapshotSha256.slice(0, 12)}…)`);
console.log('WAL checkpoint:', JSON.stringify(checkpoint));
console.log('\n表行数:');
const width = Math.max(...includeTables.map((t) => t.length));
for (const table of includeTables) console.log(`  ${table.padEnd(width)}  ${String(counts[table]).padStart(6)}`);
console.log(`\nSQL 文件: ${files.length} 个，共 ${files.reduce((sum, f) => sum + f.bytes, 0)} bytes；JSON: export.json`);

if (includeTables.includes('users')) {
  const users = tableInfo.get('users').rows;
  const admins = users.filter((u) => u.role === 'admin');
  const kingdove = users.find((u) => String(u.username).toLowerCase() === 'kingdove');
  console.log(`\n账号: ${users.length} 个；管理员 ${admins.length} 个 (${admins.map((u) => u.username).join(', ') || '无'})；KingDove: ${kingdove ? `存在 (role=${kingdove.role})` : '不存在'}`);
  if (admins.length === 0) warn('源库没有管理员账号！请确认迁移源是否正确。');
}
if (includeTables.includes('banks')) {
  const banks = tableInfo.get('banks').rows;
  console.log(`词库 banks: ${banks.length} 个 -> ${banks.map((b) => `${b.id}:${b.slug}`).join(', ')}`);
}
if (includeTables.includes('wordbook_catalog')) {
  const catalog = tableInfo.get('wordbook_catalog').rows;
  const byStatus = {};
  for (const row of catalog) byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  console.log(`目录 wordbook_catalog: ${catalog.length} 行 -> ${JSON.stringify(byStatus)}`);
  if (catalog.length !== 81) warn(`目录行数为 ${catalog.length}，当前官方目录预期 81 行；请确认是否为最终迁移源。`);
}
if (includeTables.includes('words')) console.log(`词条 words: ${counts.words} 行`);
if (sequenceRows.length > 0) console.log('自增高水位:', sequenceRows.map((r) => `${r.name}=${r.seq}`).join(', '));
console.log('\n下一步:');
console.log('  1) 预发/生产 D1 先应用 migrations（wrangler d1 migrations apply DB --remote --env <env>）');
console.log('  2) 生成/执行导入命令: node scripts/import-sqlite-export-to-d1.mjs --env staging   # 去掉 --execute 即只生成命令清单');
console.log('  3) 导入后运行 verify.sql 并核对行数、管理员、3 本词库、81 目录与学习进度。');
console.log('  4) 上传 81 本 zip + manifest 到 R2: node scripts/upload-wordbooks-to-r2.mjs --env staging');
console.log('  5) 触发剩余 78 本导入: node scripts/trigger-wordbook-import.mjs --env staging');
