import { config, ensureDir } from '../config.ts';
import { closeDb, initDb } from './client.ts';
import fs from 'node:fs';
import path from 'node:path';

ensureDir(path.dirname(config.databasePath));
const db = initDb();
db.close();
console.log(`[db] initialized ${config.databasePath}`);
