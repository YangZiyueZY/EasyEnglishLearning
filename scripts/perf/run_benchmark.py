#!/usr/bin/env python3
"""HTTP load generator + container resource monitor runner (stdlib only).

Profiles:
  idle      : no traffic, container resource sampling only
  mixed     : concurrent read-only HTTP requests (health/site/home/static, plus
              /api/wordbooks when EE_BENCH_COOKIE is set) + container sampling
  soak-lite : repeated mixed-traffic bursts and idle windows with per-minute medians,
              memory slope, FD/process delta and memory.events deltas

Examples:
  python3 scripts/perf/run_benchmark.py --container easily-english --ssh yangziyue \\
      --base-url http://192.168.1.10:3101 --profile mixed --duration 60 --output-dir test-results/perf --label before
  EE_BENCH_COOKIE="session=..." python3 scripts/perf/run_benchmark.py --profile soak-lite --duration 600

Never hardcodes credentials. Pass login cookies only via EE_BENCH_COOKIE or --cookie.
"""

import argparse
import datetime
import json
import math
import os
import re
import shlex
import statistics
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
LOCAL_MEASURE = os.path.join(SCRIPT_DIR, "measure_container.py")


def percentile(sorted_vals, p):
    if not sorted_vals:
        return None
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    rank = (len(sorted_vals) - 1) * (p / 100.0)
    low = int(math.floor(rank))
    high = min(low + 1, len(sorted_vals) - 1)
    frac = rank - low
    return float(sorted_vals[low] + (sorted_vals[high] - sorted_vals[low]) * frac)


def summarize_requests(records, elapsed_s):
    out = {"total": len(records), "elapsed_s": elapsed_s, "rps": (len(records) / elapsed_s if elapsed_s > 0 else None), "by_label": {}}

    def summarize_group(recs):
        lat = sorted(r["latency_ms"] for r in recs)
        status_counts = {}
        for r in recs:
            key = str(r["status"])
            status_counts[key] = status_counts.get(key, 0) + 1
        ok2xx = sum(v for k, v in status_counts.items() if k.startswith("2"))
        return {
            "count": len(recs),
            "status_counts": status_counts,
            "non_2xx_count": len(recs) - ok2xx,
            "error_count": sum(1 for r in recs if isinstance(r["status"], str)),
            "latency_ms": {
                "min": round(min(lat), 3) if lat else None,
                "mean": round(sum(lat) / len(lat), 3) if lat else None,
                "p50": round(percentile(lat, 50), 3) if lat else None,
                "p95": round(percentile(lat, 95), 3) if lat else None,
                "p99": round(percentile(lat, 99), 3) if lat else None,
                "max": round(max(lat), 3) if lat else None,
            },
        }

    out["overall"] = summarize_group(records)
    labels = sorted({r["label"] for r in records})
    for label in labels:
        out["by_label"][label] = summarize_group([r for r in records if r["label"] == label])
    return out


class Benchmark:
    def __init__(self, args):
        self.args = args
        self.base_url = args.base_url.rstrip("/")
        self.cookie = args.cookie or os.environ.get("EE_BENCH_COOKIE") or None
        self.endpoints = self.discover_endpoints()
        self.records = []
        self.lock = threading.Lock()
        self.stop_event = threading.Event()

    def fetch_once(self, label, path, record=True):
        url = self.base_url + path if path.startswith("/") else path
        headers = {"User-Agent": "ee-perf-benchmark/1.0", "Accept": "*/*"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        req = urllib.request.Request(url, headers=headers, method="GET")
        t0 = time.monotonic()
        status = None
        size = 0
        err = None
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                body = resp.read()
                status = resp.status
                size = len(body)
                if label == "home" and record:
                    return body.decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            status = e.code
            try:
                e.read(4096)
            except Exception:
                pass
            err = "http_error"
        except Exception as e:
            status = type(e).__name__
            err = str(e)[:120]
        latency_ms = (time.monotonic() - t0) * 1000.0
        if record:
            with self.lock:
                self.records.append({"label": label, "status": status, "latency_ms": latency_ms, "bytes": size, "error": err, "ts": time.time()})
        return None

    def discover_endpoints(self):
        html = self.fetch_once("home", "/", record=False) or ""
        assets = []
        for m in re.finditer(r'(?:src|href)="(/[^"]+\.(?:js|css))"', html):
            p = m.group(1)
            if p not in assets and not p.startswith("//"):
                assets.append(p)
        endpoints = [("health", "/api/health"), ("site", "/api/site"), ("home", "/")]
        for a in assets[:2]:
            endpoints.append(("static", a))
        if self.cookie:
            endpoints.append(("wordbooks", "/api/wordbooks"))
        return endpoints

    def traffic_burst(self, duration_s):
        deadline = time.monotonic() + duration_s
        counter = [0]
        c_lock = threading.Lock()

        def worker():
            while time.monotonic() < deadline and not self.stop_event.is_set():
                with c_lock:
                    idx = counter[0]
                    counter[0] += 1
                label, path = self.endpoints[idx % len(self.endpoints)]
                self.fetch_once(label, path, record=True)

        n_workers = max(1, self.args.concurrency)
        threads = [threading.Thread(target=worker, daemon=True) for _ in range(n_workers)]
        t0 = time.monotonic()
        for t in threads:
            t.start()
        for t in threads:
            remaining = max(0.0, deadline - time.monotonic())
            t.join(timeout=remaining + 22)
        return time.monotonic() - t0

    def run_traffic(self, duration_s):
        profile = self.args.profile
        phases = []
        t_start = time.monotonic()
        if profile == "idle":
            phases.append({"phase": "idle", "start_offset_s": 0.0})
            time.sleep(duration_s)
            phases[-1]["end_offset_s"] = time.monotonic() - t_start
        elif profile == "mixed":
            phases.append({"phase": "mixed", "start_offset_s": 0.0})
            elapsed = self.traffic_burst(duration_s)
            phases[-1]["end_offset_s"] = elapsed
        else:  # soak-lite
            burst = max(5.0, self.args.burst_seconds)
            idle = max(1.0, self.args.idle_seconds)
            idx = 0
            while time.monotonic() - t_start < duration_s - 0.2:
                rem = duration_s - (time.monotonic() - t_start)
                b = min(burst, rem)
                if b <= 0.5:
                    break
                p0 = {"phase": "active", "cycle": idx, "start_offset_s": round(time.monotonic() - t_start, 3)}
                self.traffic_burst(b)
                p0["end_offset_s"] = round(time.monotonic() - t_start, 3)
                phases.append(p0)
                rem = duration_s - (time.monotonic() - t_start)
                if rem <= 0.5:
                    break
                w = min(idle, rem)
                q0 = {"phase": "idle", "cycle": idx, "start_offset_s": round(time.monotonic() - t_start, 3)}
                time.sleep(w)
                q0["end_offset_s"] = round(time.monotonic() - t_start, 3)
                phases.append(q0)
                idx += 1
        self.elapsed_traffic_s = time.monotonic() - t_start
        return phases


def start_monitor(args):
    interval = max(1.0, args.interval)
    n_samples = max(2, int(math.ceil(args.duration / interval)) + 1)
    if args.ssh:
        remote_dir = "/tmp/ee-perf"
        subprocess.run(["ssh", "-o", "BatchMode=yes", args.ssh, "mkdir -p " + remote_dir], check=True, timeout=30)
        subprocess.run(["scp", "-o", "BatchMode=yes", LOCAL_MEASURE, args.ssh + ":" + remote_dir + "/measure_container.py"], check=True, timeout=60)
        remote_cmd = "python3 %s --container %s --samples %d --interval %.3f --json-only" % (
            shlex.quote(remote_dir + "/measure_container.py"), shlex.quote(args.container), n_samples, interval,
        )
        cmd = ["ssh", "-o", "BatchMode=yes", args.ssh, remote_cmd]
    else:
        cmd = [sys.executable, LOCAL_MEASURE, "--container", args.container, "--samples", str(n_samples), "--interval", str(interval), "--json-only"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    return proc, n_samples * interval


def collect_monitor(proc, timeout_s):
    try:
        out, err = proc.communicate(timeout=timeout_s)
    except subprocess.TimeoutExpired:
        proc.kill()
        out, err = proc.communicate()
        return {"error": "monitor timed out", "stderr_tail": err[-500:] if err else ""}
    if not out.strip():
        return {"error": "monitor produced no stdout", "stderr_tail": (err or "")[-1000:], "returncode": proc.returncode}
    try:
        return json.loads(out.strip().splitlines()[-1])
    except ValueError as e:
        # Try whole stdout (pretty or multiline)
        try:
            return json.loads(out)
        except ValueError:
            return {"error": "monitor json parse failed: %s" % e, "stdout_tail": out[-500:], "stderr_tail": (err or "")[-500:]}


def linear_slope(points):
    # points: list of (x, y); returns slope dy/dx or None
    pts = [(x, y) for x, y in points if isinstance(y, (int, float))]
    if len(pts) < 2:
        return None
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    mx = sum(xs) / len(xs)
    my = sum(ys) / len(ys)
    denom = sum((x - mx) ** 2 for x in xs)
    if denom == 0:
        return None
    return sum((x - mx) * (y - my) for x, y in pts) / denom


def analyze_soak(monitor, t0_epoch, duration_s):
    samples = (monitor or {}).get("samples") or []
    buckets = {}
    for s in samples:
        minute = int(max(0.0, (s.get("epoch", t0_epoch) - t0_epoch)) // 60)
        buckets.setdefault(minute, []).append(s)
    per_minute = []
    for minute in sorted(buckets.keys()):
        bs = buckets[minute]
        def med(key, sub=None, sub2=None):
            vals = []
            for s in bs:
                v = s.get(key) if sub is None else s.get(sub, {}).get(sub2)
                if isinstance(v, (int, float)):
                    vals.append(v)
            return statistics.median(vals) if vals else None
        per_minute.append({
            "minute": minute,
            "start_offset_s": minute * 60,
            "samples": len(bs),
            "rss_median_bytes": med("rss_bytes"),
            "ws_median_bytes": med("ws", "cgroup", "ws"),
            "swap_median_bytes": med("swap_bytes"),
            "process_count_median": med("process_count"),
            "chromium_median": med("chromium_processes"),
            "fd_median": med("open_fds"),
        })
    rss_slope = linear_slope([(p["minute"], p["rss_median_bytes"]) for p in per_minute])
    ws_slope = linear_slope([(p["minute"], p["ws_median_bytes"]) for p in per_minute])
    ev_first = (samples[0].get("cgroup", {}).get("events", {}) if samples else {})
    ev_last = (samples[-1].get("cgroup", {}).get("events", {}) if samples else {})
    fd_vals = [s.get("open_fds") for s in samples if isinstance(s.get("open_fds"), (int, float))]
    pc_vals = [s.get("process_count") for s in samples if isinstance(s.get("process_count"), (int, float))]
    return {
        "per_minute": per_minute,
        "rss_slope_bytes_per_min": rss_slope,
        "rss_slope_mb_per_hour": (rss_slope * 60 / 1e6) if rss_slope is not None else None,
        "rss_slope_mib_per_hour": (rss_slope * 60 / (1024 ** 2)) if rss_slope is not None else None,
        "ws_slope_mib_per_hour": (ws_slope * 60 / (1024 ** 2)) if ws_slope is not None else None,
        "fd_delta": (fd_vals[-1] - fd_vals[0]) if len(fd_vals) >= 2 else None,
        "process_count_delta": (pc_vals[-1] - pc_vals[0]) if len(pc_vals) >= 2 else None,
        "memory_events_delta": {
            k: (ev_last.get(k, 0) - ev_first.get(k, 0)) if k in ev_last and k in ev_first else None
            for k in ("max", "oom", "oom_kill")
        },
    }


def main():
    ap = argparse.ArgumentParser(description="Run HTTP benchmark and monitor container resources")
    ap.add_argument("--container", default="easily-english")
    ap.add_argument("--base-url", default=os.environ.get("BASE_URL") or os.environ.get("E2E_BASE_URL") or "http://127.0.0.1:3101")
    ap.add_argument("--ssh", default=None, help="SSH host (e.g. yangziyue) to run measure_container.py remotely")
    ap.add_argument("--profile", choices=["idle", "mixed", "soak-lite"], default="mixed")
    ap.add_argument("--duration", type=float, default=60.0)
    ap.add_argument("--output-dir", default="test-results/perf")
    ap.add_argument("--label", default=None, help="Label suffix for output filename, e.g. before/after")
    ap.add_argument("--interval", type=float, default=5.0, help="Resource sample interval seconds (default 5)")
    ap.add_argument("--concurrency", type=int, default=4, help="Concurrent HTTP workers (default 4)")
    ap.add_argument("--burst-seconds", type=float, default=45.0, help="soak-lite active burst seconds")
    ap.add_argument("--idle-seconds", type=float, default=15.0, help="soak-lite idle window seconds")
    ap.add_argument("--cookie", default=None, help="Optional session cookie header value (or set EE_BENCH_COOKIE)")
    args = ap.parse_args()

    os.makedirs(args.output_dir, exist_ok=True)
    bench = Benchmark(args)
    t0_epoch = time.time()
    print("Starting monitor (container=%s, ssh=%s) and benchmark profile=%s duration=%ss" % (args.container, args.ssh, args.profile, args.duration), flush=True)
    mon_proc, expected_mon_s = start_monitor(args)
    t_mon_start = time.time()
    phases = bench.run_traffic(args.duration)
    traffic_end = time.time()
    # Allow monitor to finish its planned samples (at most a few seconds past traffic end)
    mon_timeout = max(15.0, expected_mon_s - (time.time() - t_mon_start) + 25.0)
    monitor = collect_monitor(mon_proc, mon_timeout)

    summary = monitor.get("summary") if isinstance(monitor, dict) else None
    soak_analysis = analyze_soak(monitor, t0_epoch, args.duration) if args.profile == "soak-lite" else None
    result = {
        "tool": "run_benchmark.py",
        "version": 1,
        "profile": args.profile,
        "label": args.label,
        "base_url": args.base_url,
        "container": args.container,
        "ssh": args.ssh,
        "auth_cookie_provided": bool(bench.cookie),
        "requested_duration_s": args.duration,
        "traffic_elapsed_s": bench.elapsed_traffic_s,
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "phases": phases,
        "requests": summarize_requests(bench.records, bench.elapsed_traffic_s),
        "endpoints": [{"label": l, "path": p} for l, p in bench.endpoints],
        "monitor": monitor,
        "resource_summary": summary,
        "soak_analysis": soak_analysis,
    }
    name = args.profile + ("-" + args.label if args.label else "") + ".json"
    out_path = os.path.join(args.output_dir, name)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    r_over = result["requests"]["overall"]
    print("=== Benchmark Summary (%s) ===" % args.profile)
    print("  Requests: %d total, rps=%.2f, non_2xx=%d, errors=%d" % (r_over["count"], result["requests"]["rps"] or 0.0, r_over["non_2xx_count"], r_over["error_count"]))
    print("  Latency ms p50=%s p95=%s p99=%s" % (r_over["latency_ms"]["p50"], r_over["latency_ms"]["p95"], r_over["latency_ms"]["p99"]))
    if summary and summary.get("median"):
        m = summary["median"]
        print("  Resource medians: RSS=%.1f MiB, WS=%.1f MiB, Swap=%.1f MiB, Chromium=%s, Procs=%s, FD=%s" % (
            (m.get("rss_bytes") or 0) / 1048576, (m.get("cgroup_ws") or 0) / 1048576, (m.get("swap_bytes") or 0) / 1048576,
            m.get("chromium_processes"), m.get("process_count"), m.get("open_fds")))
        print("  Events delta:", summary.get("events_delta"))
    if soak_analysis:
        print("  Soak RSS slope: %.3f MiB/h | FD delta=%s | Proc delta=%s | Events delta=%s" % (
            soak_analysis.get("rss_slope_mib_per_hour") or 0.0, soak_analysis.get("fd_delta"),
            soak_analysis.get("process_count_delta"), soak_analysis.get("memory_events_delta")))
    print("Saved:", out_path)


if __name__ == "__main__":
    main()
