#!/usr/bin/env bash
# Smoke-test a built Easily English Learning Docker image without touching any
# existing containers, volumes or host ports (binds 127.0.0.1 and uses a fresh
# named volume per run). Cleans up only its own labelled resources on exit.
#
# Usage:
#   scripts/docker-smoke.sh [IMAGE] [HOST_PORT]
#   scripts/docker-smoke.sh --image easily-english:local --username u --password p
#   scripts/docker-smoke.sh IMAGE --cookie 'ee_session=...' --pdf-path '/api/print/pdf?bankId=1&date=YYYY-MM-DD'
#
# Env equivalents: IMAGE, SMOKE_PORT, SMOKE_USERNAME, SMOKE_PASSWORD, SMOKE_COOKIE,
#                  SMOKE_PDF_PATH, SMOKE_TIMEOUT_SEC (default 180), SMOKE_PDF_STRICT
set -euo pipefail

IMAGE="${IMAGE:-easily-english:smoke}"
HOST_PORT="${SMOKE_PORT:-0}"
USERNAME="${SMOKE_USERNAME:-}"
PASSWORD="${SMOKE_PASSWORD:-}"
COOKIE="${SMOKE_COOKIE:-}"
PDF_PATH="${SMOKE_PDF_PATH:-}"
TIMEOUT_SEC="${SMOKE_TIMEOUT_SEC:-180}"
CONTAINER_PORT="${CONTAINER_PORT:-3101}"

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --image) IMAGE="${2:?missing --image value}"; shift 2 ;;
    --port) HOST_PORT="${2:?missing --port value}"; shift 2 ;;
    --username|--user) USERNAME="${2:?missing --username value}"; shift 2 ;;
    --password) PASSWORD="${2:?missing --password value}"; shift 2 ;;
    --cookie) COOKIE="${2:?missing --cookie value}"; shift 2 ;;
    --pdf-path) PDF_PATH="${2:?missing --pdf-path value}"; shift 2 ;;
    --timeout) TIMEOUT_SEC="${2:?missing --timeout value}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "[smoke] unknown flag: $1" >&2; usage >&2; exit 2 ;;
    *)
      pos="${POS_COUNT:-0}"
      if [ "$pos" -eq 0 ]; then
        IMAGE="$1"
      elif [ "$pos" -eq 1 ]; then
        HOST_PORT="$1"
      else
        echo "[smoke] unexpected extra argument: $1" >&2; exit 2
      fi
      POS_COUNT=$((pos + 1))
      shift ;;
  esac
done

command -v docker >/dev/null 2>&1 || { echo "[smoke] docker CLI not found" >&2; exit 1; }
command -v curl >/dev/null 2>&1 || { echo "[smoke] curl not found" >&2; exit 1; }

RUN_ID="ee-smoke-$$-$(date +%s)"
CONTAINER_NAME="$RUN_ID"
VOLUME_NAME="${RUN_ID}-data"
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/docker-smoke.XXXXXX")
STARTED=0
VOLUME_CREATED=0
CLEANED=0

log() { echo "[smoke] $*"; }
fail() { echo "[smoke] FAIL: $*" >&2; exit 1; }

cleanup() {
  local rc=$?
  [ "$CLEANED" = "0" ] || return 0
  CLEANED=1
  if [ "$rc" -ne 0 ] && [ "$STARTED" = "1" ]; then
    echo "[smoke] ---- last 120 lines of container logs ----" >&2
    docker logs --tail 120 "$CONTAINER_NAME" 2>&1 >&2 || true
  fi
  if [ "$STARTED" = "1" ]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  if [ "$VOLUME_CREATED" = "1" ]; then
    docker volume rm "$VOLUME_NAME" >/dev/null 2>&1 || true
  fi
  rm -rf "$TMP_DIR"
  return "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "image not found locally: $IMAGE (build or docker pull first)"

VOLUME_NAME=$(docker volume create --label "ee.smoke.run=$RUN_ID" "$VOLUME_NAME")
VOLUME_CREATED=1

PUBLISH="127.0.0.1::${CONTAINER_PORT}"
if [ -n "$HOST_PORT" ] && [ "$HOST_PORT" != "0" ]; then
  PUBLISH="127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}"
fi

log "starting $IMAGE in $CONTAINER_NAME (publish $PUBLISH, volume $VOLUME_NAME)"
docker run -d \
  --name "$CONTAINER_NAME" \
  --label "ee.smoke.run=$RUN_ID" \
  -p "$PUBLISH" \
  -v "${VOLUME_NAME}:/app/data" \
  -e PDF_WARMUP=false \
  -e AUTO_SEED=true \
  "$IMAGE" >/dev/null
STARTED=1

PORT_LINE=$(docker port "$CONTAINER_NAME" "${CONTAINER_PORT}/tcp")
BOUND_PORT=$(echo "$PORT_LINE" | head -n1 | sed 's/.*://')
case "$BOUND_PORT" in
  ''|*[!0-9]*) fail "could not parse published port from: $PORT_LINE" ;;
esac
BASE="http://127.0.0.1:${BOUND_PORT}"
log "container port bound at $BASE"

# 1. Wait for Docker HEALTHCHECK=healthy (first boot seeds 3 wordbooks).
deadline=$(( $(date +%s) + TIMEOUT_SEC ))
health_status=""
while :; do
  state=$(docker inspect --format '{{.State.Status}}' "$CONTAINER_NAME" 2>/dev/null || echo missing)
  [ "$state" = "running" ] || fail "container state became '$state' before becoming healthy"
  health_status=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$CONTAINER_NAME")
  [ "$health_status" = "healthy" ] && break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    fail "container did not become healthy within ${TIMEOUT_SEC}s (last health=$health_status)"
  fi
  sleep 2
done
log "container is healthy"

# 2. Health endpoint 200 + {ok:true}.
hcode=$(curl -sS -o "$TMP_DIR/health.json" -w '%{http_code}' "$BASE/api/health")
[ "$hcode" = "200" ] || fail "/api/health returned HTTP $hcode"
grep -q '"ok":true' "$TMP_DIR/health.json" || fail "/api/health body not ok: $(cat "$TMP_DIR/health.json")"
log "/api/health 200 ok"

# 3. Homepage HTML 200 + cache policy.
hcode=$(curl -sS -D "$TMP_DIR/home.headers" -o "$TMP_DIR/index.html" -w '%{http_code}' "$BASE/")
[ "$hcode" = "200" ] || fail "homepage / returned HTTP $hcode"
grep -Eq '<html|id="root"' "$TMP_DIR/index.html" || fail "homepage response is not HTML"
tr -d '\r' < "$TMP_DIR/home.headers" > "$TMP_DIR/home.headers.lf"
grep -iE '^cache-control:.*(no-cache|must-revalidate)' "$TMP_DIR/home.headers.lf" >/dev/null || fail "homepage Cache-Control must force revalidation"
log "homepage HTML 200 with revalidation cache header"

# 4. Hashed static asset immutable cache header.
ASSET=$(grep -oE '/assets/[^"'"'"' <>]+\.(js|css)' "$TMP_DIR/index.html" | head -n1 || true)
[ -n "$ASSET" ] || fail "homepage HTML references no /assets/*.js|css bundle"
curl -sS -D "$TMP_DIR/asset.headers" -o /dev/null "$BASE$ASSET"
tr -d '\r' < "$TMP_DIR/asset.headers" > "$TMP_DIR/asset.headers.lf"
grep -i '^HTTP/' "$TMP_DIR/asset.headers.lf" | tail -n1 | grep -q ' 200 ' || fail "static asset $ASSET did not return 200"
grep -iE '^cache-control:.*max-age=31536000.*immutable' "$TMP_DIR/asset.headers.lf" >/dev/null || fail "static asset $ASSET missing immutable cache header"
log "static asset $ASSET has immutable cache header"

# Helper: run a node script inside the container via stdin so the script text is
# never part of any process cmdline (avoids matching our own keywords).
in_container_node() { docker exec -i "$CONTAINER_NAME" node; }

# 5. Long-running processes: PID1 tini, direct node entry, no tsx/vite/esbuild/pnpm watch.
in_container_node <<'NODE'
const fs = require('node:fs');
const self = process.pid;
const entries = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
const procs = [];
for (const pid of entries) {
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    if (cmd) procs.push({ pid: Number(pid), cmd });
  } catch {}
}
const init = procs.find((p) => p.pid === 1);
if (!init || !/tini/.test(init.cmd)) { console.error('PID1 is not tini:', init); process.exit(1); }
if (!procs.some((p) => /\bnode\b/.test(p.cmd) && p.cmd.includes('apps/api/src/index.ts'))) {
  console.error('API node process missing'); process.exit(1);
}
const bad = procs.filter((p) => p.pid !== self && /(\btsx\b|\bvite\b|\besbuild\b|vitest|pnpm\s+.*watch)/.test(p.cmd));
if (bad.length) { console.error('forbidden dev processes found:', bad); process.exit(1); }
console.log('processes ok:', procs.map((p) => `${p.pid}:${p.cmd.slice(0, 60)}`).join(' | '));
NODE
log "process list clean (tini + node only, no tsx/vite/esbuild/pnpm watch)"

# 6. node_modules size <= 350MB and no devDependency packages in production store.
nm_bytes=$(docker exec "$CONTAINER_NAME" node -e "const fs=require('fs'),p=require('path');let s=0;(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=p.join(d,e.name);if(e.isDirectory())walk(f);else if(e.isFile())s+=fs.statSync(f).size}})('/app/apps/api/node_modules');process.stdout.write(String(s))")
case "$nm_bytes" in ''|*[!0-9]*) fail "could not read node_modules size" ;; esac
nm_mb=$(( nm_bytes / 1048576 ))
log "production node_modules size: ${nm_mb} MiB (${nm_bytes} bytes)"
[ "$nm_bytes" -le $((350 * 1024 * 1024)) ] || fail "node_modules exceeds 350 MiB: ${nm_mb} MiB"

in_container_node <<'NODE'
const fs = require('node:fs');
const pnpmDir = '/app/apps/api/node_modules/.pnpm';
const forbidden = fs.readdirSync(pnpmDir).filter((d) => /^(tsx|vite|vitest|typescript|esbuild)@/.test(d));
if (forbidden.length) { console.error('dev packages in node_modules/.pnpm:', forbidden); process.exit(1); }
if (fs.existsSync('/app/apps/api/node_modules/.bin/tsx')) { console.error('tsx binary present'); process.exit(1); }
console.log('no tsx/vite/vitest/typescript/esbuild packages in production node_modules');
NODE

# 7. Default PDF_WARMUP=false must not leave a Chromium browser running.
sleep 3
in_container_node <<'NODE'
const fs = require('node:fs');
const self = process.pid;
const found = [];
for (const n of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
  if (Number(n) === self) continue;
  try {
    const cmd = fs.readFileSync(`/proc/${n}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    if (/chromium|headless_shell|chrome_crashpad/i.test(cmd)) found.push({ pid: n, cmd: cmd.slice(0, 100) });
  } catch {}
}
if (found.length) { console.error('Chromium running with PDF_WARMUP=false:', found); process.exit(1); }
console.log('no chromium process with default PDF_WARMUP=false');
NODE
log "Chromium not prewarmed under PDF_WARMUP=false"

# 8. Optional authenticated PDF download check (200 + %PDF- magic).
if [ -n "$COOKIE" ] || [ -n "$USERNAME" ]; then
  AUTH_ARGS=()
  if [ -n "$COOKIE" ]; then
    case "$COOKIE" in
      *=*) COOKIE_HEADER="$COOKIE" ;;
      *) COOKIE_HEADER="ee_session=$COOKIE" ;;
    esac
    AUTH_ARGS=(-H "Cookie: $COOKIE_HEADER")
  else
    JAR="$TMP_DIR/cookies.txt"
    # Build JSON safely via node so quotes/backslashes in passwords never break syntax.
    payload=$(node -e 'process.stdout.write(JSON.stringify({username:process.argv[1],password:process.argv[2]}))' "$USERNAME" "$PASSWORD")
    lcode=$(curl -sS -c "$JAR" -b "$JAR" -H 'Content-Type: application/json' -H 'x-requested-with: easily-english' \
      --data "$payload" -o "$TMP_DIR/login.json" -w '%{http_code}' "$BASE/api/auth/login")
    [ "$lcode" = "200" ] || fail "login for $USERNAME failed with HTTP $lcode: $(cat "$TMP_DIR/login.json")"
    AUTH_ARGS=(-b "$JAR")
  fi

  if [ -z "$PDF_PATH" ]; then
    curl -sS "${AUTH_ARGS[@]}" -o "$TMP_DIR/me.json" "$BASE/api/auth/me"
    BANK_ID=$(node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); const b=d.settings?.currentBankId ?? d.banks?.[0]?.id; process.stdout.write(String(b ?? ""))' "$TMP_DIR/me.json")
    TODAY=$(date -u +%F)
    if [ -n "$BANK_ID" ]; then
      PDF_PATH="/api/print/pdf?bankId=${BANK_ID}&date=${TODAY}&ipa=1"
    else
      PDF_PATH="/api/print/pdf?bankId=1&date=${TODAY}&ipa=1"
    fi
  fi

  pcode=$(curl -sS "${AUTH_ARGS[@]}" -o "$TMP_DIR/print.pdf" -w '%{http_code}' "$BASE$PDF_PATH")
  if [ "$pcode" = "200" ]; then
    magic=$(head -c 5 "$TMP_DIR/print.pdf" || true)
    [ "$magic" = "%PDF-" ] || fail "PDF endpoint returned non-%PDF bytes (magic=$magic)"
    pdf_size=$(wc -c < "$TMP_DIR/print.pdf" | tr -d ' ')
    log "PDF download $PDF_PATH returned 200 %PDF- (${pdf_size} bytes)"
  elif [ "$pcode" = "409" ] && grep -q 'NO_WORDS_TO_PRINT' "$TMP_DIR/print.pdf" && [ "${SMOKE_PDF_STRICT:-0}" != "1" ]; then
    log "PDF check skipped: account has 0 words learned on chosen date (409 NO_WORDS_TO_PRINT). Pass --pdf-path with a date having learned words or SMOKE_PDF_STRICT=1 to enforce."
  else
    fail "PDF download $PDF_PATH failed with HTTP $pcode: $(head -c 300 "$TMP_DIR/print.pdf")"
  fi
else
  log "no test username/password or cookie supplied; skipping optional PDF download check"
fi

# 9. Graceful shutdown via docker stop must complete well within Docker's 10s timeout.
t0=$(date +%s%N)
docker stop "$CONTAINER_NAME" >/dev/null
t1=$(date +%s%N)
stop_ms=$(( (t1 - t0) / 1000000 ))
stop_s=$(awk -v ms="$stop_ms" 'BEGIN { printf "%.3f", ms / 1000 }')
exit_code=$(docker inspect --format '{{.State.ExitCode}}' "$CONTAINER_NAME")
log "docker stop took ${stop_ms}ms (${stop_s}s), exit code ${exit_code}"
[ "$stop_ms" -lt 10000 ] || fail "docker stop took ${stop_ms}ms (>= 10s)"
[ "$exit_code" = "0" ] || fail "container exited with non-zero code $exit_code after SIGTERM"

# Remove container + volume now and verify no residue remains.
docker rm "$CONTAINER_NAME" >/dev/null
STARTED=0
docker volume rm "$VOLUME_NAME" >/dev/null
VOLUME_CREATED=0
if docker ps -a --filter "label=ee.smoke.run=$RUN_ID" --format '{{.ID}}' | grep -q .; then
  fail "smoke container still present after cleanup"
fi
if docker volume ls --filter "label=ee.smoke.run=$RUN_ID" --format '{{.Name}}' | grep -q .; then
  fail "smoke volume still present after cleanup"
fi

log "ALL SMOKE CHECKS PASSED for $IMAGE"
