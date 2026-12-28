// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QuizBoard } from '../QuizBoard';
import { ToastProvider } from '../Toast';
import type { SessionWord } from '../../api/types';

const mocks = vi.hoisted(() => ({
  playWordAudio: vi.fn(async (_word: string, _settings: { audioSource?: string; accent?: string }) => 'audio' as const),
}));

vi.mock('../../lib/audio', () => ({
  playWordAudio: mocks.playWordAudio,
  PlaybackCancelledError: class PlaybackCancelledError extends Error {
    constructor() { super('playback cancelled'); this.name = 'PlaybackCancelledError'; }
  },
}));

vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 1, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' },
    settings: { currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light' },
    banks: [], loading: false, bootError: null,
    login: vi.fn(), register: vi.fn(), logout: vi.fn(), updateSettings: vi.fn(), refresh: vi.fn(),
  }),
}));

vi.mock('../WordDetailDialog', () => ({ WordDetailDialog: () => null }));

function sessionWord(id: number, headword: string, meaningZh: string, overrides: Partial<SessionWord> = {}): SessionWord {
  return {
    id, headword, phoneticUs: 'ˈtest', phoneticUk: null, meaningZh, pos: 'n.',
    marked: false, heard: true, answer: null, answeredAt: null,
    source: 'today', groupNo: null, position: id, weight: null,
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function renderBoard(words: SessionWord[], overrides: Partial<Parameters<typeof QuizBoard>[0]> = {}) {
  return render(
    <ToastProvider>
      <QuizBoard
        words={words}
        stats={{ total: words.length, answered: words.filter((w) => w.answer !== null).length, known: words.filter((w) => w.answer === 'known').length, forgotten: words.filter((w) => w.answer === 'forgot').length }}
        onAnswer={vi.fn(async () => {})}
        onComplete={vi.fn(async () => {})}
        completeLabel="完成测试"
        {...overrides}
      />
    </ToastProvider>,
  );
}

function cardOf(container: HTMLElement, headword: string): HTMLElement {
  const cards = Array.from(container.querySelectorAll('article.word-card'));
  const card = cards.find((node) => (node.getAttribute('aria-label') ?? '').startsWith(headword + '，'));
  if (!card) throw new Error(`card not found: ${headword}`);
  return card as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('QuizBoard 卡片互斥与可改选作答', () => {
  it('同一时间只展开一个释义；点另一张先收起旧卡，旧卡下次点击先播放读音', async () => {
    const alpha = sessionWord(1, 'alpha', '阿尔法');
    const beta = sessionWord(2, 'beta', '贝塔');
    const { container } = renderBoard([alpha, beta]);
    const alphaCard = cardOf(container, 'alpha');
    const betaCard = cardOf(container, 'beta');

    fireEvent.click(alphaCard);
    await waitFor(() => expect(alphaCard.getAttribute('data-cycle-phase')).toBe('show'));
    fireEvent.click(alphaCard);
    await waitFor(() => expect(alphaCard.getAttribute('data-cycle-phase')).toBe('hide'));
    expect(screen.getByText('阿尔法')).toBeTruthy();

    fireEvent.click(betaCard);
    await waitFor(() => expect(betaCard.getAttribute('data-cycle-phase')).toBe('show'));
    await waitFor(() => expect(alphaCard.getAttribute('data-cycle-phase')).toBe('audio'));
    expect(screen.queryByText('阿尔法')).toBeNull();
    expect(mocks.playWordAudio).toHaveBeenLastCalledWith('beta', { audioSource: 'auto', accent: 'us' });

    mocks.playWordAudio.mockClear();
    fireEvent.click(alphaCard);
    await waitFor(() => expect(alphaCard.getAttribute('data-cycle-phase')).toBe('show'));
    expect(mocks.playWordAudio).toHaveBeenCalledWith('alpha', { audioSource: 'auto', accent: 'us' });
    expect(screen.queryByText('阿尔法')).toBeNull();
  });

  it('已作答的词仍可改选；保存中禁用按钮，完成后可再次改选', async () => {
    const answerDeferred = deferred();
    const onAnswer = vi.fn(() => answerDeferred.promise);
    const alpha = sessionWord(1, 'alpha', '阿尔法', { answer: 'known', answeredAt: '2026-12-28T00:00:00.000Z' });
    const { container } = renderBoard([alpha], { onAnswer });
    const yes = screen.getByRole('button', { name: '会：alpha' }) as HTMLButtonElement;
    const no = screen.getByRole('button', { name: '忘了：alpha' }) as HTMLButtonElement;
    expect(yes.getAttribute('aria-pressed')).toBe('true');
    expect(no.disabled).toBe(false);
    // 全部答完后仍处于已答状态，完成按钮可用。
    expect((screen.getByRole('button', { name: /完成测试/ }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(no);
    await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(1, 'forgot'));
    await waitFor(() => expect(no.disabled).toBe(true));
    expect(yes.disabled).toBe(true);

    answerDeferred.resolve();
    await waitFor(() => expect(no.disabled).toBe(false));
    expect(yes.disabled).toBe(false);
    expect(container.querySelectorAll('.word-card').length).toBe(1);
  });

  it('重点星标调用 onMark（含取消），保存中禁用，失败时提示', async () => {
    const alpha = sessionWord(1, 'alpha', '阿尔法', { marked: false });
    const markDeferred = deferred();
    const onMark = vi.fn(() => markDeferred.promise);
    const { rerender } = renderBoard([alpha], { onMark });

    const star = screen.getByRole('button', { name: '标记为重点：alpha' }) as HTMLButtonElement;
    expect(star.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(star);
    await waitFor(() => expect(onMark).toHaveBeenCalledWith(1, true));
    await waitFor(() => expect(star.disabled).toBe(true));
    markDeferred.resolve();
    await waitFor(() => expect(star.disabled).toBe(false));
    expect(await screen.findByText('已标为重点')).toBeTruthy();

    // 已标记的卡片：再点取消重点。
    const marked = { ...alpha, marked: true };
    rerender(
      <ToastProvider>
        <QuizBoard words={[marked]} stats={{ total: 1, answered: 0, known: 0, forgotten: 0 }} onAnswer={vi.fn(async () => {})} onComplete={vi.fn(async () => {})} onMark={onMark} completeLabel="完成测试" />
      </ToastProvider>,
    );
    const markedStar = screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement;
    expect(markedStar.getAttribute('aria-pressed')).toBe('true');
    onMark.mockRejectedValueOnce(new Error('标记保存失败'));
    fireEvent.click(markedStar);
    await waitFor(() => expect(onMark).toHaveBeenLastCalledWith(1, false));
    await screen.findByText('标记保存失败');
    expect(markedStar.getAttribute('aria-pressed')).toBe('true');

    // 未提供 onMark 时不显示星标。
    rerender(
      <ToastProvider>
        <QuizBoard words={[alpha]} stats={{ total: 1, answered: 0, known: 0, forgotten: 0 }} onAnswer={vi.fn(async () => {})} onComplete={vi.fn(async () => {})} completeLabel="完成测试" />
      </ToastProvider>,
    );
    expect(screen.queryByRole('button', { name: /标记为重点|取消重点标记/ })).toBeNull();
  });

  it('取消重点成功时提示「已取消重点」，且单卡保存中不锁住其他卡的星标', async () => {
    const alpha = sessionWord(1, 'alpha', '阿尔法', { marked: true });
    const beta = sessionWord(2, 'beta', '贝塔', { marked: false });
    const markDeferred = deferred();
    const onMark = vi.fn(() => markDeferred.promise);
    renderBoard([alpha, beta], { onMark });

    fireEvent.click(screen.getByRole('button', { name: '取消重点标记：alpha' }));
    await waitFor(() => expect(onMark).toHaveBeenCalledWith(1, false));
    expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).disabled).toBe(true);
    // 另一张卡的星标不受影响。
    expect((screen.getByRole('button', { name: '标记为重点：beta' }) as HTMLButtonElement).disabled).toBe(false);

    markDeferred.resolve();
    await screen.findByText('已取消重点');
    await waitFor(() => expect((screen.getByRole('button', { name: '取消重点标记：alpha' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('词单变化（下一轮）时重置本地的播放与展开状态', async () => {
    const alpha = sessionWord(1, 'alpha', '阿尔法');
    const beta = sessionWord(2, 'beta', '贝塔');
    const { container, rerender } = renderBoard([alpha, beta]);
    const betaCard = cardOf(container, 'beta');
    fireEvent.click(betaCard);
    await waitFor(() => expect(betaCard.getAttribute('data-cycle-phase')).toBe('show'));
    fireEvent.click(betaCard);
    await waitFor(() => expect(screen.getByText('贝塔')).toBeTruthy());

    rerender(
      <ToastProvider>
        <QuizBoard words={[beta]} stats={{ total: 1, answered: 0, known: 0, forgotten: 0 }} onAnswer={vi.fn(async () => {})} onComplete={vi.fn(async () => {})} completeLabel="完成第 2 轮" />
      </ToastProvider>,
    );
    const nextCard = cardOf(container, 'beta');
    await waitFor(() => expect(nextCard.getAttribute('data-cycle-phase')).toBe('audio'));
    expect(screen.queryByText('贝塔')).toBeNull();
  });
});
