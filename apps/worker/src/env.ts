export interface EnrichmentMessage {
  bankId: number;
  wordIds: number[];
}

export interface WordbookWorkflowParams {
  slug: string;
  reason?: string;
}

export interface Env {
  DB: D1Database;
  STORAGE: R2Bucket;
  ASSETS?: Fetcher;
  BROWSER?: BrowserRun;
  ENRICHMENT_QUEUE?: Queue<EnrichmentMessage>;
  WORDBOOK_IMPORT?: Workflow<WordbookWorkflowParams>;
  AUTH_RATE_LIMIT?: RateLimit;

  /** Bootstrap defaults; runtime site settings live in D1. */
  DEFAULT_TIMEZONE?: string;
  ALLOW_REGISTRATION?: string;
  INVITE_CODE?: string;
  /** Set to "false" only for local HTTP development/tests. */
  COOKIE_SECURE?: string;
  LOGIN_MAX_FAILURES?: string;
  LOGIN_WINDOW_SECONDS?: string;
  LOGIN_LOCK_SECONDS?: string;
  PDF_FONT_BASE_URL?: string;
  PDF_CACHE_VERSION?: string;
  ENVIRONMENT?: string;
}

export function envDefaults(env: Env) {
  return {
    allowRegistration: env.ALLOW_REGISTRATION !== 'false',
    inviteCode: env.INVITE_CODE ?? '',
    defaultTimezone: env.DEFAULT_TIMEZONE ?? 'Asia/Shanghai',
  };
}

export function secureCookies(env: Env): boolean {
  return env.COOKIE_SECURE !== 'false';
}
