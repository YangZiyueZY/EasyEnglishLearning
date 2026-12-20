#!/usr/bin/env node
// Validate the 81 official wordbook zips and upload them + manifest.json to R2.
//
// Key layout consumed by the Worker (apps/worker/src/services/wordbookImport.ts):
//   wordbooks/manifest.json                 <- data/source-books/manifest.json (schemaVersion 2, uploaded LAST)
//   wordbooks/<slug>/<version>.zip          <- data/source-books/<zip from manifest.zipUrl>
//
// Usage:
//   node scripts/upload-wordbooks-to-r2.mjs --env staging            # validate + write/print command list (no network)
//   node scripts/upload-wordbooks-to-r2.mjs --env staging --execute  # upload zips, then manifest
//   node scripts/upload-wordbooks-to-r2.mjs --env staging --execute --verify  # re-download and compare sha256
//   node scripts/upload-wordbooks-to-r2.mjs --env production --execute
// Options: --manifest data/source-books/manifest.json, --only slug1,slug2, --allow-count-mismatch, --verify
//
// No real Cloudflare credentials are read here; wrangler uses its own login / CLOUDFLARE_API_TOKEN.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  REPO_ROOT,
  MIGRATION_DIR,
  WORKER_DIR,
  loadWranglerTarget,
  parseArgs,
  csvList,
  shellQuote,
  runWrangler,
  repoRelative,
  ensurePrivateDir,
  fail,
  warn,
} from './lib/wrangler-config.mjs';

const MANIFEST_KEY = 'wordbooks/manifest.json';
const EXPECTED_BOOKS = 81;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.env || typeof args.env !== 'string') {
  console.log('用法: node scripts/upload-wordbooks-to-r2.mjs --env <production|staging> [--execute] [--verify] [--manifest data/source-books/manifest.json] [--only slug1,slug2] [--allow-count-mismatch]');
  process.exit(args.help ? 0 : 1);
}
const target = loadWranglerTarget(args.env);
const execute = Boolean(args.execute);
const verify = Boolean(args.verify);
const manifestPath = path.resolve(REPO_ROOT, typeof args.manifest === 'string' ? args.manifest : 'data/source-books/manifest.json');
const only = new Set(csvList(args.only));
const envArgs = target.isProd ? [] : ['--env', args.env];
const bucket = target.r2BucketName;

function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}
function zipKey(book) { return `wordbooks/${book.slug}/${book.version}.zip`; }
function objectPath(key) { return `${bucket}/${key}`; }

if (!fs.existsSync(manifestPath)) fail(`manifest 不存在: ${repoRelative(manifestPath)}`);
const manifestBytes = fs.readFileSync(manifestPath);
let manifest;
try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch (error) { fail(`manifest JSON 解析失败: ${error.message}`); }
if (manifest.schemaVersion !== 2) fail(`manifest.schemaVersion 必须为 2（当前 ${String(manifest.schemaVersion)}）`);
if (!Array.isArray(manifest.books) || manifest.books.length === 0) fail('manifest.books 必须是非空数组');
if (manifest.books.length !== EXPECTED_BOOKS && !args.allowCountMismatch) {
  fail(`manifest 包含 ${manifest.books.length} 本，预期 ${EXPECTED_BOOKS} 本。确认这是完整发布时加 --allow-count-mismatch。`);
}

// 1) Validate every book before uploading anything (slug/version safety, size, sha256).
const seenSlugs = new Set();
const seenKeys = new Set();
const books = [];
let totalBytes = 0;
for (const [index, book] of manifest.books.entries()) {
  const where = `books[${index}]`;
  if (typeof book?.slug !== 'string' || typeof book?.version !== 'string' || typeof book?.zipUrl !== 'string') {
    fail(`${where} 缺少 slug / version / zipUrl`);
  }
  if (!SAFE_SEGMENT.test(book.slug) || book.slug.includes('..')) fail(`${where}.slug 不安全: ${book.slug}`);
  if (!SAFE_SEGMENT.test(book.version) || book.version.includes('..')) fail(`${where}.version 不安全: ${book.version}`);
  if (seenSlugs.has(book.slug)) fail(`manifest 中 slug 重复: ${book.slug}`);
  seenSlugs.add(book.slug);
  const key = zipKey(book);
  if (seenKeys.has(key)) fail(`R2 key 重复: ${key}`);
  seenKeys.add(key);
  if (/^[a-z]+:\/\//i.test(book.zipUrl) || path.isAbsolute(book.zipUrl)) fail(`${where}.zipUrl 必须是仓库内相对路径: ${book.zipUrl}`);
  const zipPath = path.resolve(REPO_ROOT, book.zipUrl);
  const inside = path.relative(REPO_ROOT, zipPath);
  if (inside.startsWith('..') || path.isAbsolute(inside)) fail(`${where}.zipUrl 越出仓库: ${book.zipUrl}`);
  if (!fs.existsSync(zipPath)) fail(`${where}.zipUrl 指向的 zip 不存在: ${book.zipUrl}`);
  const stat = fs.statSync(zipPath);
  if (Number(book.fileSize) !== stat.size) fail(`${book.slug}: fileSize=${book.fileSize} 与实际 ${stat.size} 不符 (${book.zipUrl})`);
  if (typeof book.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(book.sha256)) fail(`${book.slug}: sha256 字段无效`);
  const actualSha = sha256File(zipPath);
  if (actualSha.toLowerCase() !== book.sha256.toLowerCase()) fail(`${book.slug}: sha256 不匹配（manifest=${book.sha256}, actual=${actualSha}）`);
  totalBytes += stat.size;
  books.push({ ...book, zipPath });
}
if (only.size > 0) {
  for (const slug of only) if (!seenSlugs.has(slug)) fail(`--only 指定了 manifest 中不存在的 slug: ${slug}`);
}
const selected = only.size > 0 ? books.filter((book) => only.has(book.slug)) : books;
const uploadManifest = only.size === 0;

// 2) Build the exact wrangler r2 object put command list (zips first, manifest LAST so the
//    published manifest never points at objects that have not been uploaded yet).
const cliEnv = envArgs.join(' ');
const workerRelative = (p) => path.relative(WORKER_DIR, p).split(path.sep).join('/');
const putCommands = selected.map((book) =>
  `wrangler r2 object put ${shellQuote(objectPath(zipKey(book)))} --file ${shellQuote(workerRelative(book.zipPath))} --remote --content-type application/zip -y${cliEnv ? ' ' + cliEnv : ''}`,
);
if (uploadManifest) {
  putCommands.push(`wrangler r2 object put ${shellQuote(objectPath(MANIFEST_KEY))} --file ${shellQuote(workerRelative(manifestPath))} --remote --content-type application/json -y${cliEnv ? ' ' + cliEnv : ''}`);
}
const commandLines = [
  `# R2 upload for ${target.env}: bucket ${bucket} (${selected.length} zip${uploadManifest ? ' + manifest' : ''})`,
  `# Worker: ${target.workerName}. Run from apps/worker:  cd apps/worker`,
  target.isProd ? '# production is the top-level wrangler.jsonc environment (no --env flag)' : `# uses --env ${args.env}`,
  '# Zips first, then wordbooks/manifest.json (published last).',
  ...putCommands,
  '',
];
const commandFile = path.join(MIGRATION_DIR, `r2-upload-commands-${args.env}.txt`);
ensurePrivateDir(MIGRATION_DIR);
fs.writeFileSync(commandFile, commandLines.join('\n'), 'utf8');

console.log(`目标: ${target.env} / R2 bucket ${bucket} / Worker ${target.workerName}`);
console.log(`manifest: ${repoRelative(manifestPath)} -> ${manifest.books.length} 本，校验通过；本次上传 ${selected.length} 个 zip（${(totalBytes / 1024 / 1024).toFixed(1)} MiB）${uploadManifest ? ' + manifest' : '（--only 模式不上传 manifest）'}`);
console.log(`命令清单: ${repoRelative(commandFile)}`);
console.log('\nR2 key 约定:');
console.log('  wordbooks/manifest.json');
console.log('  wordbooks/<slug>/<version>.zip');
if (!execute) {
  console.log('\n当前为 dry-run（未连接 R2）。校验与命令清单已生成；加 --execute 才会上传。');
  console.log('前 5 条命令:');
  console.log(putCommands.slice(0, 5).join('\n'));
  console.log('  ...');
  process.exit(0);
}

if (!process.env.CLOUDFLARE_API_TOKEN && !process.env.CLOUDFLARE_ACCOUNT_ID) {
  warn('未检测到 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID；如果已用 `wrangler login` 登录本机则可以继续。');
}

// 3) Upload zips sequentially, manifest last.
for (let i = 0; i < selected.length; i++) {
  const book = selected[i];
  process.stdout.write(`[zip ${i + 1}/${selected.length}] ${zipKey(book)} ... `);
  const result = runWrangler(['r2', 'object', 'put', objectPath(zipKey(book)), '--file', book.zipPath, '--remote', '--content-type', 'application/zip', '-y', ...envArgs]);
  if (result.status !== 0) fail(`\n上传失败: ${zipKey(book)}`);
  process.stdout.write('ok\n');
}
if (uploadManifest) {
  process.stdout.write('[manifest] wordbooks/manifest.json ... ');
  const result = runWrangler(['r2', 'object', 'put', objectPath(MANIFEST_KEY), '--file', manifestPath, '--remote', '--content-type', 'application/json', '-y', ...envArgs]);
  if (result.status !== 0) {
    fail('\nmanifest 上传失败（zip 已上传，重复执行是幂等的）。');
  }
  process.stdout.write('ok\n');
}

// 4) Optional verification: download each uploaded object to a temp file and compare sha256.
if (verify) {
  console.log('\n校验已上传对象（重新下载并比对 sha256）...');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-r2-verify-'));
  try {
    const checks = selected.map((book) => ({ key: zipKey(book), sha256: book.sha256, bytes: fs.statSync(book.zipPath).size }));
    if (uploadManifest) checks.push({ key: MANIFEST_KEY, sha256: createHash('sha256').update(manifestBytes).digest('hex'), bytes: manifestBytes.byteLength });
    for (const check of checks) {
      process.stdout.write(`[verify] ${check.key} ... `);
      const tmpFile = path.join(tmpDir, randomUUID());
      const getResult = runWrangler(['r2', 'object', 'get', objectPath(check.key), '--remote', '--file', tmpFile, ...envArgs], { capture: true });
      if (getResult.status !== 0) fail(`\n下载失败: ${check.key}\n${getResult.stderr}`);
      const actual = sha256File(tmpFile);
      fs.rmSync(tmpFile, { force: true });
      if (actual !== check.sha256.toLowerCase()) fail(`\nsha256 不匹配: ${check.key} (remote=${actual}, expected=${check.sha256})`);
      process.stdout.write('ok\n');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  console.log('R2 校验通过。');
}

console.log('\n上传完成。下一步:');
console.log('  - 在 D1 中确认 wordbook_catalog 有 81 行（3 ready + 78 idle），再用 Cron 或以下脚本导入剩余 78 本:');
console.log(`    node scripts/trigger-wordbook-import.mjs --env ${args.env}`);
console.log('  - 观察 workflow 与 wordbook_catalog.status，全部 ready 后切换流量。');
