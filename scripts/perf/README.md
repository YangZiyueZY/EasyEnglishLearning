# Resource Performance & Acceptance Scripts

## 1. Exact container resource collector (`measure_container.py`)
- Pure Python 3 stdlib. Reports bytes. Sums non-zombie processes matched via `/proc/<pid>/cgroup` by full container ID.
- Fields: process count, main process count, ΣRSS, ΣRssAnon, ΣVmSwap, ΣPSS, ΣPSS_Anon, ΣPSS_File, ΣUSS, FD count, Chromium count, per-category breakdown (chromium / node / esbuild / tsx / pnpm-sh wrapper / other).
- cgroup v2: `memory.current`, `memory.max`, `memory.peak`, `memory.swap.current`, `memory.stat` (anon/file/inactive_file/kernel/zswapped), `memory.events` (max/oom/oom_kill), WS = `memory.current - inactive_file`, plus `docker stats --no-stream`.
- Process read mode: `--proc-mode auto` (default) tries host `/proc/<pid>/smaps_rollup`; when ptrace_scope prevents cross-user smaps reads on the host, it falls back to `docker exec <container> node -e ...` using the container's own `node` (same user -> full smaps_rollup readable, exact PSS/USS, zero leftover processes inside container). Override with `--proc-mode host` or `--proc-mode exec`.
- Privacy: never reads or stores env vars; only first few argv tokens for classification, not persisted in process output.

```bash
python3 scripts/perf/measure_container.py --container easily-english --samples 12 --interval 2 --out result.json
python3 scripts/perf/measure_container.py --container easily-english --json-only
```

## 2. Benchmark runner (`run_benchmark.py`)
- `--profile idle|mixed|soak-lite`
- `mixed`: concurrent read-only requests (`/api/health`, `/api/site`, `/`, auto-discovered main JS/CSS static chunks, and `/api/wordbooks` when `EE_BENCH_COOKIE` or `--cookie` is supplied) measuring p50/p95/p99, status codes, RPS, while monitoring container resources.
- `soak-lite`: alternating active bursts (`--burst-seconds`, default 45s) and idle windows (`--idle-seconds`, default 15s), recording per-minute medians, RSS/WS slope per hour, FD & process count delta, and `memory.events` deltas.
- Remote monitoring: pass `--ssh yangziyue` — script uploads `measure_container.py` to `/tmp/ee-perf/` and samples remotely.

```bash
# Remote after-deployment mixed benchmark (replace with new container name/port):
EE_BENCH_COOKIE='session=...' python3 scripts/perf/run_benchmark.py \
  --container easily-english --ssh yangziyue --base-url http://127.0.0.1:3101 \
  --profile mixed --duration 120 --interval 5 --label after --output-dir test-results/perf

# Soak-lite (e.g. 30 min = 1800s):
python3 scripts/perf/run_benchmark.py --container easily-english --ssh yangziyue \
  --base-url http://127.0.0.1:3101 --profile soak-lite --duration 1800 --interval 10 --label after
```

## 3. Acceptance gate check (`check_targets.py`)
```bash
python3 scripts/perf/check_targets.py test-results/perf/baseline-prod-before.json test-results/perf/mixed-after.json
# Add --warn-only during dry runs (exit 0 even on FAIL).
```
Targets: Chromium median == 0, ΣRSS median <= 150 MB (150,000,000 B), WS median <= 120 MiB (125,829,120 B), ΣVmSwap median <= 20 MB (20,000,000 B), oom_kill delta == 0.

## 4. Playwright frontend resource tests
Run ONLY against staging / new deployment (registers a disposable test user; never run against legacy production):
```bash
BASE_URL=http://127.0.0.1:3101 pnpm exec playwright test --config playwright.perf.config.ts
```
