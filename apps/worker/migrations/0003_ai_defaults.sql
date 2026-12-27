-- Default admin AI configuration for the server-side image-to-words proxy.
-- Mirrors apps/api/src/db/schema.sql (ai_default_settings); the row is lazily created by the service.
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
