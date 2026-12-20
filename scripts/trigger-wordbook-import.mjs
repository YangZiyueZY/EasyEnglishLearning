#!/usr/bin/env node
// Trigger WordbookImportWorkflow instances for the official wordbook catalog.
//
// Initial 81-book pre-import: the source SQLite export already contains 3 ready books
// (9,670 words) and 81 catalog rows; this script starts imports for the remaining 78
// (preload !== true). Run it after the zips + manifest are uploaded to R2.
//
// Usage:
//   node scripts/trigger-wordbook-import.mjs --env staging                # dry-run: write/print command list
//   node scripts/trigger-wordbook-import.mjs --env staging --execute    # trigger the 78 non-preload books
//   node scripts/trigger-wordbook-import.mjs --env production --execute --all
//   node scripts/trigger-wordbook-import.mjs --env staging --execute --only cet4luan-1
// Options: --all, --only slug1,slug2, --limit N, --delay-ms 2000, --manifest <path>
//
// Alternative: let the daily Cron claim up to 10 books per run (8 runs for 78 books).
// This script is for controlled staging/production cutover; it does not bypass Workflow idempotency.

import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  MIGRATION_DIR,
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

const args = parseArgs(process.argv.slice(2));
if (args.help || !args.env || typeof args.env !== 'string') {
  console.log('用法: node scripts/trigger-wordbook-import.mjs --env <production|staging> [--execute] [--all] [--only slug1,slug2] [--limit N] [--delay-ms 2000] [--manifest data/source-books/manifest.json]');
  process.exit(args.help ? 0 : 1);
}
const target = loadWranglerTarget(args.env);
const execute = Boolean(args.execute);
const manifestPath = path.resolve(REPO_ROOT, typeof args.manifest === 'string' ? args.manifest : 'data/source-books/manifest.json');
if (!fs.existsSync(manifestPath)) fail(`manifest 不存在: ${repoRelative(manifestPath)}`);
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
if (manifest.schemaVersion !== 2 || !Array.isArray(manifest.books)) fail('manifest 必须是 schemaVersion 2 且包含 books 数组');
const only = new Set(csvList(args.only));
const allSlugs = manifest.books.map((book) => book.slug);
for (const slug of only) if (!allSlugs.includes(slug)) fail(`--only 指定了 manifest 中不存在的 slug: ${slug}`);
let slugs;
if (only.size > 0) slugs = manifest.books.filter((book) => only.has(book.slug)).map((book) => book.slug);
else if (args.all) slugs = allSlugs;
else slugs = manifest.books.filter((book) => book.preload !== true).map((book) => book.slug);
if (args.limit !== undefined) {
  const limit = Number(args.limit);
  if (!Number.isInteger(limit) || limit <= 0) fail('--limit 必须是正整数');
  slugs = slugs.slice(0, limit);
}
const delayMs = args.delayMs !== undefined ? Number(args.delayMs) : 2000;
if (!Number.isFinite(delayMs) || delayMs < 0) fail('--delay-ms 必须是非负数字');

const envArgs = target.isProd ? [] : ['--env', args.env];
const cliEnv = envArgs.join(' ');
const paramsFor = (slug) => JSON.stringify({ slug, reason: 'preimport' });
const triggerCommands = slugs.map((slug) =>
  `wrangler workflows trigger ${shellQuote(target.workflowName)} ${shellQuote(paramsFor(slug))}${cliEnv ? ' ' + cliEnv : ''}`,
);
const commandLines = [
  `# Wordbook import triggers for ${target.env}: workflow ${target.workflowName}`,
  `# Worker: ${target.workerName}. Run from apps/worker:  cd apps/worker`,
  target.isProd ? '# production is the top-level wrangler.jsonc environment (no --env flag)' : `# uses --env ${args.env}`,
  '# Prerequisites: D1 migrations + SQLite data import done, 81 zips + manifest uploaded to R2,',
  '# and wordbook_catalog reconciled with the published manifest (one Cron run or POST /api/wordbooks/refresh).',
  ...triggerCommands,
  '# Monitor instances and catalog status:',
  `wrangler workflows instances list ${target.workflowName}${cliEnv ? ' ' + cliEnv : ''}`,
  `wrangler d1 execute ${target.d1DatabaseName} --remote${cliEnv ? ' ' + cliEnv : ''} --command "SELECT status, COUNT(*) AS n FROM wordbook_catalog GROUP BY status"`,
  '',
];
ensurePrivateDir(MIGRATION_DIR);
const commandFile = path.join(MIGRATION_DIR, `wordbook-import-commands-${args.env}.txt`);
fs.writeFileSync(commandFile, commandLines.join('\n'), 'utf8');

console.log(`目标: ${target.env} / workflow ${target.workflowName} / Worker ${target.workerName}`);
console.log(`将触发 ${slugs.length} 本词库（${only.size > 0 ? '--only' : args.all ? '--all' : '跳过 preload 的 3 本'}）；间隔 ${delayMs}ms`);
console.log(`命令清单: ${repoRelative(commandFile)}`);
if (!execute) {
  console.log('\n当前为 dry-run（未连接 Cloudflare）。命令清单前 5 条:');
  console.log(triggerCommands.slice(0, 5).join('\n'));
  console.log('  ...');
  console.log('\n加 --execute 才会真正触发 Workflow。触发前请确认:');
  console.log('  - 81 个 zip 与 wordbooks/manifest.json 已上传到 R2；');
  console.log('  - D1 迁移与业务数据导入已完成，wordbook_catalog 有 81 行；');
  console.log('  - wordbook_catalog 的 version/sha256 与已发布 manifest 一致（Cron 校准或管理员 POST /api/wordbooks/refresh）。');
  process.exit(0);
}

if (!process.env.CLOUDFLARE_API_TOKEN && !process.env.CLOUDFLARE_ACCOUNT_ID) {
  warn('未检测到 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID；如果已用 `wrangler login` 登录本机则可以继续。');
}
console.log('\n提示: 如已有 Cron 在运行，可能已认领部分词库；重复触发同一本会由 Workflow/目录状态条件保证幂等或安全失败。');
for (let i = 0; i < slugs.length; i++) {
  const slug = slugs[i];
  process.stdout.write(`[${i + 1}/${slugs.length}] trigger ${slug} ... `);
  const result = runWrangler(['workflows', 'trigger', target.workflowName, paramsFor(slug), ...envArgs], { capture: true });
  if (result.status !== 0) {
    if (args.continueOnError) {
      console.log('failed (continuing)');
      console.error((result.stderr || result.stdout).trim());
      continue;
    }
    fail(`\n触发失败: ${slug}\n${(result.stderr || result.stdout).trim()}\n可用 --continue-on-error 跳过失败项后继续。`);
  }
  console.log('ok');
  if (delayMs > 0 && i < slugs.length - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
}
console.log('\n触发完成。监控命令:');
console.log(`  cd apps/worker && ${commandLines[commandLines.length - 2].replace(/^wrangler workflows instances list/, 'wrangler workflows instances list')}`);
console.log(`  cd apps/worker && wrangler d1 execute ${target.d1DatabaseName} --remote${cliEnv ? ' ' + cliEnv : ''} --command "SELECT status, COUNT(*) AS n FROM wordbook_catalog GROUP BY status"`);
console.log('全部 81 本 ready 后，再执行最终切换与页面验收。');
