-- Easily English Learning — SQLite schema (version 1)
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('user','admin')),
  disabled_at TEXT,
  last_login_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);

CREATE TABLE IF NOT EXISTS site_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  site_name TEXT NOT NULL DEFAULT '易学英语',
  site_subtitle TEXT NOT NULL DEFAULT '单词背诵系统',
  announcement TEXT NOT NULL DEFAULT '',
  registration_enabled INTEGER NOT NULL DEFAULT 1 CHECK(registration_enabled IN (0, 1)),
  invite_code TEXT NOT NULL DEFAULT '',
  maintenance_mode INTEGER NOT NULL DEFAULT 0 CHECK(maintenance_mode IN (0, 1)),
  default_theme TEXT NOT NULL DEFAULT 'light' CHECK(default_theme IN ('light', 'dark')),
  default_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  custom_banks_enabled INTEGER NOT NULL DEFAULT 1 CHECK(custom_banks_enabled IN (0, 1)),
  ai_image_enabled INTEGER NOT NULL DEFAULT 1 CHECK(ai_image_enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ai_default_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
  provider_id TEXT NOT NULL DEFAULT 'openai' CHECK(provider_id IN ('openai', 'anthropic', 'gemini', 'deepseek', 'qwen', 'zhipu', 'custom')),
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS banks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_book_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'official' CHECK(kind IN ('official','custom')),
  owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  version TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS words (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  rank INTEGER NOT NULL,
  headword TEXT NOT NULL,
  normalized TEXT NOT NULL,
  phonetic_us TEXT,
  phonetic_uk TEXT,
  meaning_zh TEXT NOT NULL DEFAULT '',
  pos TEXT,
  definitions_json TEXT NOT NULL DEFAULT '[]',
  examples_json TEXT NOT NULL DEFAULT '[]',
  synonyms_json TEXT NOT NULL DEFAULT '[]',
  phrases_json TEXT NOT NULL DEFAULT '[]',
  memory_note TEXT,
  audio_us_param TEXT,
  audio_uk_param TEXT,
  enrichment_status TEXT NOT NULL DEFAULT 'done' CHECK(enrichment_status IN ('pending','done','failed')),
  enriched_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(bank_id, normalized)
);
CREATE INDEX IF NOT EXISTS idx_words_bank_rank ON words(bank_id, rank);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  current_bank_id INTEGER REFERENCES banks(id),
  audio_source TEXT NOT NULL DEFAULT 'auto' CHECK(audio_source IN ('auto','iciba','baidu','youdao','lxznjy')),
  explain_source TEXT NOT NULL DEFAULT 'auto' CHECK(explain_source IN ('auto','iciba','baidu','youdao')),
  accent TEXT NOT NULL DEFAULT 'us' CHECK(accent IN ('us','uk')),
  theme TEXT NOT NULL DEFAULT 'light' CHECK(theme IN ('light','dark')),
  word_font_scale TEXT NOT NULL DEFAULT 'standard' CHECK(word_font_scale IN ('standard','large','xlarge','xxlarge')),
  accent_palette TEXT NOT NULL DEFAULT 'valley' CHECK(accent_palette IN ('valley','wuling','ember','abyss','foundation')),
  motion_level TEXT NOT NULL DEFAULT 'standard' CHECK(motion_level IN ('off','soft','standard','lively')),
  contour_enabled INTEGER NOT NULL DEFAULT 1 CHECK(contour_enabled IN (0,1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_fonts (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  original_name TEXT NOT NULL,
  stored_name TEXT NOT NULL,
  format TEXT NOT NULL CHECK(format IN ('ttf','otf','woff','woff2')),
  size_bytes INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS user_word_marks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, word_id)
);
CREATE INDEX IF NOT EXISTS idx_user_word_marks_bank ON user_word_marks(user_id, bank_id);

CREATE TABLE IF NOT EXISTS user_words (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('known','to_learn','learning','learned')),
  first_queued_at TEXT,
  first_heard_at TEXT,
  learned_on TEXT,
  learned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, word_id)
);
CREATE INDEX IF NOT EXISTS idx_user_words_bank_status ON user_words(user_id, bank_id, status);
CREATE INDEX IF NOT EXISTS idx_user_words_bank_learned_on ON user_words(user_id, bank_id, learned_on);

CREATE TABLE IF NOT EXISTS study_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('learn','review','anti')),
  phase TEXT NOT NULL CHECK(phase IN ('screening','recognizing','testing','reviewing','anti_answering','completed')),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','abandoned')),
  local_date TEXT NOT NULL,
  timezone TEXT NOT NULL,
  test_stage TEXT NOT NULL DEFAULT 'initial' CHECK(test_stage IN ('initial','final')),
  revision INTEGER NOT NULL DEFAULT 1,
  summary_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_study_sessions_active
  ON study_sessions(user_id, bank_id, kind) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_study_sessions_user_bank ON study_sessions(user_id, bank_id, kind, status);

CREATE TABLE IF NOT EXISTS session_filter_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
  step_no INTEGER NOT NULL,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  decision TEXT NOT NULL CHECK(decision IN ('known','unknown')),
  created_at TEXT NOT NULL,
  undone_at TEXT,
  superseded_by INTEGER,
  UNIQUE(session_id, step_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_filter_steps_active_word
  ON session_filter_steps(session_id, word_id) WHERE undone_at IS NULL;

CREATE TABLE IF NOT EXISTS session_words (
  session_id INTEGER NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'screened_unknown',
  group_no INTEGER,
  position INTEGER NOT NULL DEFAULT 0,
  heard_at TEXT,
  result TEXT CHECK(result IN ('known','forgot')),
  answered_at TEXT,
  answered_on TEXT,
  weight REAL,
  PRIMARY KEY (session_id, word_id)
);
CREATE INDEX IF NOT EXISTS idx_session_words_session_group ON session_words(session_id, group_no, position);

CREATE TABLE IF NOT EXISTS session_final_rounds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
  round_no INTEGER NOT NULL,
  word_ids_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(session_id, round_no)
);
CREATE INDEX IF NOT EXISTS idx_session_final_rounds_session ON session_final_rounds(session_id, round_no);

CREATE TABLE IF NOT EXISTS session_final_answers (
  session_id INTEGER NOT NULL REFERENCES study_sessions(id) ON DELETE CASCADE,
  round_no INTEGER NOT NULL,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  result TEXT NOT NULL CHECK(result IN ('known','forgot')),
  answered_at TEXT NOT NULL,
  PRIMARY KEY (session_id, round_no, word_id)
);

CREATE TABLE IF NOT EXISTS ai_study_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  word_ids_json TEXT NOT NULL,
  content_json TEXT NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('local','site')),
  provider_id TEXT,
  model TEXT,
  generated_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, bank_id, local_date)
);

CREATE TABLE IF NOT EXISTS anti_cycles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  base_on TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE(user_id, word_id)
);
CREATE INDEX IF NOT EXISTS idx_anti_cycles_user_bank ON anti_cycles(user_id, bank_id);

CREATE TABLE IF NOT EXISTS anti_occurrences (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cycle_id INTEGER NOT NULL REFERENCES anti_cycles(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  day_index INTEGER NOT NULL CHECK(day_index BETWEEN 1 AND 6),
  due_on TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','done')),
  result TEXT CHECK(result IN ('known','forgot')),
  resolved_at TEXT,
  resolved_on TEXT,
  resolved_session_id INTEGER REFERENCES study_sessions(id),
  UNIQUE(cycle_id, day_index)
);
CREATE INDEX IF NOT EXISTS idx_anti_occ_due ON anti_occurrences(user_id, bank_id, status, due_on);
CREATE INDEX IF NOT EXISTS idx_anti_occ_bank_due ON anti_occurrences(bank_id, due_on);
CREATE INDEX IF NOT EXISTS idx_anti_occ_word ON anti_occurrences(user_id, bank_id, word_id, status);

CREATE TABLE IF NOT EXISTS anti_day_answers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bank_id INTEGER NOT NULL REFERENCES banks(id) ON DELETE CASCADE,
  local_date TEXT NOT NULL,
  word_id INTEGER NOT NULL REFERENCES words(id) ON DELETE CASCADE,
  result TEXT NOT NULL CHECK(result IN ('known','forgot')),
  first_session_id INTEGER REFERENCES study_sessions(id),
  answered_at TEXT NOT NULL,
  PRIMARY KEY (user_id, bank_id, local_date, word_id)
);
CREATE INDEX IF NOT EXISTS idx_anti_day_bank_date ON anti_day_answers(user_id, bank_id, local_date);

CREATE TABLE IF NOT EXISTS dictionary_cache (
  cache_key TEXT PRIMARY KEY,
  word TEXT NOT NULL,
  source TEXT NOT NULL,
  accent TEXT,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS wordbook_catalog (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_book_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  version TEXT NOT NULL,
  zip_url TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  file_size INTEGER NOT NULL DEFAULT 0,
  word_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'idle' CHECK(status IN ('idle','downloading','ready','failed')),
  bank_id INTEGER REFERENCES banks(id) ON DELETE SET NULL,
  last_error TEXT,
  downloaded_at TEXT,
  manifest_fetched_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wordbook_catalog_bank ON wordbook_catalog(bank_id);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
