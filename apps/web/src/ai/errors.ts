export type AiErrorCode =
  | 'config'
  | 'cors'
  | 'http'
  | 'parse'
  | 'empty'
  | 'aborted'
  | 'storage'
  | 'image'
  | 'unknown';

export interface AiErrorOptions {
  status?: number;
  providerId?: string;
}

/** 前端 AI 模块统一错误类型；message 面向用户且不包含 API Key。 */
export class AiError extends Error {
  readonly code: AiErrorCode;
  readonly status?: number;
  readonly providerId?: string;

  constructor(code: AiErrorCode, message: string, options: AiErrorOptions = {}) {
    super(message);
    this.name = 'AiError';
    this.code = code;
    this.status = options.status;
    this.providerId = options.providerId;
  }
}

export function isAiError(err: unknown): err is AiError {
  return err instanceof AiError;
}

export function isAbortError(err: unknown): boolean {
  if (isAiError(err)) return err.code === 'aborted';
  if (!err || typeof err !== 'object') return false;
  const name = (err as { name?: unknown }).name;
  return name === 'AbortError';
}

/** 用户可读错误文案；不回显原始堆栈，也不记录到控制台。 */
export function errorMessage(err: unknown, fallback = '操作失败，请稍后重试。'): string {
  if (isAiError(err)) return err.message;
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

/** 从错误详情中抹掉可能被提供商回显的密钥。 */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const raw of secrets) {
    const secret = (raw ?? '').trim();
    if (!secret) continue;
    out = out.split(secret).join('***');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) out = out.split(encoded).join('***');
  }
  return out;
}
