import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT_DIR } from '../config.ts';
import { initDb } from './client.ts';

const dataDir = path.resolve(ROOT_DIR, 'data');
const dbPath = path.resolve(config.databasePath);
if (!dbPath.startsWith(dataDir + path.sep)) {
  throw new Error(`Refusing to reset a database outside data/: ${dbPath}`);
}
for (const suffix of ['', '-wal', '-shm']) {
  try { fs.rmSync(dbPath + suffix, { force: true }); } catch { /* ignore */ }
}
const db = initDb();
db.close();
console.log(`[db] reset ${dbPath}`);
