// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { LearnSessionPage } from '../LearnSessionPage';
import { ToastProvider } from '../../components/Toast';
import type { FinalReviewState, ScreeningItem, SessionReport, SessionSnapshot, SessionWord } from '../../api/types';

const mocks = vi.hoisted(() => ({
  api: {
    screen: vi.fn(),
    undo: vi.fn(),
    startRecognize: vi.fn(),
    heard: vi.fn(),
    startTest: vi.fn(),
    answer: vi.fn(),
    complete: vi.fn(),
    markWord: vi.fn(),
  },
  snapshot: null as unknown,
  publish: null as ((next: SessionSnapshot | null) => void) | null,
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
      mocks.publish = setSnapshot;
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

function sessionWord(overrides: Partial<SessionWord> & { id: number; headword: string }): SessionWord {
  return {
    phoneticUs: 'ˈtest', phoneticUk: null, meaningZh: '测试', pos: null,
    marked: false, heard: true, answer: null, answeredAt: null,
    source: 'screened_unknown', groupNo: null, position: 0, weight: null,
    ...overrides,
  };
}

function screeningItem(id: number, headword: string, meaningZh: string, decision: 'known' | 'unknown' | null): ScreeningItem {
  return { id, headword, phoneticUs: 'ˈtest', phoneticUk: null, meaningZh, pos: null, decision };
}

function makeSnapshot(overrides: Partial<SessionSnapshot>): SessionSnapshot {
  return {
    id: 7, bankId: 1, bankTitle: '测试词库', kind: 'learn', phase: 'screening', status: 'active',
    testStage: 'initial', localDate: '2026-12-28', revision: 1,
    createdAt: '2026-12-27T16:00:00.000Z', updatedAt: '2026-12-27T16:00:00.000Z',
    screening: null, words: [], groups: [], stats: null, finalReview: null, report: null,
    ...overrides,
  };
}

function finalRound(round: number, wordIds: number[], answers: FinalReviewState['answers'], stats: FinalReviewState['stats'], initialWrongWordIds: number[]): FinalReviewState {
  return { round, wordIds, answers, initialWrongWordIds, stats };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderLearn() {
  return render(
    <MemoryRouter initialEntries={['/learn/session/7']}>
      <ToastProvider>
        <Routes>
          <Route path="/learn/session/:sessionId" element={<LearnSessionPage />} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

function cardHeadwords(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.answer-grid .word-card')).map((node) => (node.getAttribute('aria-label') ?? '').split('，')[0]);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.snapshot = null;
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

describe('LearnSessionPage 筛词', () => {
  it('认识的卡片留在列表；满 45 只允许 unknown→known；撤销用 restoredDecision 恢复改选前状态', async () => {
    mocks.snapshot = makeSnapshot({
      phase: 'screening',
      screening: {
        items: [
          screeningItem(1, 'alpha', '阿尔法', 'known'),
          screeningItem(2, 'beta', '贝塔', 'unknown'),
          screeningItem(3, 'gamma', '伽马', null),
        ],
        stats: { known: 1, unknown: 45, limit: 45, remainingUnseen: 8, canUndo: true, lastStepNo: 46 },
      },
    });
    mocks.api.screen.mockResolvedValue({
      step: { stepNo: 47, wordId: 2, decision: 'known' },
      stats: { known: 2, unknown: 44, limit: 45, remainingUnseen: 8, canUndo: true, lastStepNo: 47 },
    });
    const { container } = renderLearn();

    // 已认识的卡片不再从列表消失。
    expect(container.querySelectorAll('.word-card').length).toBe(3);
    expect(screen.getByRole('button', { name: '认识：alpha' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '不认识：alpha' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /标记为重点|取消重点标记/ })).toBeNull();

    // 满 45：未筛词的新选择被阻止并提示，不发请求。
    fireEvent.click(screen.getByRole('button', { name: '认识：gamma' }));
    await screen.findByText('已筛满 45 个「不认识」：只能把「不认识」改为「认识」，或先撤销上一步');
    expect(mocks.api.screen).not.toHaveBeenCalled();

    // 满 45：known→unknown 也被阻止并提示。
    fireEvent.click(screen.getByRole('button', { name: '不认识：alpha' }));
    expect(mocks.api.screen).not.toHaveBeenCalled();

    // 满 45：unknown→known 允许改选，并更新 stats。
    fireEvent.click(screen.getByRole('button', { name: '认识：beta' }));
    await waitFor(() => expect(mocks.api.screen).toHaveBeenCalledWith(7, 2, 'known'));
    await waitFor(() => expect(screen.getByRole('button', { name: '认识：beta' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('button', { name: '不认识：beta' }).getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(screen.queryByText('已筛满 45 个「不认识」。')).toBeNull());

    // 撤销改选：restoredDecision=unknown 时卡片回到「不认识」。
    mocks.api.undo.mockResolvedValue({
      undoneStep: { stepNo: 47, wordId: 2, decision: 'known' },
      restoredDecision: 'unknown',
      stats: { known: 1, unknown: 45, limit: 45, remainingUnseen: 8, canUndo: true, lastStepNo: 46 },
    });
    fireEvent.click(screen.getByRole('button', { name: /撤销上一步/ }));
    await waitFor(() => expect(mocks.api.undo).toHaveBeenCalledWith(7));
    await waitFor(() => expect(screen.getByRole('button', { name: '不认识：beta' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('button', { name: '认识：beta' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('过期轮询快照不回滚本地筛词结果；只有 revision 更高的快照才合并', async () => {
    const items = (decision: 'known' | 'unknown' | null) => [
      screeningItem(1, 'alpha', '阿尔法', decision),
      screeningItem(2, 'beta', '贝塔', null),
    ];
    const initial = makeSnapshot({
      phase: 'screening', revision: 5,
      screening: {
        items: items(null),
        stats: { known: 0, unknown: 0, limit: 45, remainingUnseen: 2, canUndo: false, lastStepNo: null },
      },
    });
    mocks.snapshot = initial;
    mocks.api.screen.mockResolvedValue({
      step: { stepNo: 1, wordId: 1, decision: 'unknown' },
      stats: { known: 0, unknown: 1, limit: 45, remainingUnseen: 1, canUndo: true, lastStepNo: 1 },
    });
    const { container } = renderLearn();

    fireEvent.click(screen.getByRole('button', { name: '不认识：alpha' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '不认识：alpha' }).getAttribute('aria-pressed')).toBe('true'));
    const unknownStat = () => container.querySelectorAll('.action-bar .stats-inline__item')[2]?.textContent ?? '';
    expect(unknownStat()).toContain('1/45');

    // A poll response that started before the local choice carries revision 5 (stale).
    const stale = makeSnapshot({
      phase: 'screening', revision: 5,
      screening: {
        items: items(null),
        stats: { known: 0, unknown: 0, limit: 45, remainingUnseen: 2, canUndo: false, lastStepNo: null },
      },
    });
    act(() => { mocks.publish?.(stale); });
    expect(screen.getByRole('button', { name: '不认识：alpha' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: '认识：alpha' }).getAttribute('aria-pressed')).toBe('false');
    expect(unknownStat()).toContain('1/45');

    // A genuinely newer snapshot (revision 7) is adopted.
    const newer = makeSnapshot({
      phase: 'screening', revision: 7,
      screening: {
        items: [screeningItem(1, 'alpha', '阿尔法', 'known'), screeningItem(2, 'beta', '贝塔', 'unknown')],
        stats: { known: 1, unknown: 1, limit: 45, remainingUnseen: 0, canUndo: true, lastStepNo: 2 },
      },
    });
    act(() => { mocks.publish?.(newer); });
    await waitFor(() => expect(screen.getByRole('button', { name: '认识：alpha' }).getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByRole('button', { name: '不认识：beta' }).getAttribute('aria-pressed')).toBe('true');
    expect(unknownStat()).toContain('1/45');
  });
});

describe('LearnSessionPage 最后复习', () => {
  it('首测完成返回 report=null + final snapshot 时进入最后复习阶段', async () => {
    const words = [
      sessionWord({ id: 1, headword: 'alpha', meaningZh: '阿尔法', answer: 'known', answeredAt: '2026-12-28T00:00:00.000Z' }),
      sessionWord({ id: 2, headword: 'beta', meaningZh: '贝塔', answer: 'forgot', answeredAt: '2026-12-28T00:00:00.000Z' }),
      sessionWord({ id: 3, headword: 'gamma', meaningZh: '伽马', answer: 'forgot', answeredAt: '2026-12-28T00:00:00.000Z' }),
    ];
    const stats = { total: 3, answered: 3, known: 1, forgotten: 2 };
    const initial = makeSnapshot({ phase: 'testing', words, stats });
    const final = makeSnapshot({
      phase: 'testing', testStage: 'final', words, stats,
      finalReview: finalRound(1, [3, 2], [], { total: 2, answered: 0, known: 0, forgotten: 0 }, [2, 3]),
    });
    mocks.snapshot = initial;
    mocks.api.complete.mockResolvedValueOnce({ report: null, snapshot: final });
    const { container } = renderLearn();

    // 首测页显示重点星标。
    expect(screen.getByRole('button', { name: '标记为重点：beta' })).toBeTruthy();
    expect(screen.getByText('这一轮学过的词，全部过一遍')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /完成测试/ }));
    await screen.findByText('最后复习 · 第 1 轮');
    expect(mocks.api.complete).toHaveBeenCalledWith(7);
    expect(screen.queryByText('这一轮学过的词，全部过一遍')).toBeNull();

    // 本轮只展示 finalReview.wordIds，顺序由服务端给出。
    expect(cardHeadwords(container)).toEqual(['gamma', 'beta']);
    // 首测答案不会显示为最后复习答案。
    expect((screen.getByRole('button', { name: '会：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    expect((screen.getByRole('button', { name: '忘了：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('首测错词')).toBeTruthy();
  });

  it('续做改选、完成本轮进入下一轮、全对后展示含 finalReview 摘要的报告', async () => {
    const words = [
      sessionWord({ id: 1, headword: 'alpha', meaningZh: '阿尔法', answer: 'known', answeredAt: '2026-12-28T00:00:00.000Z' }),
      sessionWord({ id: 2, headword: 'beta', meaningZh: '贝塔', answer: 'forgot', answeredAt: '2026-12-28T00:00:00.000Z' }),
      sessionWord({ id: 3, headword: 'gamma', meaningZh: '伽马', answer: 'forgot', answeredAt: '2026-12-28T00:00:00.000Z' }),
      sessionWord({ id: 4, headword: 'delta', meaningZh: '德尔塔', answer: 'forgot', answeredAt: '2026-12-28T00:00:00.000Z' }),
    ];
    const stats = { total: 4, answered: 4, known: 1, forgotten: 3 };
    mocks.snapshot = makeSnapshot({
      phase: 'testing', testStage: 'final', words, stats,
      finalReview: finalRound(1, [2, 4], [{ wordId: 2, result: 'known', answeredAt: '2026-12-28T00:00:01.000Z' }], { total: 2, answered: 1, known: 1, forgotten: 0 }, [2, 3, 4]),
    });
    const { container } = renderLearn();

    // 刷新后按 finalReview.answers 恢复已作答状态；本轮只含该轮错词。
    expect(screen.getByText('最后复习 · 第 1 轮')).toBeTruthy();
    expect(cardHeadwords(container)).toEqual(['beta', 'delta']);
    // 首测错词清单来自服务端的 initialWrongWordIds（含本轮已经答对、不在本轮卡片里的词）。
    expect(screen.getByText('beta · gamma · delta')).toBeTruthy();
    expect((screen.getByRole('button', { name: '会：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');

    // 展开释义后改选答案，starts 会先播放读音。
    const betaCard = Array.from(container.querySelectorAll('.answer-grid .word-card')).find((node) => (node.getAttribute('aria-label') ?? '').startsWith('beta，')) as HTMLElement;
    fireEvent.click(betaCard);
    await waitFor(() => expect(betaCard.getAttribute('data-cycle-phase')).toBe('show'));
    fireEvent.click(betaCard);
    await waitFor(() => expect(screen.getByText('贝塔')).toBeTruthy());

    mocks.api.answer.mockResolvedValueOnce({
      accepted: true,
      item: { wordId: 2, result: 'forgot', answeredAt: '2026-12-28T00:00:02.000Z' },
      stats: { total: 2, answered: 1, known: 0, forgotten: 1 },
    });
    fireEvent.click(screen.getByRole('button', { name: '忘了：beta' }));
    await waitFor(() => expect(mocks.api.answer).toHaveBeenCalledWith(7, 2, 'forgot'));
    await waitFor(() => expect((screen.getByRole('button', { name: '忘了：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true'));
    expect((screen.getByRole('button', { name: '会：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');

    mocks.api.answer.mockResolvedValueOnce({
      accepted: true,
      item: { wordId: 4, result: 'known', answeredAt: '2026-12-28T00:00:03.000Z' },
      stats: { total: 2, answered: 2, known: 1, forgotten: 1 },
    });
    fireEvent.click(screen.getByRole('button', { name: '会：delta' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '完成第 1 轮' }) as HTMLButtonElement).disabled).toBe(false));

    // 本轮未全对：返回下一轮 snapshot。
    const round2 = makeSnapshot({
      phase: 'testing', testStage: 'final', words, stats,
      finalReview: finalRound(2, [2], [], { total: 1, answered: 0, known: 0, forgotten: 0 }, [2, 3, 4]),
    });
    mocks.api.complete.mockResolvedValueOnce({ report: null, snapshot: round2 });
    fireEvent.click(screen.getByRole('button', { name: '完成第 1 轮' }));
    await screen.findByText('最后复习 · 第 2 轮');
    expect(mocks.api.complete).toHaveBeenLastCalledWith(7);
    // 轮次变化后重置本地播放/展开状态，旧答案不再显示。
    expect(cardHeadwords(container)).toEqual(['beta']);
    const betaCard2 = container.querySelector('.answer-grid .word-card') as HTMLElement;
    expect(betaCard2.getAttribute('data-cycle-phase')).toBe('audio');
    expect(screen.queryByText('贝塔')).toBeNull();
    expect((screen.getByRole('button', { name: '会：beta' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');

    // 第 2 轮全对：结束学习并返回带 finalReview 摘要的报告。
    mocks.api.answer.mockResolvedValueOnce({
      accepted: true,
      item: { wordId: 2, result: 'known', answeredAt: '2026-12-28T00:00:04.000Z' },
      stats: { total: 1, answered: 1, known: 1, forgotten: 0 },
    });
    fireEvent.click(screen.getByRole('button', { name: '会：beta' }));
    await waitFor(() => expect((screen.getByRole('button', { name: '完成第 2 轮' }) as HTMLButtonElement).disabled).toBe(false));

    const report: SessionReport = {
      kind: 'learn_test', total: 4, known: 1, forgotten: 3, accuracy: null,
      forgottenWords: [
        { id: 2, headword: 'beta', meaningZh: '贝塔' },
        { id: 3, headword: 'gamma', meaningZh: '伽马' },
        { id: 4, headword: 'delta', meaningZh: '德尔塔' },
      ],
      sessionTotal: null, sessionKnown: null, remainingDue: null,
      finalReview: {
        initialWrongCount: 3,
        rounds: [{ round: 1, total: 2, known: 1, forgotten: 1 }, { round: 2, total: 1, known: 1, forgotten: 0 }],
        finalWrongCount: 0,
      },
      completedAt: '2026-12-28T00:00:05.000Z',
    };
    const completed = makeSnapshot({
      phase: 'completed', status: 'completed', testStage: 'final', words, stats,
      finalReview: round2.finalReview, report,
    });
    mocks.api.complete.mockResolvedValueOnce({ report, snapshot: completed });
    fireEvent.click(screen.getByRole('button', { name: '完成第 2 轮' }));
    await screen.findByText('学习测试报告');

    // 首测统计保留：会 1 / 忘记 3 / 本轮词数 4，首测错词清单保留。
    expect(Array.from(container.querySelectorAll('.report-stat__value')).map((node) => node.textContent)).toEqual(['1', '3', '4']);
    expect(Array.from(container.querySelectorAll('.forgot-list__word')).map((node) => node.textContent)).toEqual(['beta', 'gamma', 'delta']);
    expect(screen.getByText('首测忘记的词')).toBeTruthy();
    expect(screen.getByText(/共完成 2 轮/)).toBeTruthy();

    // finalReview 摘要与轮次表。
    expect(Array.from(container.querySelectorAll('.report__final-item strong')).map((node) => node.textContent)).toEqual(['3', '2', '0']);
    expect(screen.getByText('第 1 轮')).toBeTruthy();
    expect(screen.getByText('第 2 轮')).toBeTruthy();
    expect(container.querySelectorAll('.final-review-table tbody tr').length).toBe(2);
  });
});

describe('LearnSessionPage 识词重点星标', () => {
  it('heard 后才显示星标；点击乐观更新、成功提示，取消与失败回滚', async () => {
    const words = [
      sessionWord({ id: 1, headword: 'alpha', meaningZh: '阿尔法', heard: true, marked: false }),
      sessionWord({ id: 2, headword: 'beta', meaningZh: '贝塔', heard: false, marked: false }),
    ];
    mocks.snapshot = makeSnapshot({ phase: 'recognizing', groups: [{ groupNo: 1, wordIds: [1, 2] }], words });
    renderLearn();

    expect(screen.getByRole('button', { name: '标记为重点：alpha' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /标记为重点：beta|取消重点标记：beta/ })).toBeNull();

    // 乐观更新：请求还没返回，星标已经显示为已标记，且该卡保存中禁用。
    const markDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => markDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '标记为重点：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenCalledWith(1, true));
    const markPending = screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement;
    expect(markPending.getAttribute('aria-pressed')).toBe('true');
    expect(markPending.disabled).toBe(true);
    markDeferred.resolve({ wordId: 1, marked: true });
    await screen.findByText('已标为重点');
    await waitFor(() => expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).disabled).toBe(false));

    // 取消：同样先乐观变为未标记，成功后提示。
    const unmarkDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => unmarkDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '取消重点标记：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenLastCalledWith(1, false));
    expect((screen.getByRole('button', { name: '标记为重点：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    unmarkDeferred.resolve({ wordId: 1, marked: false });
    await screen.findByText('已取消重点');

    // 失败回滚：先乐观标记，请求失败后回到未标记并提示错误。
    const failDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => failDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '标记为重点：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenLastCalledWith(1, true));
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
    failDeferred.reject(new Error('保存重点标记失败，请重试'));
    await screen.findByText('保存重点标记失败，请重试');
    expect((screen.getByRole('button', { name: '标记为重点：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
  }, 20_000);

  it('学习测试页卡片星标先乐观更新、成功提示，失败回滚并提示', async () => {
    const words = [
      sessionWord({ id: 1, headword: 'alpha', meaningZh: '阿尔法', marked: false, answer: 'known', answeredAt: '2026-12-28T00:00:00.000Z' }),
    ];
    mocks.snapshot = makeSnapshot({ phase: 'testing', words, stats: { total: 1, answered: 1, known: 1, forgotten: 0 } });
    const { container } = renderLearn();

    // 测试页卡片：QuizBoard 通过父级 onMark 先乐观更新 snapshot，再请求服务端。
    const markDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => markDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '标记为重点：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenCalledWith(1, true));
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
    markDeferred.resolve({ wordId: 1, marked: true });
    await screen.findByText('已标为重点');

    // 取消失败时回滚到已标记，并保留错误提示。
    const failDeferred = deferred<{ wordId: number; marked: boolean }>();
    mocks.api.markWord.mockImplementationOnce(() => failDeferred.promise);
    fireEvent.click(screen.getByRole('button', { name: '取消重点标记：alpha' }));
    await waitFor(() => expect(mocks.api.markWord).toHaveBeenLastCalledWith(1, false));
    expect((screen.getByRole('button', { name: '标记为重点：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('false');
    failDeferred.reject(new Error('保存重点标记失败，请重试'));
    await screen.findByText('保存重点标记失败，请重试');
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('.answer-grid .word-card').length).toBe(1);
  }, 20_000);
});

describe('LearnSessionPage 学习报告', () => {
  it('首测全对时保留首测报告，不展示空的最后复习摘要', () => {
    const words = [sessionWord({ id: 1, headword: 'alpha', meaningZh: '阿尔法', answer: 'known', answeredAt: '2026-12-28T00:00:00.000Z' })];
    const report: SessionReport = {
      kind: 'learn_test', total: 1, known: 1, forgotten: 0, accuracy: null,
      forgottenWords: [], sessionTotal: null, sessionKnown: null, remainingDue: null,
      finalReview: { initialWrongCount: 0, rounds: [], finalWrongCount: 0 },
      completedAt: '2026-12-28T00:00:06.000Z',
    };
    mocks.snapshot = makeSnapshot({ phase: 'completed', status: 'completed', words, stats: { total: 1, answered: 1, known: 1, forgotten: 0 }, report });
    renderLearn();

    expect(screen.getByText('学习测试报告')).toBeTruthy();
    expect(screen.queryByText('最后复习')).toBeNull();
    expect(screen.getByText('忘记的词')).toBeTruthy();
    expect(screen.getByText('这一轮没有忘记的单词。')).toBeTruthy();
    expect(screen.getByText(/不会在这里重学/)).toBeTruthy();
  });
});
