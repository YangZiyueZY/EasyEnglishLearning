#!/bin/sh
set -eu

DB_PATH="${DATABASE_PATH:-/app/data/easily-english.db}"
SEED_BUNDLE_DIR="/app/seed-data/source-books"
SOURCE_BOOKS_DIR="/app/data/source-books"

# Restore bundled manifest.json and the 3 preload zips into the persistent volume
# when an empty bind mount or fresh volume shadows the image's /app/data directory.
if [ -d "$SEED_BUNDLE_DIR" ]; then
  mkdir -p "$SOURCE_BOOKS_DIR"
  for src in "$SEED_BUNDLE_DIR"/*; do
    [ -e "$src" ] || continue
    name=$(basename "$src")
    if [ ! -e "$SOURCE_BOOKS_DIR/$name" ]; then
      cp "$src" "$SOURCE_BOOKS_DIR/$name"
    fi
  done
fi

if [ "${AUTO_SEED:-true}" = "true" ] && [ "$DB_PATH" != ":memory:" ] && { [ ! -e "$DB_PATH" ] || [ ! -s "$DB_PATH" ]; }; then
  echo "[entrypoint] no database at $DB_PATH; initializing schema and preloaded wordbooks..."
  node /app/apps/api/src/db/seed.ts
fi

exec "$@"
