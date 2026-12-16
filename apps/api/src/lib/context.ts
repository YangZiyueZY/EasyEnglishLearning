import type { DB } from '../db/client.ts';

export interface AppContext {
  db: DB;
  now: () => Date;
}
