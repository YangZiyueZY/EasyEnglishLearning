import type { Env } from './env.ts';
import { envDefaults } from './env.ts';
import { Db, openPrimaryDb, openReadDb, primaryFirst } from './db.ts';
import { ensureSiteSettings, type SiteSettings } from './services/site.ts';

export const BOOKMARK_HEADER = 'x-ee-d1-bookmark';

export class RequestContext {
  private readSession?: Db;
  private writeSession?: Db;
  private siteSettingsPromise?: Promise<SiteSettings>;
  private writeWasUsed = false;
  readonly requestId = crypto.randomUUID();

  readonly now: () => Date;

  constructor(
    readonly env: Env,
    readonly request: Request,
    now?: () => Date,
  ) {
    this.now = now ?? (() => new Date());
  }

  get nowIso(): string {
    return this.now().toISOString();
  }

  get clientIp(): string {
    return this.request.headers.get('cf-connecting-ip') ?? 'local';
  }

  get userAgent(): string {
    return this.request.headers.get('user-agent') ?? '';
  }

  get writeUsed(): boolean {
    return this.writeWasUsed;
  }

  /** Read session: anchored to the client bookmark, otherwise nearest replica. */
  readDb(): Db {
    this.readSession ??= openReadDb(this.env.DB, this.request.headers.get(BOOKMARK_HEADER));
    return this.readSession;
  }

  /** Primary-anchored session for a write flow (does not set the read session). */
  writeDb(): Db {
    this.writeWasUsed = true;
    this.writeSession ??= openPrimaryDb(this.env.DB);
    return this.writeSession;
  }

  /** Fresh primary-anchored session for security checks or one-off reads. */
  primaryDb(): Db {
    return openPrimaryDb(this.env.DB);
  }

  async primaryFirst<T>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
    return await primaryFirst<T>(this.env.DB, sql, params);
  }

  async siteSettings(): Promise<SiteSettings> {
    this.siteSettingsPromise ??= (async () => {
      const db = this.primaryDb();
      return await ensureSiteSettings(db, this.nowIso, envDefaults(this.env));
    })();
    return await this.siteSettingsPromise;
  }

  invalidateSiteSettings(): void {
    this.siteSettingsPromise = undefined;
  }
}
