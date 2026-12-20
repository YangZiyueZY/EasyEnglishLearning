#!/usr/bin/env node
// Offline sanity check for apps/worker/migrations/*.sql (used by CI).
// Applies every migration in order to an in-memory SQLite database via node:sqlite
// and verifies the baseline tables, critical partial unique indexes and seed row.
// This complements (does not replace) the workerd vitest migration tests.
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, fail } from './lib/wrangler-config.mjs';

let DatabaseSync;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  fail('需要 Node.js 内置 node:sqlite（推荐 Node 24+；Node 22.5+ 可加 --experimental-sqlite）。');
}

const migrationsDir = path.join(REPO_ROOT, 'apps', 'worker', 'migrations');
const files = fs.readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort();
if (files.length === 0) fail(`没有找到迁移文件: ${migrationsDir}`);

const db = new DatabaseSync(':memory:');
try {
  db.exec('PRAGMA foreign_keys = ON');
  for (const file of files) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    try {
      db.exec(sql);
      console.log(`ok  ${file}`);
    } catch (error) {
      fail(`${file} 应用失败: ${error.message}`);
    }
  }

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => row.name);
  const required = [
    'admin_audit_log', 'anti_cycles', 'anti_day_answers', 'anti_occurrences', 'app_meta',
    'auth_attempts', 'auth_sessions', 'banks', 'dictionary_cache', 'session_filter_steps',
    'session_words', 'site_settings', 'study_sessions', 'user_settings', 'user_words',
    'users', 'wordbook_catalog', 'words',
  ];
  const missing = required.filter((name) => !tables.includes(name));
  if (missing.length > 0) fail('缺少表: ' + missing.join(', '));

  const indexes = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((row) => row.name),
  );
  for (const index of ['uq_study_sessions_active', 'uq_filter_steps_active_word', 'idx_auth_sessions_expires', 'idx_dictionary_cache_expires', 'idx_words_normalized']) {
    if (!indexes.has(index)) fail(`缺少索引: ${index}`);
  }

  const settings = db.prepare('SELECT id FROM site_settings WHERE id = 1').get();
  if (!settings) fail('site_settings id=1 未被迁移预置');

  // Partial unique index must prevent two active sessions of the same (user, bank, kind).
  db.exec("INSERT INTO users (id, username, password_hash, created_at) VALUES (1, 'u', 'x', '2026-01-01T00:00:00.000Z')");
  db.exec("INSERT INTO banks (id, slug, title, created_at) VALUES (1, 'b', 'B', '2026-01-01T00:00:00.000Z')");
  db.exec("INSERT INTO study_sessions (id, user_id, bank_id, kind, phase, status, local_date, timezone, created_at, updated_at) VALUES (1, 1, 1, 'learn', 'screening', 'active', '2026-01-01', 'Asia/Shanghai', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  let duplicateRejected = false;
  try {
    db.exec("INSERT INTO study_sessions (id, user_id, bank_id, kind, phase, status, local_date, timezone, created_at, updated_at) VALUES (2, 1, 1, 'learn', 'screening', 'active', '2026-01-01', 'Asia/Shanghai', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')");
  } catch {
    duplicateRejected = true;
  }
  if (!duplicateRejected) fail('uq_study_sessions_active 未阻止重复 active 会话');
  db.exec("DELETE FROM study_sessions WHERE id = 1");
  db.exec("DELETE FROM banks WHERE id = 1");
  db.exec("DELETE FROM users WHERE id = 1");

  const tableCount = tables.length;
  console.log(`\n迁移检查通过: ${files.length} 个迁移文件，${tableCount} 张业务表，关键唯一索引与 site_settings 种子行正常。`);
} finally {
  db.close();
}
