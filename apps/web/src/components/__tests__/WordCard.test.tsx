// @vitest-environment jsdom
import { useState, type ComponentProps, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WordCard } from '../WordCard';
import { ToastProvider } from '../Toast';
import type { Word } from '../../api/types';

const mocks = vi.hoisted(() => ({
  playWordAudio: vi.fn(async (_word: string, _settings: { audioSource?: string; accent?: string }) => 'audio' as const),
  stopWordAudio: vi.fn(),
}));

vi.mock('../../lib/audio', () => ({
  playWordAudio: mocks.playWordAudio,
  stopWordAudio: mocks.stopWordAudio,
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

const word: Word = { id: 1, headword: 'apple', phoneticUs: 'ˈæpl', phoneticUk: null, meaningZh: '苹果', pos: 'n.' };

function wrap(node: ReactNode) {
  return <ToastProvider>{node}</ToastProvider>;
}

function baseProps(overrides: Partial<ComponentProps<typeof WordCard>> = {}): ComponentProps<typeof WordCard> {
  return {
    word,
    played: false,
    revealed: false,
    onPlay: vi.fn(async () => true),
    onReveal: vi.fn(),
    onHide: vi.fn(),
    onDictionary: vi.fn(),
    ...overrides,
  };
}

function cardOf(container: HTMLElement): HTMLElement {
  const card = container.querySelector('article.word-card');
  if (!card) throw new Error('word card not found');
  return card as HTMLElement;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('WordCard 交互', () => {
  it('点击卡片循环播放读音 → 显示中文 → 隐藏中文', async () => {
    const props = baseProps();
    const { container } = render(wrap(<WordCard {...props} />));
    const card = cardOf(container);
    expect(card.getAttribute('data-cycle-phase')).toBe('audio');

    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('show'));
    expect(props.onPlay).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('苹果')).toBeNull();

    fireEvent.click(card);
    expect(props.onReveal).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('hide'));

    fireEvent.click(card);
    expect(props.onHide).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('audio'));
  });

  it('父级关闭卡片后 phase 重置为 audio，下次点击先播放读音', async () => {
    const onPlaySpy = vi.fn();
    const onRevealSpy = vi.fn();
    function Harness() {
      const [played, setPlayed] = useState(false);
      const [revealed, setRevealed] = useState(false);
      return (
        <ToastProvider>
          <button type="button" onClick={() => { setPlayed(false); setRevealed(false); }}>close-from-parent</button>
          <WordCard
            word={word}
            played={played}
            revealed={revealed}
            onPlay={async () => { onPlaySpy(); setPlayed(true); return true; }}
            onReveal={() => { onRevealSpy(); setRevealed(true); }}
            onHide={() => setRevealed(false)}
            onDictionary={vi.fn()}
          />
        </ToastProvider>
      );
    }
    const { container } = render(<Harness />);
    const card = cardOf(container);

    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('show'));
    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('hide'));
    expect(screen.getByText('苹果')).toBeTruthy();

    // 另一张卡开始播放时父级关闭本卡（played / revealed 同时清空）。
    fireEvent.click(screen.getByRole('button', { name: 'close-from-parent' }));
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('audio'));
    expect(screen.queryByText('苹果')).toBeNull();

    fireEvent.click(card);
    await waitFor(() => expect(card.getAttribute('data-cycle-phase')).toBe('show'));
    expect(onPlaySpy).toHaveBeenCalledTimes(2);
    expect(onRevealSpy).toHaveBeenCalledTimes(1);
  });

  it('已有答案不禁用，可改选；只有 busy / 不可用状态才禁用', () => {
    const onAnswer = vi.fn();
    const props = baseProps({
      answer: 'known', showAnswers: true, onAnswer,
      knownLabel: '会', negativeLabel: '忘了', negativeValue: 'forgot',
    });
    const { rerender } = render(wrap(<WordCard {...props} />));
    const yes = screen.getByRole('button', { name: '会：apple' }) as HTMLButtonElement;
    const no = screen.getByRole('button', { name: '忘了：apple' }) as HTMLButtonElement;
    expect(yes.disabled).toBe(false);
    expect(no.disabled).toBe(false);
    expect(yes.getAttribute('aria-pressed')).toBe('true');
    expect(no.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(no);
    expect(onAnswer).toHaveBeenCalledWith('forgot');
    fireEvent.click(yes);
    expect(onAnswer).toHaveBeenCalledWith('known');

    rerender(wrap(<WordCard {...props} answerBusy />));
    expect((screen.getByRole('button', { name: '会：apple' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '忘了：apple' }) as HTMLButtonElement).disabled).toBe(true);

    rerender(wrap(<WordCard {...props} answersDisabled />));
    expect((screen.getByRole('button', { name: '会：apple' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '忘了：apple' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('重点星标只在 showMark 时出现，再点取消，且不触发卡片循环', () => {
    const onMark = vi.fn();
    const props = baseProps({ showMark: false, onMark });
    const { rerender } = render(wrap(<WordCard {...props} />));
    expect(screen.queryByRole('button', { name: /标记为重点|取消重点标记/ })).toBeNull();

    rerender(wrap(<WordCard {...props} showMark marked={false} />));
    const star = screen.getByRole('button', { name: '标记为重点：apple' }) as HTMLButtonElement;
    expect(star.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(star);
    expect(onMark).toHaveBeenCalledTimes(1);
    expect(props.onPlay).not.toHaveBeenCalled();
    expect(props.onDictionary).not.toHaveBeenCalled();

    rerender(wrap(<WordCard {...props} showMark marked markBusy />));
    const markedStar = screen.getByRole('button', { name: '取消重点标记：apple' }) as HTMLButtonElement;
    expect(markedStar.getAttribute('aria-pressed')).toBe('true');
    expect(markedStar.disabled).toBe(true);
  });

  it('展开释义时在音标旁提供对应口音的发音按钮，且不触发卡片循环', async () => {
    const props = baseProps({ revealed: true });
    const { container, rerender } = render(wrap(<WordCard {...props} />));
    expect(container.querySelector('.word-card__phonetic-accent')?.textContent).toBe('US');
    const usButton = screen.getByRole('button', { name: '播放 apple 的美音' });
    fireEvent.click(usButton);
    await waitFor(() => expect(mocks.playWordAudio).toHaveBeenCalledWith('apple', { audioSource: 'auto', accent: 'us' }));
    expect(props.onPlay).not.toHaveBeenCalled();
    expect(props.onReveal).not.toHaveBeenCalled();
    expect(props.onHide).not.toHaveBeenCalled();

    mocks.playWordAudio.mockClear();
    const ukWord: Word = { ...word, phoneticUs: null, phoneticUk: 'ˈæpl' };
    rerender(wrap(<WordCard {...props} word={ukWord} revealed />));
    expect(container.querySelector('.word-card__phonetic-accent')?.textContent).toBe('UK');
    fireEvent.click(screen.getByRole('button', { name: '播放 apple 的英音' }));
    await waitFor(() => expect(mocks.playWordAudio).toHaveBeenCalledWith('apple', { audioSource: 'auto', accent: 'uk' }));

    rerender(wrap(<WordCard {...props} word={ukWord} revealed={false} />));
    expect(screen.queryByRole('button', { name: /播放 apple 的(美|英)音/ })).toBeNull();
  });

  it('长词按字符数获得缩小字号的类名，便于自然换行不溢出', () => {
    const props = baseProps({ revealed: true });
    const { container, rerender } = render(wrap(<WordCard {...props} />));
    expect(container.querySelector('.word-card__word')?.className).not.toContain('--long');

    rerender(wrap(<WordCard {...props} word={{ ...word, headword: 'communication' }} />));
    expect(container.querySelector('.word-card__word')?.className).toContain('word-card__word--long');

    rerender(wrap(<WordCard {...props} word={{ ...word, headword: 'electroencephalogram' }} />));
    expect(container.querySelector('.word-card__word')?.className).toContain('word-card__word--xlong');
  });
});
