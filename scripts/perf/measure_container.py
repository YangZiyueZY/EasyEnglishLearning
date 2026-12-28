#!/usr/bin/env python3
"""Precise container process + cgroup v2 resource collector (Python stdlib only).

Usage:
  python3 measure_container.py --container easily-english --samples 12 --interval 2 --out result.json
  python3 measure_container.py --container easily-english --samples 1 --json-only

All memory values in the JSON output are bytes. Process classification inspects only
comm and the first few argv tokens; environment variables and full URLs are never stored.
"""

import argparse
import datetime
import json
import math
import os
import re
import statistics
import subprocess
import sys
import time

CATEGORIES = ["chromium", "node", "esbuild", "tsx", "pnpm/sh wrapper", "other"]


def parse_meminfo_kb(text):
    out = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        parts = rest.strip().split()
        if parts and parts[0].lstrip("-").isdigit():
            out[key] = int(parts[0]) * 1024
    return out


def read_text(path):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    except OSError:
        return None


def read_kv_ints(text):
    out = {}
    if not text:
        return out
    for line in text.splitlines():
        parts = line.split()
        if len(parts) >= 2:
            try:
                out[parts[0]] = int(parts[1])
            except ValueError:
                pass
    return out


def read_int_file(path):
    txt = read_text(path)
    if txt is None:
        return None
    txt = txt.strip()
    if txt == "max":
        return "max"
    try:
        return int(txt)
    except ValueError:
        return None


def classify(comm, argv):
    comm_l = (comm or "").lower()
    argv0 = os.path.basename(argv[0]) if argv else ""
    argv0_l = argv0.lower()
    joined_head = " ".join(argv[:6]).lower()

    if "chromium" in comm_l or "chrome" in comm_l or "chromium" in argv0_l or "chrome" in argv0_l:
        return "chromium"
    if argv0_l == "esbuild" or argv0_l.startswith("esbuild") or comm_l == "esbuild":
        return "esbuild"
    # pnpm launcher (node .../pnpm.cjs --filter ... start) or shell wrapper
    if argv0_l in ("pnpm", "sh", "bash", "dash", "zsh", "ash") or comm_l in ("sh", "bash", "dash"):
        return "pnpm/sh wrapper"
    if len(argv) > 1 and ("pnpm.cjs" in os.path.basename(argv[1]) or argv[1].endswith("/pnpm.js")):
        return "pnpm/sh wrapper"
    argv1_base = os.path.basename(argv[1]) if len(argv) > 1 else ""
    if argv0_l == "tsx" or argv1_base == "tsx" or ("tsx" in joined_head and argv1_base == "cli.mjs"):
        return "tsx"
    if argv0_l == "node" or comm_l in ("node", "mainthread") or "nodejs" in argv0_l:
        return "node"
    return "other"


def resolve_container_id(container):
    if re.fullmatch(r"[0-9a-fA-F]{64}", container):
        return container.lower()
    try:
        proc = subprocess.run(
            ["docker", "inspect", "-f", "{{.Id}}", container],
            capture_output=True, text=True, timeout=15,
        )
        if proc.returncode == 0:
            cid = proc.stdout.strip()
            if re.fullmatch(r"[0-9a-fA-F]{64}", cid):
                return cid.lower()
    except (OSError, subprocess.SubprocessError):
        pass
    return container.lower()


def find_cgroup_path(full_id, proc_cgroup_line=None):
    root = "/sys/fs/cgroup"
    candidates = []
    if proc_cgroup_line:
        # e.g. "0::/system.slice/docker-<id>.scope"
        parts = proc_cgroup_line.strip().split(":", 2)
        if len(parts) == 3 and parts[0] == "0":
            candidates.append(os.path.join(root, parts[2].lstrip("/")))
    candidates.append(os.path.join(root, "system.slice", "docker-%s.scope" % full_id))
    candidates.append(os.path.join(root, "docker", full_id))
    for cand in candidates:
        if os.path.isfile(os.path.join(cand, "memory.current")):
            return cand
    # Fallback: search /sys/fs/cgroup for a scope directory containing the id
    needle = full_id if len(full_id) >= 12 else full_id
    for dirpath, dirnames, _filenames in os.walk(root):
        depth = dirpath[len(root):].count(os.sep)
        if depth > 5:
            dirnames[:] = []
            continue
        for d in list(dirnames):
            if needle in d.lower():
                full = os.path.join(dirpath, d)
                if os.path.isfile(os.path.join(full, "memory.current")):
                    return full
    return candidates[-2] if candidates else None


def read_cgroup(cgroup_path):
    if not cgroup_path or not os.path.isdir(cgroup_path):
        return {"path": cgroup_path, "error": "cgroup path not found"}
    mem_stat = read_kv_ints(read_text(os.path.join(cgroup_path, "memory.stat")))
    mem_events = read_kv_ints(read_text(os.path.join(cgroup_path, "memory.events")))
    current = read_int_file(os.path.join(cgroup_path, "memory.current"))
    max_v = read_int_file(os.path.join(cgroup_path, "memory.max"))
    peak = read_int_file(os.path.join(cgroup_path, "memory.peak"))
    swap_cur = read_int_file(os.path.join(cgroup_path, "memory.swap.current"))
    inactive_file = mem_stat.get("inactive_file")
    ws = None
    if isinstance(current, int) and isinstance(inactive_file, int):
        ws = current - inactive_file
    return {
        "path": cgroup_path,
        "memory_current": current,
        "memory_max": max_v,
        "memory_peak": peak,
        "memory_swap_current": swap_cur,
        "ws": ws,
        "stat": {k: mem_stat.get(k) for k in ("anon", "file", "inactive_file", "kernel", "zswapped", "shmem", "slab")},
        "events": {k: mem_events.get(k, 0) for k in ("low", "high", "max", "oom", "oom_kill", "oom_group_kill")},
    }


UNIT_BYTES = {
    "b": 1,
    "kib": 1024, "kb": 1024, "k": 1024,
    "mib": 1024 ** 2, "mb": 1024 ** 2, "m": 1024 ** 2,
    "gib": 1024 ** 3, "gb": 1024 ** 3, "g": 1024 ** 3,
    "tib": 1024 ** 4, "tb": 1024 ** 4, "t": 1024 ** 4,
}


def parse_size_to_bytes(s):
    m = re.match(r"^\s*([0-9.]+)\s*([A-Za-z]*)\s*$", s)
    if not m:
        return None
    val = float(m.group(1))
    unit = (m.group(2) or "b").lower()
    mult = UNIT_BYTES.get(unit)
    return int(val * mult) if mult else None


def collect_docker_stats(container):
    try:
        proc = subprocess.run(
            ["docker", "stats", "--no-stream", "--format", "{{.ID}}\t{{.MemUsage}}\t{{.PIDs}}", container],
            capture_output=True, text=True, timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return {"error": str(e)}
    line = proc.stdout.strip().splitlines()[0] if proc.stdout.strip() else ""
    parts = line.split("\t")
    if proc.returncode != 0 or len(parts) < 2:
        return {"error": proc.stderr.strip() or "docker stats failed"}
    usage_parts = parts[1].split("/")
    used_raw = usage_parts[0].strip()
    limit_raw = usage_parts[1].strip() if len(usage_parts) > 1 else None
    pids = None
    if len(parts) >= 3 and parts[2].strip().isdigit():
        pids = int(parts[2].strip())
    return {
        "container": parts[0],
        "mem_usage_raw": used_raw,
        "mem_usage_bytes": parse_size_to_bytes(used_raw),
        "mem_limit_raw": limit_raw,
        "mem_limit_bytes": parse_size_to_bytes(limit_raw) if limit_raw else None,
        "pids": pids,
    }


def is_zombie(pid):
    stat = read_text("/proc/%d/stat" % pid)
    if not stat:
        return True
    idx = stat.rfind(")")
    if idx == -1 or idx + 2 >= len(stat):
        return True
    return stat[idx + 2] == "Z"


def collect_processes(full_id):
    procs = []
    zombie_skipped = 0
    matched_cgroup_line = None
    own_pid = os.getpid()
    try:
        entries = os.listdir("/proc")
    except OSError:
        entries = []
    for entry in entries:
        if not entry.isdigit():
            continue
        pid = int(entry)
        if pid == own_pid:
            continue
        cg = read_text("/proc/%d/cgroup" % pid)
        if not cg or full_id not in cg.lower():
            continue
        if matched_cgroup_line is None:
            for line in cg.splitlines():
                if line.startswith("0::") and full_id in line.lower():
                    matched_cgroup_line = line
                    break
        if is_zombie(pid):
            zombie_skipped += 1
            continue
        comm = (read_text("/proc/%d/comm" % pid) or "").strip()
        raw_cmd = b""
        try:
            with open("/proc/%d/cmdline" % pid, "rb") as f:
                raw_cmd = f.read(1024)
        except OSError:
            pass
        argv = [p.decode("utf-8", errors="replace") for p in raw_cmd.split(b"\0") if p][:6]
        category = classify(comm, argv)

        st = None
        st_text = read_text("/proc/%d/status" % pid)
        if st_text is not None:
            st = parse_meminfo_kb(st_text)
        rss = st.get("VmRSS") if st else None
        rss_anon = st.get("RssAnon") if st else None
        swap = st.get("VmSwap") if st else None

        pss = pss_anon = pss_file = uss = None
        sr = read_text("/proc/%d/smaps_rollup" % pid)
        smaps_ok = False
        if sr is not None:
            sm = parse_meminfo_kb(sr)
            if "Pss" in sm or "Private_Clean" in sm:
                smaps_ok = True
                pss = sm.get("Pss", 0)
                pss_anon = sm.get("Pss_Anon", 0)
                pss_file = sm.get("Pss_File", 0)
                uss = sm.get("Private_Clean", 0) + sm.get("Private_Dirty", 0)

        fd_count = None
        try:
            fd_count = len(os.listdir("/proc/%d/fd" % pid))
        except OSError:
            fd_count = None

        ppid = 0
        if st and st_text:
            for line in st_text.splitlines():
                if line.startswith("PPid:"):
                    try:
                        ppid = int(line.split()[1])
                    except (IndexError, ValueError):
                        pass

        procs.append({
            "pid": pid,
            "ppid": ppid,
            "comm": comm[:64],
            "category": category,
            "rss_bytes": rss,
            "rss_anon_bytes": rss_anon,
            "swap_bytes": swap,
            "pss_bytes": pss,
            "pss_anon_bytes": pss_anon,
            "pss_file_bytes": pss_file,
            "uss_bytes": uss,
            "smaps_readable": smaps_ok,
            "fd_count": fd_count,
        })
    procs.sort(key=lambda p: p["pid"])
    return procs, zombie_skipped, matched_cgroup_line


# Node one-liner executed inside the container only when host-side smaps_rollup is
# restricted by ptrace_scope. Reads only /proc, never env vars or full URLs.
EXEC_NODE_SCRIPT = r"""
const fs = require('fs');
const out = [];
let zombie = 0;
function kb(text, key) {
  const m = new RegExp(key + ':\\s+(\\d+)').exec(text);
  return m ? parseInt(m[1], 10) * 1024 : null;
}
for (const e of fs.readdirSync('/proc')) {
  if (!/^\d+$/.test(e)) continue;
  const pid = +e;
  if (pid === process.pid) continue;
  try {
    const stat = fs.readFileSync('/proc/' + e + '/stat', 'utf8');
    const tail = stat.slice(stat.lastIndexOf(')') + 2);
    if (tail[0] === 'Z') { zombie++; continue; }
    const stText = fs.readFileSync('/proc/' + e + '/status', 'utf8');
    const comm = fs.readFileSync('/proc/' + e + '/comm', 'utf8').trim();
    const mpp = /PPid:\s+(\d+)/.exec(stText);
    let argv = [];
    try {
      const raw = fs.readFileSync('/proc/' + e + '/cmdline');
      argv = raw.toString('utf8').split('\u0000').filter(Boolean).slice(0, 6).map(s => s.slice(0, 120));
    } catch (_) {}
    let smapsOk = false, pss = null, pssAnon = null, pssFile = null, uss = null;
    try {
      const sr = fs.readFileSync('/proc/' + e + '/smaps_rollup', 'utf8');
      if (sr.includes('Pss:')) {
        smapsOk = true;
        pss = kb(sr, 'Pss') || 0;
        pssAnon = kb(sr, 'Pss_Anon') || 0;
        pssFile = kb(sr, 'Pss_File') || 0;
        uss = (kb(sr, 'Private_Clean') || 0) + (kb(sr, 'Private_Dirty') || 0);
      }
    } catch (_) {}
    let fdCount = null;
    try { fdCount = fs.readdirSync('/proc/' + e + '/fd').length; } catch (_) {}
    out.push({
      pid, ppid: mpp ? +mpp[1] : 0, comm, argv,
      rss: kb(stText, 'VmRSS'), rssAnon: kb(stText, 'RssAnon'), swap: kb(stText, 'VmSwap'),
      pss, pssAnon, pssFile, uss, smapsOk, fdCount
    });
  } catch (_) {}
}
out.sort((a, b) => a.pid - b.pid);
process.stdout.write(JSON.stringify({ zombie, procs: out }));
"""


def collect_processes_exec(container):
    try:
        res = subprocess.run(
            ["docker", "exec", container, "node", "-e", EXEC_NODE_SCRIPT],
            capture_output=True, text=True, timeout=20,
        )
    except (OSError, subprocess.SubprocessError) as e:
        return None, 0, None, str(e)
    if res.returncode != 0 or not res.stdout.strip():
        return None, 0, None, res.stderr.strip() or "docker exec failed"
    try:
        data = json.loads(res.stdout)
    except ValueError as e:
        return None, 0, None, "invalid exec json: %s" % e
    procs = []
    for p in data.get("procs", []):
        procs.append({
            "pid": p["pid"],
            "ppid": p["ppid"],
            "comm": (p.get("comm") or "")[:64],
            "category": classify(p.get("comm") or "", p.get("argv") or []),
            "rss_bytes": p["rss"],
            "rss_anon_bytes": p["rssAnon"],
            "swap_bytes": p["swap"],
            "pss_bytes": p["pss"],
            "pss_anon_bytes": p["pssAnon"],
            "pss_file_bytes": p["pssFile"],
            "uss_bytes": p["uss"],
            "smaps_readable": p["smapsOk"],
            "fd_count": p["fdCount"],
        })
    return procs, data.get("zombie", 0), None, None


def take_sample(container, full_id, with_docker_stats=False, proc_mode="host"):
    ts_epoch = time.time()
    if proc_mode == "exec":
        procs, zombie_skipped, cg_line, exec_err = collect_processes_exec(container)
        if procs is None:
            procs, zombie_skipped, cg_line = [], 0, None
            exec_error = exec_err
        else:
            exec_error = None
    else:
        procs, zombie_skipped, cg_line = collect_processes(full_id)
        exec_error = None
    cgroup_path = find_cgroup_path(full_id, cg_line)
    cgroup = read_cgroup(cgroup_path)

    cat_counts = {c: 0 for c in CATEGORIES}
    cat_rss = {c: 0 for c in CATEGORIES}
    for p in procs:
        cat_counts[p["category"]] = cat_counts.get(p["category"], 0) + 1
        cat_rss[p["category"]] = cat_rss.get(p["category"], 0) + (p["rss_bytes"] or 0)

    smaps_ok = sum(1 for p in procs if p["smaps_readable"])
    fd_ok = sum(1 for p in procs if p["fd_count"] is not None)
    pss_complete = len(procs) > 0 and smaps_ok == len(procs)

    def sum_field(key):
        vals = [p[key] for p in procs if p[key] is not None]
        return sum(vals) if vals else (0 if key in ("rss_bytes", "rss_anon_bytes", "swap_bytes") else None)

    main_proc = procs[0] if procs else None
    sample = {
        "proc_mode": proc_mode,
        "timestamp": datetime.datetime.fromtimestamp(ts_epoch, tz=datetime.timezone.utc).isoformat(),
        "epoch": ts_epoch,
        "process_count": len(procs),
        "main_process_count": 1 if main_proc else 0,
        "main_pid": main_proc["pid"] if main_proc else None,
        "zombie_skipped": zombie_skipped,
        "rss_bytes": sum_field("rss_bytes"),
        "rss_anon_bytes": sum_field("rss_anon_bytes"),
        "swap_bytes": sum_field("swap_bytes"),
        "pss_bytes": sum(p["pss_bytes"] or 0 for p in procs if p["smaps_readable"]) if smaps_ok else None,
        "pss_anon_bytes": sum(p["pss_anon_bytes"] or 0 for p in procs if p["smaps_readable"]) if smaps_ok else None,
        "pss_file_bytes": sum(p["pss_file_bytes"] or 0 for p in procs if p["smaps_readable"]) if smaps_ok else None,
        "uss_bytes": sum(p["uss_bytes"] or 0 for p in procs if p["smaps_readable"]) if smaps_ok else None,
        "pss_available": pss_complete,
        "smaps_readable_processes": smaps_ok,
        "chromium_processes": cat_counts["chromium"],
        "open_fds": sum(p["fd_count"] for p in procs if p["fd_count"] is not None) if fd_ok else None,
        "fd_readable_processes": fd_ok,
        "category_counts": cat_counts,
        "category_rss_bytes": cat_rss,
        "cgroup": cgroup,
        "processes": procs,
    }
    if with_docker_stats:
        sample["docker_stats"] = collect_docker_stats(container)
    if exec_error:
        sample["exec_error"] = exec_error
    return sample


def compute_stats(values):
    vals = [v for v in values if isinstance(v, (int, float))]
    if not vals:
        return {"median": None, "mean": None, "max": None, "min": None, "first": None, "last": None}
    return {
        "median": statistics.median(vals),
        "mean": sum(vals) / len(vals),
        "max": max(vals),
        "min": min(vals),
        "first": values[0] if isinstance(values[0], (int, float)) else vals[0],
        "last": values[-1] if isinstance(values[-1], (int, float)) else vals[-1],
    }


def build_summary(samples, duration_s, container_id):
    cg_path_fn = lambda s: s.get("cgroup", {})
    stat_fn = lambda s: s.get("cgroup", {}).get("stat", {})
    ev_fn = lambda s: s.get("cgroup", {}).get("events", {})

    series = {
        "process_count": [s["process_count"] for s in samples],
        "main_process_count": [s["main_process_count"] for s in samples],
        "rss_bytes": [s["rss_bytes"] for s in samples],
        "rss_anon_bytes": [s["rss_anon_bytes"] for s in samples],
        "swap_bytes": [s["swap_bytes"] for s in samples],
        "chromium_processes": [s["chromium_processes"] for s in samples],
        "open_fds": [s["open_fds"] for s in samples],
        "cgroup_memory_current": [cg_path_fn(s).get("memory_current") for s in samples],
        "cgroup_inactive_file": [stat_fn(s).get("inactive_file") for s in samples],
        "cgroup_ws": [cg_path_fn(s).get("ws") for s in samples],
        "cgroup_anon": [stat_fn(s).get("anon") for s in samples],
        "cgroup_file": [stat_fn(s).get("file") for s in samples],
        "cgroup_kernel": [stat_fn(s).get("kernel") for s in samples],
        "cgroup_zswapped": [stat_fn(s).get("zswapped") for s in samples],
        "cgroup_memory_swap_current": [cg_path_fn(s).get("memory_swap_current") for s in samples],
    }
    pss_available = all(s.get("pss_available") for s in samples) and len(samples) > 0
    for k in ("pss_bytes", "pss_anon_bytes", "pss_file_bytes", "uss_bytes"):
        series[k] = [s[k] for s in samples] if pss_available else [None for _ in samples]

    metrics = {k: compute_stats(v) for k, v in series.items()}
    summary = {
        "samples_count": len(samples),
        "duration_s": duration_s,
        "container_id": container_id,
        "pss_available": pss_available,
        "smaps_readable_processes_last": samples[-1]["smaps_readable_processes"] if samples else 0,
        "metrics": metrics,
        "median": {k: v["median"] for k, v in metrics.items()},
        "mean": {k: v["mean"] for k, v in metrics.items()},
        "max": {k: v["max"] for k, v in metrics.items()},
        "min": {k: v["min"] for k, v in metrics.items()},
        "last": {k: v["last"] for k, v in metrics.items()},
        "events_delta": {},
    }
    if samples:
        ev0 = ev_fn(samples[0])
        ev1 = ev_fn(samples[-1])
        for key in ("max", "oom", "oom_kill"):
            if ev0.get(key) is not None and ev1.get(key) is not None:
                summary["events_delta"][key] = ev1[key] - ev0[key]
        summary["events_last"] = ev1
    return summary


def mib(b):
    return ("%.2f MiB (%.1f MB)" % (b / (1024 ** 2), b / 1e6)) if isinstance(b, (int, float)) else "n/a"


def human_summary(result):
    s = result["summary"]
    med = s["median"]
    last = result["samples"][-1] if result["samples"] else {}
    lines = []
    lines.append("=== Container Resource Summary: %s (%s) ===" % (result["container"], s.get("container_id", "")[:12]))
    lines.append("Samples: %s over %.1fs | PSS/smaps fully readable: %s" % (s["samples_count"], s["duration_s"], s["pss_available"]))
    if result.get("proc_mode"):
        lines.append("Process read mode: %s" % result.get("proc_mode"))
    rows = [
        ("Total processes (non-zombie)", "process_count"),
        ("Main processes", "main_process_count"),
        ("Chromium processes", "chromium_processes"),
        ("ΣRSS", "rss_bytes"),
        ("ΣRssAnon", "rss_anon_bytes"),
        ("ΣPSS", "pss_bytes"),
        ("ΣPSS_Anon", "pss_anon_bytes"),
        ("ΣUSS", "uss_bytes"),
        ("ΣVmSwap", "swap_bytes"),
        ("Open FDs (readable procs)", "open_fds"),
        ("cgroup memory.current", "cgroup_memory_current"),
        ("cgroup inactive_file", "cgroup_inactive_file"),
        ("cgroup working set (WS)", "cgroup_ws"),
        ("memory.stat anon", "cgroup_anon"),
        ("memory.stat file", "cgroup_file"),
        ("memory.stat kernel", "cgroup_kernel"),
        ("memory.stat zswapped", "cgroup_zswapped"),
        ("memory.swap.current", "cgroup_memory_swap_current"),
    ]
    count_keys = ("process_count", "main_process_count", "chromium_processes", "open_fds")
    for label, key in rows:
        m = med.get(key)
        v = ("%.0f" % m) if isinstance(m, (int, float)) and key in count_keys else (mib(m) if isinstance(m, (int, float)) else "n/a")
        lines.append("  %-30s median=%s" % (label + ":", v))
    if not s["pss_available"]:
        lines.append("  NOTE: smaps_rollup not readable for all processes (host ptrace_scope/permissions); PSS/USS omitted rather than reported as false 0.")
    cg = last.get("cgroup", {})
    lines.append("  memory.max=%s memory.peak=%s path=%s" % (cg.get("memory_max"), mib(cg.get("memory_peak")) if isinstance(cg.get("memory_peak"), int) else cg.get("memory_peak"), cg.get("path")))
    lines.append("  memory.events last=%s delta=%s" % (s.get("events_last"), s.get("events_delta")))
    cat_c = last.get("category_counts", {})
    cat_r = last.get("category_rss_bytes", {})
    lines.append("  By category (last sample count / RSS):")
    for c in CATEGORIES:
        lines.append("    %-16s %4s procs  %s" % (c, cat_c.get(c, 0), mib(cat_r.get(c, 0))))
    ds = result.get("docker_stats") or last.get("docker_stats")
    if ds:
        lines.append("  docker stats: %s (%s) pids=%s" % (ds.get("mem_usage_raw"), mib(ds.get("mem_usage_bytes")), ds.get("pids")))
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="Container process and cgroup v2 memory sampler")
    ap.add_argument("--container", required=True, help="Container name or ID")
    ap.add_argument("--samples", type=int, default=10, help="Number of samples (default 10)")
    ap.add_argument("--interval", type=float, default=2.0, help="Seconds between sample starts (default 2)")
    ap.add_argument("--out", default=None, help="Write JSON output to this path")
    ap.add_argument("--json-only", action="store_true", help="Print only JSON to stdout")
    ap.add_argument("--proc-mode", choices=["auto", "host", "exec"], default="auto",
                    help="auto: host /proc, falling back to 'docker exec' when smaps_rollup is unreadable from host (default)")
    args = ap.parse_args()

    samples_n = max(1, args.samples)
    full_id = resolve_container_id(args.container)
    proc_mode = args.proc_mode
    if proc_mode == "auto":
        # Probe one host sample: if container procs exist and none of their smaps_rollup
        # can be read from the host (typical ptrace_scope=1 across user boundaries),
        # use same-user /proc via docker exec so PSS/USS are exact rather than guessed.
        probe, _, _ = collect_processes(full_id)
        if probe and sum(1 for p in probe if p["smaps_readable"]) < len(probe):
            exec_probe, _, _, err = collect_processes_exec(args.container)
            proc_mode = "exec" if exec_probe and all(p["smaps_readable"] for p in exec_probe) else "host"
        else:
            proc_mode = "host"
    samples = []
    t_start = time.monotonic()
    docker_stats = None
    for i in range(samples_n):
        t0 = time.monotonic()
        s = take_sample(args.container, full_id, with_docker_stats=(i == 0 or i == samples_n - 1), proc_mode=proc_mode)
        if i == 0:
            docker_stats = s.get("docker_stats")
        samples.append(s)
        if i < samples_n - 1:
            sleep_for = args.interval - (time.monotonic() - t0)
            if sleep_for > 0:
                time.sleep(sleep_for)
    duration_s = time.monotonic() - t_start
    summary = build_summary(samples, duration_s, full_id)
    result = {
        "tool": "measure_container.py",
        "version": 1,
        "container": args.container,
        "container_id": full_id,
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "interval_s": args.interval,
        "proc_mode": proc_mode,
        "docker_stats": docker_stats,
        "samples": samples,
        "summary": summary,
    }
    if args.out:
        out_dir = os.path.dirname(os.path.abspath(args.out))
        os.makedirs(out_dir, exist_ok=True)
        with open(args.out, "w", encoding="utf-8") as f:
            json.dump(result, f, ensure_ascii=False, indent=2)
    if args.json_only:
        print(json.dumps(result, ensure_ascii=False))
    else:
        print(human_summary(result))
        if args.out:
            print("Saved JSON to %s" % args.out)


if __name__ == "__main__":
    main()
