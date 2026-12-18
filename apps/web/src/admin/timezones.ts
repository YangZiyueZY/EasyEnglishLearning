import type { SelectOption } from '../components/SelectMenu';

/** 管理后台常用时区（后端校验 IANA 时区；现有值不在列表时会自动补入）。 */
export const COMMON_TIMEZONES = [
  'Asia/Shanghai',
  'UTC',
  'Asia/Tokyo',
  'Asia/Singapore',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
] as const;

const TIMEZONE_LABELS: Record<string, string> = {
  'Asia/Shanghai': 'Asia/Shanghai · 北京时间',
  'UTC': 'UTC · 协调世界时',
  'Asia/Tokyo': 'Asia/Tokyo · 东京',
  'Asia/Singapore': 'Asia/Singapore · 新加坡',
  'Europe/London': 'Europe/London · 伦敦',
  'Europe/Berlin': 'Europe/Berlin · 柏林',
  'America/New_York': 'America/New_York · 纽约',
  'America/Los_Angeles': 'America/Los_Angeles · 洛杉矶',
};

export function timezoneLabel(tz: string): string {
  return TIMEZONE_LABELS[tz] ?? tz;
}

/** 生成 SelectMenu 选项；current 不在常用列表时补到最前。 */
export function timezoneOptions(current?: string | null): SelectOption[] {
  const list: string[] = [...COMMON_TIMEZONES];
  const value = current?.trim();
  if (value && !list.includes(value)) list.unshift(value);
  return list.map((tz) => ({ value: tz, label: timezoneLabel(tz) }));
}

export function isValidTimezone(tz: string): boolean {
  const value = tz.trim();
  if (!value || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}