// Shared helpers for ops scripts (wrangler.jsonc parsing, CLI args, wrangler child processes).
// No npm dependencies; requires Node.js 22+ (scripts themselves run on Node 24 / node:sqlite).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WORKER_DIR = path.join(REPO_ROOT, 'apps', 'worker');
export const WRANGLER_CONFIG_PATH = path.join(WORKER_DIR, 'wrangler.jsonc');
export const MIGRATION_DIR = path.join(REPO_ROOT, 'data', 'migration');

/** Strip // and /* *\/ comments and trailing commas from JSONC without touching string contents. */
export function stripJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') { out += text[i + 1] ?? ''; i++; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (ch === '/' && text[i + 1] === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += ch;
  }
  let result = '';
  inString = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      result += ch;
      if (ch === '\\') { result += out[i + 1] ?? ''; i++; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; result += ch; continue; }
    if (ch === ',') {
      let k = i + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    result += ch;
  }
  return result;
}

export function readWranglerJsonc() {
  return JSON.parse(stripJsonc(fs.readFileSync(WRANGLER_CONFIG_PATH, 'utf8')));
}

/**
 * Resolve the resource names/bindings for `production` (top-level config) or a named env (e.g. staging).
 * Bindings and vars are not inherited by named environments, so they are read from the env block itself.
 */
export function loadWranglerTarget(env) {
  if (!env) throw new Error('缺少 --env <production|staging>');
  const raw = readWranglerJsonc();
  const isProd = env === 'production';
  const target = isProd ? raw : raw.env?.[env];
  if (!target) {
    const names = Object.keys(raw.env ?? {}).join(', ') || '(无)';
    throw new Error(`wrangler.jsonc 没有 env.${env}（可选：production, ${names}）`);
  }
  const d1 = (target.d1_databases ?? [])[0];
  const r2 = (target.r2_buckets ?? [])[0];
  const queue = (target.queues?.producers ?? [])[0];
  const workflow = (target.workflows ?? [])[0];
  const assets = target.assets ?? raw.assets;
  if (!d1?.database_name) throw new Error(`env ${env} 未配置 d1_databases`);
  if (!r2?.bucket_name) throw new Error(`env ${env} 未配置 r2_buckets`);
  if (!workflow?.name) throw new Error(`env ${env} 未配置 workflows`);
  return {
    env,
    isProd,
    raw,
    target,
    workerName: target.name ?? raw.name,
    d1DatabaseName: d1.database_name,
    d1Binding: d1.binding ?? 'DB',
    r2BucketName: r2.bucket_name,
    r2Binding: r2.binding ?? 'STORAGE',
    queueName: queue?.queue ?? null,
    queueBinding: queue?.binding ?? null,
    workflowName: workflow.name,
    workflowBinding: workflow.binding ?? null,
    assetsDir: assets?.directory ? path.resolve(WORKER_DIR, assets.directory) : null,
    // Wrangler has no env block for production; top-level config is selected with --env="".
    wranglerEnvArgs: isProd ? ['--env', ''] : ['--env', env],
  };
}

/** Tiny argv parser: --flag, --key value, --key=value; repeatable keys collect into arrays. */
export function parseArgs(argv, { repeatable = [] } = {}) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) { args._.push(token); continue; }
    let key = token.slice(2);
    let value;
    const eq = key.indexOf('=');
    if (eq !== -1) { value = key.slice(eq + 1); key = key.slice(0, eq); }
    if (value === undefined) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { value = next; i++; } else value = true;
    }
    const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (repeatable.includes(key)) (args[camel] ??= []).push(value);
    else args[camel] = value;
  }
  return args;
}

export function csvList(value) {
  if (typeof value !== 'string' || value.trim() === '') return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

export function shellQuote(value) {
  const s = String(value);
  if (s === '') return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, `'\\''`) + "'";
}

export function formatCommand(parts) {
  return parts.map(shellQuote).join(' ');
}

export function wranglerBinary() {
  const local = path.join(WORKER_DIR, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
  return fs.existsSync(local) ? local : 'wrangler';
}

/** Run wrangler from apps/worker. Inherits stdio when `quiet` is false. */
export function runWrangler(args, { capture = false, force = false, cwd = WORKER_DIR } = {}) {
  const bin = wranglerBinary();
  const finalArgs = force ? [...args, '--force'] : args;
  const result = spawnSync(bin, finalArgs, {
    cwd,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
    env: process.env,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export function sha256File(filePath) {
  // Small helper for manifests; Node's crypto is fine in ops scripts (not Worker runtime).
  return import('node:crypto').then(({ createHash }) => {
    const hash = createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
  });
}

export function repoRelative(filePath) {
  return path.relative(REPO_ROOT, filePath).split(path.sep).join('/');
}

/** Create an ops output directory that holds user data and force-ignore it from git (nested .gitignore). */
export function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '*\n');
  return dir;
}

export function fail(message, code = 1) {
  console.error(`\n✗ ${message}`);
  process.exit(code);
}

export function warn(message) {
  console.warn(`! ${message}`);
}
