#!/usr/bin/env python3
"""Compare before/after container measurements against optimization acceptance targets.

Targets:
  - Chromium resident processes == 0 (median)
  - Sigma RSS <= 150 MB (150,000,000 bytes, median)
  - Working set WS = memory.current - inactive_file <= 120 MiB (125,829,120 bytes, median)
  - Sigma VmSwap <= 20 MB (20,000,000 bytes, median)
  - oom_kill events delta == 0 during measurement

Accepts either measure_container.py JSON or run_benchmark.py JSON (uses its monitor field).
Usage:
  python3 scripts/perf/check_targets.py test-results/perf/baseline-prod-before.json after.json
  python3 scripts/perf/check_targets.py --after after.json --warn-only
"""

import argparse
import json
import sys

MIB = 1024 ** 2
MB = 1000 ** 2


def load_measure(path):
    if not path:
        return None
    with open(path, "r", encoding="utf-8") as f:
        d = json.load(f)
    if "monitor" in d and isinstance(d["monitor"], dict):
        return d["monitor"]
    return d


def med(summary, key):
    if not summary:
        return None
    m = summary.get("median") or {}
    if key in m and m[key] is not None:
        return m[key]
    metrics = summary.get("metrics") or {}
    if key in metrics and isinstance(metrics[key], dict):
        return metrics[key].get("median")
    return None


def fmt_val(v, kind="bytes"):
    if v is None:
        return "n/a"
    if kind == "bytes":
        return "%.2f MiB (%.2f MB)" % (v / MIB, v / MB)
    return str(int(round(v)))


def main():
    ap = argparse.ArgumentParser(description="Check resource optimization targets")
    ap.add_argument("pos", nargs="*", help="Optional positional BEFORE AFTER (or single AFTER)")
    ap.add_argument("--before", default=None)
    ap.add_argument("--after", default=None)
    ap.add_argument("--warn-only", action="store_true", help="Exit 0 even when targets fail")
    ap.add_argument("--rss-limit-bytes", type=int, default=150 * MB)
    ap.add_argument("--ws-limit-bytes", type=int, default=120 * MIB)
    ap.add_argument("--swap-limit-bytes", type=int, default=20 * MB)
    args = ap.parse_args()

    before_path = args.before
    after_path = args.after
    if args.pos:
        if len(args.pos) >= 2:
            before_path = before_path or args.pos[0]
            after_path = after_path or args.pos[1]
        elif not after_path:
            after_path = args.pos[0]
    if not after_path:
        print("Error: provide AFTER json path", file=sys.stderr)
        sys.exit(2)

    before = load_measure(before_path)
    after = load_measure(after_path)
    bs = (before or {}).get("summary")
    asum = (after or {}).get("summary")
    if not asum:
        print("Error: after JSON has no summary (not a measure_container output?)", file=sys.stderr)
        sys.exit(2)

    b_oom_last = None
    if bs:
        b_oom_last = (bs.get("events_last") or {}).get("oom_kill")

    oom_delta = (asum.get("events_delta") or {}).get("oom_kill")
    if oom_delta is None:
        samples = (after or {}).get("samples") or []
        if len(samples) >= 2:
            ev0 = (samples[0].get("cgroup", {}).get("events") or {}).get("oom_kill")
            ev1 = (samples[-1].get("cgroup", {}).get("events") or {}).get("oom_kill")
            if ev0 is not None and ev1 is not None:
                oom_delta = ev1 - ev0
        if oom_delta is None and b_oom_last is not None and (asum.get("events_last") or {}).get("oom_kill") is not None:
            oom_delta = asum["events_last"]["oom_kill"] - b_oom_last

    after_cr_median = med(asum, "chromium_processes")
    after_cr_max = (asum.get("max") or {}).get("chromium_processes")

    gates = [
        ("Chromium 常驻数", "== 0", after_cr_median, 0, "count"),
        ("ΣRSS", "<= %s" % fmt_val(args.rss_limit_bytes), med(asum, "rss_bytes"), args.rss_limit_bytes, "bytes"),
        ("WS (memory.current - inactive_file)", "<= 120.00 MiB (%d bytes)" % args.ws_limit_bytes, med(asum, "cgroup_ws"), args.ws_limit_bytes, "bytes"),
        ("ΣVmSwap", "<= %s" % fmt_val(args.swap_limit_bytes), med(asum, "swap_bytes"), args.swap_limit_bytes, "bytes"),
        ("oom_kill 增量", "== 0", oom_delta, 0, "count"),
    ]

    print("=== Acceptance Target Check (after: %s) ===" % after_path)
    results = []
    for name, target_str, actual, limit, kind in gates:
        if actual is None:
            ok = False
            actual_str = "MISSING"
        else:
            if kind == "count":
                ok = (actual <= limit)
            else:
                ok = (actual <= limit)
            actual_str = fmt_val(actual, kind)
        status = "PASS" if ok else "FAIL"
        results.append(ok)
        b_str = ""
        if bs:
            bval = None
            if name == "Chromium 常驻数":
                bval = med(bs, "chromium_processes")
            elif name == "ΣRSS":
                bval = med(bs, "rss_bytes")
            elif name.startswith("WS"):
                bval = med(bs, "cgroup_ws")
            elif name == "ΣVmSwap":
                bval = med(bs, "swap_bytes")
            b_str = " | before=" + fmt_val(bval, kind)
        print("  [%s] %-34s target %-30s actual %s%s" % (status, name, target_str, actual_str, b_str))
    if after_cr_max is not None and after_cr_median is not None and after_cr_max != after_cr_median:
        print("  note: Chromium process max across samples = %s (gate uses median)" % after_cr_max)

    info_keys = [
        ("process_count", "Total processes", "count"),
        ("rss_anon_bytes", "ΣRssAnon", "bytes"),
        ("pss_bytes", "ΣPSS", "bytes"),
        ("pss_anon_bytes", "ΣPSS_Anon", "bytes"),
        ("uss_bytes", "ΣUSS", "bytes"),
        ("cgroup_memory_current", "memory.current", "bytes"),
        ("cgroup_inactive_file", "inactive_file", "bytes"),
        ("cgroup_anon", "memory.stat anon", "bytes"),
        ("cgroup_file", "memory.stat file", "bytes"),
        ("cgroup_zswapped", "memory.stat zswapped", "bytes"),
        ("open_fds", "Open FDs", "count"),
    ]
    print("\n--- Additional context (before -> after median) ---")
    for k, label, kind in info_keys:
        bv = med(bs, k) if bs else None
        av = med(asum, k)
        delta = ""
        if isinstance(bv, (int, float)) and bv and isinstance(av, (int, float)) and kind == "bytes":
            delta = " (%+.1f%%)" % ((av - bv) / bv * 100.0)
        print("  %-24s %s -> %s%s" % (label, fmt_val(bv, kind) if bs else "n/a", fmt_val(av, kind), delta))

    if not (asum.get("pss_available", True)):
        print("  note: PSS/USS unavailable or partial (smaps_rollup not readable for every process).")
    all_pass = all(results)
    print("\nOVERALL: %s" % ("ALL PASS" if all_pass else "FAIL"))
    if all_pass or args.warn_only:
        sys.exit(0)
    sys.exit(1)


if __name__ == "__main__":
    main()
