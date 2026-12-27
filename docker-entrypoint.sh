#!/bin/sh
set -eu

DB_PATH="${DATABASE_PATH:-/app/data/easily-english.db}"

if [ "${AUTO_SEED:-true}" = "true" ] && [ "$DB_PATH" != ":memory:" ] && { [ ! -e "$DB_PATH" ] || [ ! -s "$DB_PATH" ]; }; then
  echo "[entrypoint] no database at $DB_PATH; initializing schema and preloaded wordbooks..."
  pnpm --filter @easily/api db:seed
fi

exec "$@"
