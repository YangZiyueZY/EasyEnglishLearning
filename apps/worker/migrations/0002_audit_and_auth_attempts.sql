-- D1 target additions: admin audit and login failure throttling.
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operator_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_actor_time ON admin_audit_log(operator_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_admin_audit_time ON admin_audit_log(created_at);

CREATE TABLE IF NOT EXISTS auth_attempts (
  key TEXT PRIMARY KEY,
  failures INTEGER NOT NULL DEFAULT 0,
  first_failed_at TEXT NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_attempts_updated ON auth_attempts(updated_at);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires ON auth_sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_dictionary_cache_expires ON dictionary_cache(expires_at);
CREATE INDEX IF NOT EXISTS idx_words_normalized ON words(normalized);
CREATE INDEX IF NOT EXISTS idx_words_headword_lower ON words(lower(headword));

-- Default singleton row; data migration can upsert existing production settings.
INSERT OR IGNORE INTO site_settings (
  id, site_name, site_subtitle, announcement, registration_enabled, invite_code,
  maintenance_mode, default_theme, default_timezone, custom_banks_enabled, ai_image_enabled, updated_at
) VALUES (1, '易学英语', '单词背诵系统', '', 1, '', 0, 'light', 'Asia/Shanghai', 1, 1, '2026-01-01T00:00:00.000Z');
