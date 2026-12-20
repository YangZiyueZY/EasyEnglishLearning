import type { Db, SqlStatement } from '../db.ts';
import type { Env } from '../env.ts';
import type { RequestContext } from '../context.ts';
import { appError } from '../errors.ts';

export interface LoginAttemptPolicy {
  maxFailures: number;
  windowSeconds: number;
  lockSeconds: number;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function loginAttemptPolicy(env: Env): LoginAttemptPolicy {
  return {
    maxFailures: positiveInt(env.LOGIN_MAX_FAILURES, 5),
    windowSeconds: positiveInt(env.LOGIN_WINDOW_SECONDS, 900),
    lockSeconds: positiveInt(env.LOGIN_LOCK_SECONDS, 900),
  };
}

/** One counter per (case-insensitive username, client IP); shared by login and admin login. */
export function loginAttemptKey(username: string, clientIp: string): string {
  return `login:${username.trim().toLowerCase()}:${clientIp}`;
}

/**
 * Optional Cloudflare Rate Limiting binding: one bucket per endpoint + client IP.
 * The binding is best-effort; a binding failure is treated as allowed rather
 * than locking every user out of authentication.
 */
export async function enforceEdgeRateLimit(ctx: RequestContext, bucket: string): Promise<void> {
  const limiter = ctx.env.AUTH_RATE_LIMIT;
  if (!limiter) return;
  let allowed = true;
  try {
    const outcome = await limiter.limit({ key: `${bucket}:${ctx.clientIp}` });
    allowed = outcome.success;
  } catch (error) {
    console.error('[rate-limit] AUTH_RATE_LIMIT binding failed; allowing request', error);
    return;
  }
  if (!allowed) {
    console.warn(`[rate-limit] rejected ${bucket} request from ${ctx.clientIp}`);
    throw appError(429, 'RATE_LIMITED');
  }
}

interface AuthAttemptRow {
  key: string;
  failures: number;
  first_failed_at: string;
  locked_until: string | null;
  updated_at: string;
}

export async function isLoginLocked(db: Db, key: string, now: Date): Promise<boolean> {
  const row = await db.first<AuthAttemptRow>('SELECT * FROM auth_attempts WHERE key = ?', [key]);
  if (!row || !row.locked_until) return false;
  const lockedUntil = Date.parse(row.locked_until);
  return Number.isFinite(lockedUntil) && lockedUntil > now.getTime();
}

export interface LoginAttemptReservation {
  /** False when the key is locked or the current window already used every slot. */
  admitted: boolean;
  failures: number;
  lockedUntil: string | null;
}

/**
 * Atomically claim one credential-verification slot for `key` *before* the
 * password is checked.
 *
 * `failures` counts finished failures plus in-flight verifications in the
 * current window: one UPSERT resets a stale window or an expired lock and
 * otherwise increments the counter, setting `locked_until` as soon as the
 * window's `maxFailures` slots are all taken. The guarded `WHERE` clause turns
 * attempts beyond the threshold into a no-op (no returned row), so concurrent
 * callers are rejected with 429 without ever reaching password verification.
 *
 * A successful login deletes the row; a failed verification leaves this
 * reserved slot counted (and the key locked when it was the last slot).
 */
export async function reserveLoginAttempt(
  db: Db,
  key: string,
  now: Date,
  policy: LoginAttemptPolicy,
): Promise<LoginAttemptReservation> {
  const nowIso = now.toISOString();
  const windowStartIso = new Date(now.getTime() - policy.windowSeconds * 1000).toISOString();
  const lockUntilIso = new Date(now.getTime() + policy.lockSeconds * 1000).toISOString();
  const row = await db.first<{ failures: number; locked_until: string | null }>(
    `INSERT INTO auth_attempts (key, failures, first_failed_at, locked_until, updated_at)
     VALUES (?1, 1, ?2, CASE WHEN 1 >= ?3 THEN ?4 ELSE NULL END, ?2)
     ON CONFLICT(key) DO UPDATE SET
       failures = CASE
         WHEN (auth_attempts.locked_until IS NOT NULL AND auth_attempts.locked_until <= ?2)
           OR (auth_attempts.locked_until IS NULL AND auth_attempts.first_failed_at < ?5)
         THEN 1
         ELSE auth_attempts.failures + 1
       END,
       first_failed_at = CASE
         WHEN (auth_attempts.locked_until IS NOT NULL AND auth_attempts.locked_until <= ?2)
           OR (auth_attempts.locked_until IS NULL AND auth_attempts.first_failed_at < ?5)
         THEN ?2
         ELSE auth_attempts.first_failed_at
       END,
       locked_until = CASE
         WHEN (auth_attempts.locked_until IS NOT NULL AND auth_attempts.locked_until <= ?2)
           OR (auth_attempts.locked_until IS NULL AND auth_attempts.first_failed_at < ?5)
         THEN CASE WHEN 1 >= ?3 THEN ?4 ELSE NULL END
         WHEN auth_attempts.failures + 1 >= ?3 THEN ?4
         ELSE NULL
       END,
       updated_at = ?2
     WHERE (auth_attempts.locked_until IS NULL OR auth_attempts.locked_until <= ?2)
       AND (
         auth_attempts.locked_until IS NOT NULL
         OR auth_attempts.first_failed_at < ?5
         OR auth_attempts.failures < ?3
       )
     RETURNING failures, locked_until`,
    [key, nowIso, policy.maxFailures, lockUntilIso, windowStartIso],
  );
  if (!row) return { admitted: false, failures: policy.maxFailures, lockedUntil: null };
  return { admitted: true, failures: Number(row.failures), lockedUntil: row.locked_until };
}

/**
 * Count one failed credential attempt. Now a thin wrapper over the atomic
 * reservation; new callers should reserve before verifying the password so the
 * concurrency cap is enforced too.
 */
export async function recordLoginFailure(db: Db, key: string, now: Date, policy: LoginAttemptPolicy): Promise<void> {
  await reserveLoginAttempt(db, key, now, policy);
}

export function clearLoginFailuresStatement(key: string): SqlStatement {
  return { sql: 'DELETE FROM auth_attempts WHERE key = ?', params: [key] };
}

export async function clearLoginFailures(db: Db, key: string): Promise<void> {
  await db.run('DELETE FROM auth_attempts WHERE key = ?', [key]);
}

/** Delete counters whose window has expired and locks whose lock time has passed. */
export async function cleanupExpiredLoginAttempts(db: Db, now: Date, policy: LoginAttemptPolicy): Promise<void> {
  const nowIso = now.toISOString();
  const windowStartIso = new Date(now.getTime() - policy.windowSeconds * 1000).toISOString();
  await db.run(
    `DELETE FROM auth_attempts
      WHERE (locked_until IS NOT NULL AND locked_until <= ?)
         OR (locked_until IS NULL AND first_failed_at <= ?)`,
    [nowIso, windowStartIso],
  );
}
