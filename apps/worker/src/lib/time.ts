import { localDateOf } from '@easily/shared';

export function todayFor(timezone: string, now: Date): string {
  return localDateOf(now, timezone);
}
