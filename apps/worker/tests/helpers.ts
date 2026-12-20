import { env as testEnv, reset, applyD1Migrations } from 'cloudflare:test';
import worker from '../src/index.ts';
import type { Env } from '../src/env.ts';

export const testBindings = testEnv;

export async function resetDatabase(): Promise<void> {
  await reset();
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  rawBody?: BodyInit;
}

export async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const method = (options.method ?? (options.body !== undefined || options.rawBody !== undefined ? 'POST' : 'GET')).toUpperCase();
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('cookie', options.cookie);
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !headers.has('x-requested-with')) {
    headers.set('x-requested-with', 'easily-english');
  }
  let body: BodyInit | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers.set('content-type', headers.get('content-type') ?? 'application/json');
    body = JSON.stringify(options.body);
  }
  const req = new Request(new URL(path, 'https://example.test'), { method, headers, body });
  return await worker.fetch(req, testEnv as unknown as Env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);
}

export function sessionCookie(response: Response): string {
  const header = response.headers.get('set-cookie') ?? '';
  const pair = header.split(';')[0] ?? '';
  if (!pair.startsWith('ee_session=')) throw new Error('missing session cookie');
  return pair;
}

export async function registerUser(username: string, password = 'password123', extra: Record<string, unknown> = {}): Promise<{ cookie: string; body: any; response: Response }> {
  const response = await request('/api/auth/register', { body: { username, password, ...extra } });
  if (response.status !== 200) {
    throw new Error(`register failed: ${response.status} ${await response.clone().text()}`);
  }
  return { cookie: sessionCookie(response), body: await response.json(), response };
}

export function asEnv(): Env {
  return testEnv as unknown as Env;
}
