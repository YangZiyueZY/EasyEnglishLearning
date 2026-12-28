// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ProfilePage } from '../ProfilePage';
import { ToastProvider } from '../../components/Toast';
import type { CalendarData, HomeData, MarkedWordsResponse, Word } from '../../api/types';

const mocks = vi.hoisted(() => ({
  api: { getHome: vi.fn(), getCalendar: vi.fn(), getMarkedWords: vi.fn(), markWord: vi.fn() },
  logout: vi.fn(async () => {}),
  settings: {
    currentBankId: 1 as number | null,
    audioSource: 'auto',
    explainSource: 'auto',
    accent: 'us',
    theme: 'light',
  },
  banks: [
    { id: 1, slug: 'core', title: '核心词库', description: '', wordCount: 100 },
    { id: 2, slug: 'other', title: '另一词库', description: '', wordCount: 50 },
  ],
}));

vi.mock('../../api/client', () => {
  class ApiError extends Error {
    status: number;
    code: string;
    constructor(status: number, code: string, message = code) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
  }
  return { api: mocks.api, ApiError };
});

vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'alice', timezone: 'Asia/Shanghai', role: 'user' },
    settings: mocks.settings,
    banks: mocks.banks,
    loading: false,
    bootError: null,
    login: vi.fn(),
    register: vi.fn(),
    logout: mocks.logout,
    updateSettings: vi.fn(),
    refresh: vi.fn(),
  }),
}));

const HOME: HomeData = {
  bank: { id: 1, slug: 'core', title: '核心词库', description: '', wordCount: 100 },
  stats: { total: 100, known: 10, toLearn: 5, learning: 3, learned: 7, unseen: 75, inLearning: 10, learnedTotal: 17, remaining: 90, todayLearned: 2 },
  activeSessions: { learn: null, review: null, anti: null },
  reviewPool: { mCount: 0, pCount: 0, total: 0 },
  anti: { localDate: '2026-12-28', status: 'none', dueCount: 0, overdueCount: 0, activeSessionId: null, todayReport: null },
  today: '2026-12-28',
};

const CALENDAR: CalendarData = { today: '2026-12-28', from: '2026-12-01', to: '2026-12-31', days: [] };

const APPLE: Word = { id: 11, headword: 'apple', phoneticUs: null, phoneticUk: null, meaningZh: '苹果', pos: 'n.', marked: true };
const BANANA: Word = { id: 12, headword: 'banana', phoneticUs: null, phoneticUk: null, meaningZh: '香蕉', pos: 'n.', marked: true };
const CARROT: Word = { id: 21, headword: 'carrot', phoneticUs: null, phoneticUk: null, meaningZh: '胡萝卜', pos: 'n.', marked: true };

function marked(bankId: number, words: Word[], count = words.length): MarkedWordsResponse {
  return { bankId, count, words };
}

function profileTree() {
  return (
    <MemoryRouter>
      <ToastProvider>
        <ProfilePage />
      </ToastProvider>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.settings.currentBankId = 1;
  mocks.api.getHome.mockResolvedValue(HOME);
  mocks.api.getCalendar.mockResolvedValue(CALENDAR);
  mocks.api.getMarkedWords.mockResolvedValue(marked(1, []));
});

afterEach(() => {
  cleanup();
});

describe('ProfilePage 重点单词', () => {
  it('lists marked words of the current bank, cancels with markWord(false), removes the row and toasts, keeping logout', async () => {
    mocks.api.getMarkedWords.mockResolvedValue(marked(1, [APPLE, BANANA]));
    let resolveCancel!: (value: { wordId: number; marked: boolean }) => void;
    mocks.api.markWord.mockImplementationOnce(() => new Promise((resolve) => { resolveCancel = resolve; }));
    render(profileTree());

    expect(await screen.findByRole('heading', { name: '重点单词' })).toBeTruthy();
    expect(await screen.findByText('apple')).toBeTruthy();
    expect(screen.getByText(/香蕉/)).toBeTruthy();
    expect(screen.getByText('2 个')).toBeTruthy();
    // lead 的账号卡退出登录按钮必须保留。
    expect(screen.getByRole('button', { name: '退出登录' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消 apple 的重点' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenCalledWith(11, false));
    // 取消中禁用该行按钮，避免重复请求。
    expect((screen.getByRole('button', { name: '取消 apple 的重点' }) as HTMLButtonElement).disabled).toBe(true);

    resolveCancel({ wordId: 11, marked: false });
    await waitFor(() => expect(screen.queryByText('apple')).toBeNull());
    await screen.findByText('已取消重点');
    expect(screen.getByText('banana')).toBeTruthy();
    expect(screen.getByText('1 个')).toBeTruthy();
    expect(screen.getByRole('button', { name: '退出登录' })).toBeTruthy();
    expect(mocks.api.markWord).toHaveBeenCalledTimes(1);
  }, 20_000);

  it('shows an empty state that explains where words can be starred', async () => {
    render(profileTree());
    const empty = await screen.findByText(/还没有重点单词/);
    expect(empty.textContent).toContain('学习卡片');
    expect(empty.textContent).toContain('词典');
    expect(empty.textContent).toContain('例句速查');
    expect(screen.queryByRole('button', { name: /取消 .* 的重点/ })).toBeNull();
    expect(screen.getByRole('button', { name: '退出登录' })).toBeTruthy();
  }, 20_000);

  it('shows a load error with retry, and keeps the word when cancelling fails', async () => {
    mocks.api.getMarkedWords
      .mockRejectedValueOnce(new Error('加载重点单词失败'))
      .mockResolvedValueOnce(marked(1, [APPLE]));
    render(profileTree());

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('加载重点单词失败');
    fireEvent.click(within(alert).getByRole('button', { name: /重试/ }));
    expect(await screen.findByText('apple')).toBeTruthy();
    expect(mocks.api.getMarkedWords).toHaveBeenCalledTimes(2);

    mocks.api.markWord.mockRejectedValueOnce(new Error('取消失败，请重试'));
    fireEvent.click(screen.getByRole('button', { name: '取消 apple 的重点' }));
    await screen.findByText('取消失败，请重试');
    expect(screen.getByText('apple')).toBeTruthy();
    expect((screen.getByRole('button', { name: '取消 apple 的重点' }) as HTMLButtonElement).disabled).toBe(false);
  }, 20_000);

  it('reloads marked words when the current bank changes', async () => {
    mocks.api.getMarkedWords.mockImplementation(async (bankId: number) => (
      bankId === 1 ? marked(1, [APPLE]) : marked(2, [CARROT])
    ));
    const { rerender } = render(profileTree());
    expect(await screen.findByText('apple')).toBeTruthy();
    expect(mocks.api.getMarkedWords).toHaveBeenCalledWith(1);

    mocks.settings.currentBankId = 2;
    rerender(profileTree());
    expect(await screen.findByText('carrot')).toBeTruthy();
    expect(screen.queryByText('apple')).toBeNull();
    expect(mocks.api.getMarkedWords).toHaveBeenLastCalledWith(2);
  }, 20_000);
});
