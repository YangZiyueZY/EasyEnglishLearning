#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = [
  'package.json',
  'apps/api/package.json',
  'apps/web/package.json',
  'apps/worker/package.json',
  'packages/shared/package.json',
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

const args = process.argv.slice(2);
const check = args.includes('--check');
const versionArg = args.find((arg) => arg !== '--check');
if (!versionArg) {
  fail('用法: node scripts/set-workspace-version.mjs <version> [--check]');
}

const version = versionArg.replace(/^v/, '');
if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) {
  fail(`无效版本号: ${versionArg}`);
}

let changed = 0;
for (const relative of files) {
  const file = path.join(root, relative);
  const before = fs.readFileSync(file, 'utf8');
  const pkg = JSON.parse(before);
  if (check) {
    if (pkg.version !== version) {
      fail(`${relative} 版本为 ${pkg.version}，应为 ${version}`);
    }
    continue;
  }
  const after = before.replace(/("version"\s*:\s*")[^"]*(")/, (_match, prefix, suffix) => `${prefix}${version}${suffix}`);
  if (after === before) {
    if (pkg.version !== version) {
      fail(`无法更新 ${relative} 的版本`);
    }
    continue;
  }
  if (JSON.parse(after).version !== version) {
    fail(`${relative} 的版本更新结果不正确`);
  }
  fs.writeFileSync(file, after);
  changed += 1;
}

if (check) {
  console.log(`版本一致: ${version}`);
} else {
  console.log(changed ? `已更新 ${changed} 个 package.json 到 ${version}` : `版本已是 ${version}`);
}
