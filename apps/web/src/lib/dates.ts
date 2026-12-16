export interface MonthInfo { year: number; month: number; } // month 1-12

export function todayParts(today: string): MonthInfo {
  const [y, m] = today.split('-').map(Number);
  return { year: y, month: m };
}

export function shiftMonth({ year, month }: MonthInfo, delta: number): MonthInfo {
  const idx = year * 12 + (month - 1) + delta;
  return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
}

export function pad2(n: number): string { return String(n).padStart(2, '0'); }

export function monthBounds({ year, month }: MonthInfo): { from: string; to: string; daysInMonth: number; firstWeekday: number } {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const firstWeekday = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7; // Monday = 0
  return { from: `${year}-${pad2(month)}-01`, to: `${year}-${pad2(month)}-${pad2(daysInMonth)}`, daysInMonth, firstWeekday };
}

export function dateLabel(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const week = ['日', '一', '二', '三', '四', '五', '六'][new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m} 月 ${d} 日 · 周${week}`;
}

export function monthLabel({ year, month }: MonthInfo): string { return `${year} 年 ${pad2(month)} 月`; }
