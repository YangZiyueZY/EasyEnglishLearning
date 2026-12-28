// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ReviewSessionPage } from '../ReviewSessionPage';
import { AntiSessionPage } from '../AntiSessionPage';
import { ToastProvider } from '../../components/Toast';
import type { SessionSnapshot, SessionWord } from '../../api/types';

const mocks = vi.hoisted(() => ({
  api: {
    answer: vi.fn(),
    markWord: vi.fn(),
    complete: vi.fn(),
    createSession: vi.fn(),
  },
  snapshot: null as unknown,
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

vi.mock('../../hooks/useSession', async () => {
  const React = await import('react');
  return {
    useSession: () => {
      const [snapshot, setSnapshot] = React.useState<SessionSnapshot | null>(mocks.snapshot as SessionSnapshot | null);
      return {
        snapshot, setSnapshot, loading: false, error: null,
        reload: async () => {},
        refresh: async () => {},
      };
    },
  };
});

vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' },
    settings: { currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light' },
    banks: [], loading: false, bootError: null,
    login: vi.fn(), register: vi.fn(), logout: vi.fn(), updateSettings: vi.fn(), refresh: vi.fn(),
  }),
}));

vi.mock('../../lib/audio', () => ({
  playWordAudio: vi.fn(async () => 'audio' as const),
  stopWordAudio: vi.fn(),
  PlaybackCancelledError: class PlaybackCancelledError extends Error {
    constructor() { super('playback cancelled'); this.name = 'PlaybackCancelledError'; }
  },
}));

vi.mock('../../components/WordDetailDialog', () => ({ WordDetailDialog: () => null }));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function sessionWord(overrides: Partial<SessionWord> & { id: number; headword: string }): SessionWord {
  return {
    phoneticUs: 'ˈtest', phoneticUk: null, meaningZh: '测试', pos: null,
    marked: false, heard: true, answer: null, answeredAt: null,
    source: 'today', groupNo: null, position: 0, weight: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<SessionSnapshot>): SessionSnapshot {
  return {
    id: 9, bankId: 1, bankTitle: '测试词库', kind: 'review', phase: 'reviewing', status: 'active',
    testStage: 'initial', localDate: '2026-12-28', revision: 1,
    createdAt: '2026-12-27T16:00:00.000Z', updatedAt: '2026-12-27T16:00:00.000Z',
    screening: null, words: [], groups: [], stats: null, finalReview: null, report: null,
    ...overrides,
  };
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ToastProvider>
        <Routes>
          <Route path="/review/session/:sessionId" element={<ReviewSessionPage />} />
          <Route path="/anti/session/:sessionId" element={<AntiSessionPage />} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.snapshot = null;
});

afterEach(() => {
  cleanup();
});

describe('复习/抗遗忘卡片重点星标', () => {
  it('ReviewSessionPage 星标乐观更新并提示成功，取消失败时回滚', async () => {
    const words = [sessionWord({ id: 1, headword: 'alpha', marked: false })];
    mocks.snapshot = makeSnapshot({ kind: 'review', words, stats: { total: 1, answered: 0, known: 0, forgotten: 0 } });
    renderAt('/review/session/9');

    const markDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => markDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '标记为重点：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenCalledWith(1, true));
    // 请求未返回时星标已乐观变为已标记。
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
    markDeferred.resolve({ wordId: 1, marked: true });
    await screen.findByText('已标为重点');

    const failDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => failDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '取消重点标记：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenLastCalledWith(1, false));
    expect((screen.getByRole('button', { name: '标记为重点：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    failDeferred.reject(new Error('标记保存失败，请重试'));
    await screen.findByText('标记保存失败，请重试');
    // 失败回滚到已标记。
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
  }, 20_000);

  it('AntiSessionPage 星标乐观更新并提示成功，取消失败时回滚', async () => {
    const words = [sessionWord({ id: 2, headword: 'beta', marked: false, source: 'due' })];
    mocks.snapshot = makeSnapshot({ kind: 'anti', phase: 'anti_answering', words, stats: { total: 1, answered: 0, known: 0, forgotten: 0 } });
    renderAt('/anti/session/9');

    const markDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => markDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '标记为重点：beta' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenCalledWith(2, true));
    expect((screen.getByRole('button', { name: '取消重点标记：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
    markDeferred.resolve({ wordId: 2, marked: true });
    await screen.findByText('已标为重点');

    const failDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => failDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '取消重点标记：beta' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenLastCalledWith(2, false));
    expect((screen.getByRole('button', { name: '标记为重点：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    failDeferred.reject(new Error('取消重点失败，请重试'));
    await screen.findByText('取消重点失败，请重试');
    expect((screen.getByRole('button', { name: '取消重点标记：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
  }, 20_000);
});
