import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const FIXTURES_DIR = path.resolve(here, '../fixtures');

export function fixturePath(name: string): string {
  return path.join(FIXTURES_DIR, name);
}

export function readFixtureText(name: string): string {
  return fs.readFileSync(fixturePath(name), 'utf8');
}

export function readFixtureJson<T = unknown>(name: string): T {
  return JSON.parse(readFixtureText(name)) as T;
}

export function readFixtureBuffer(name: string): Buffer {
  return fs.readFileSync(fixturePath(name));
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function textResponse(
  body: string,
  status = 200,
  contentType = 'text/html; charset=utf-8',
): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

export function audioResponse(body: Buffer, contentType = 'audio/mpeg'): Response {
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: { 'content-type': contentType },
  });
}

export function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  if (input && typeof input === 'object' && 'url' in input) {
    return String((input as { url: unknown }).url);
  }
  return String(input);
}
