// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { WordDetailDialog, type WordDetailDialogProps } from '../WordDetailDialog';
import { ToastProvider } from '../Toast';
import { api, ApiError } from '../../api/client';
import type { DictionaryResult, QuickLookupResult, Word } from '../../api/types';

vi.mock('../../auth/AuthContext', () => ({
  useAuth: () => ({
    user: null,
    settings: {
      currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
      wordFontScale: 'standard', customFont: null,
    },
    banks: [], loading: false, bootError: null,
    login: async () => {}, register: async () => {}, logout: async () => {},
    updateSettings: async () => ({}), refresh: async () => {},
  }),
}));

vi.mock('../../lib/audio', () => ({
  stopWordAudio: vi.fn(),
  playWordAudio: vi.fn(async () => 'audio'),
  PlaybackCancelledError: class PlaybackCancelledError extends Error {},
}));

import { stopWordAudio } from '../../lib/audio';

const word: Word = {
  id: 10, headword: 'run', phoneticUs: 'rʌn', phoneticUk: 'rʌn', meaningZh: '跑；奔跑', pos: 'v.', marked: false,
};

function dictionary(overrides: Partial<DictionaryResult> = {}): DictionaryResult {
  return {
    word: 'run',
    phonetic: 'rʌn',
    phoneticUs: 'rʌn',
    phoneticUk: 'rʌn',
    definitions: [{ pos: 'v.', zh: '跑；奔跑', en: 'move quickly' }],
    examples: [{ en: 'I run every day.', zh: '我每天跑步。' }],
    source: 'iciba',
    requestedSource: 'auto',
    fallback: false,
    fetchedAt: '2026-12-27T00:00:00.000Z',
    ...overrides,
  };
}

function quick(wordText: string, overrides: Partial<QuickLookupResult> = {}): QuickLookupResult {
  return {
    word: wordText,
    phonetic: 'ˈevri',
    phoneticUs: 'ˈevri',
    phoneticUk: 'ˈevri',
    definitions: [{ pos: 'det.', zh: '每一个' }],
    examples: [{ en: 'Every day I run.', zh: '我每天跑步。' }],
    source: 'iciba',
    requestedSource: 'auto',
    fallback: false,
    fetchedAt: '2026-12-27T00:00:00.000Z',
    queriedWord: wordText,
    matchedWord: wordText,
    lemmaFallback: false,
    mark: { wordId: 20, bankId: 1, marked: false },
    ...overrides,
  };
}

function renderDialog(props: Partial<WordDetailDialogProps> = {}) {
  const onClose = props.onClose ?? vi.fn();
  const onMarkChange = props.onMarkChange ?? vi.fn();
  const utils = render(
    <ToastProvider>
      <WordDetailDialog word={word} open onClose={onClose} onMarkChange={onMarkChange} {...props} />
    </ToastProvider>,
  );
  return { ...utils, onClose, onMarkChange };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(stopWordAudio).mockClear();
  vi.spyOn(api, 'lookup').mockResolvedValue(dictionary());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('WordDetailDialog', () => {
  it('renders the main word detail with US/UK audio, source badge, examples and a star toggle', async () => {
    const { onMarkChange, onClose } = renderDialog();
    expect(await screen.findByText('跑；奔跑')).toBeTruthy();
    expect(screen.getByText(/释义来源：爱词霸/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '播放 run 的美音' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '播放 run 的英音' })).toBeTruthy();

    const markSpy = vi.spyOn(api, 'markWord').mockResolvedValue({ wordId: 10, marked: true });
    const star = screen.getByRole('button', { name: '把 run 标为重点' });
    expect(star.getAttribute('aria-pressed')).toBe('false');
    expect(star.textContent).toContain('标为重点');
    fireEvent.click(star);
    await waitFor(() => expect(markSpy).toHaveBeenCalledWith(10, true));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '取消 run 的重点标记' }).getAttribute('aria-pressed')).toBe('true');
    });
    expect(onMarkChange).toHaveBeenCalledWith(10, true);
    // 已标记后按钮直接写「取消重点」，点击即取消，并提示成功。
    const markedButton = screen.getByRole('button', { name: '取消 run 的重点标记' });
    expect(markedButton.textContent).toContain('取消重点');
    expect(markedButton.textContent).not.toContain('已标重点');
    expect(await screen.findByText('已标为重点')).toBeTruthy();

    // example sentence words are real buttons
    const example = screen.getByLabelText('例句');
    expect(within(example).getAllByRole('button').map((b) => b.textContent)).toEqual(['I', 'run', 'every', 'day']);

    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(stopWordAudio).toHaveBeenCalled();
  });

  it('shows quick info for an example word, toggles its mark, switches to full detail and walks the back stack', async () => {
    renderDialog();
    await screen.findByText('跑；奔跑');
    const quickSpy = vi.spyOn(api, 'quickLookup').mockImplementation(async (w) => quick(w, {
      definitions: w === 'every'
        ? [{ pos: 'det.', zh: '每一个' }, { pos: 'adj.', zh: '每' }]
        : [{ pos: 'n.', zh: `${w} 的释义` }],
    }));
    const markSpy = vi.spyOn(api, 'markWord').mockResolvedValue({ wordId: 20, marked: true });
    const example = screen.getByLabelText('例句');
    fireEvent.click(within(example).getByRole('button', { name: 'every' }));

    const quickInfo = await screen.findByRole('dialog', { name: 'every 速查' });
    expect(quickSpy).toHaveBeenCalledWith('every');
    await waitFor(() => expect(within(quickInfo).getByText('每一个')).toBeTruthy());
    expect(within(quickInfo).getByRole('button', { name: '播放 every 的美音' })).toBeTruthy();
    expect(within(quickInfo).getByRole('button', { name: '播放 every 的英音' })).toBeTruthy();
    expect(within(example).getByRole('button', { name: 'every' }).className).toContain('is-selected');

    fireEvent.click(within(quickInfo).getByRole('button', { name: '把 every 标为重点' }));
    await waitFor(() => expect(markSpy).toHaveBeenCalledWith(20, true));
    await waitFor(() => {
      expect(within(quickInfo).getByRole('button', { name: '取消 every 的重点标记' }).getAttribute('aria-pressed')).toBe('true');
    });
    expect(within(quickInfo).getByRole('button', { name: '取消 every 的重点标记' }).textContent).toContain('取消重点');
    expect(within(quickInfo).queryByText('已标重点')).toBeNull();

    fireEvent.click(within(quickInfo).getByRole('button', { name: /详细释义/ }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'every 速查' })).toBeNull());
    const detail = screen.getByRole('dialog', { name: 'every' });
    expect(within(detail).getByText('每一个')).toBeTruthy();
    expect(within(detail).getByRole('button', { name: /返回原词/ })).toBeTruthy();
    expect(stopWordAudio).toHaveBeenCalled();

    // detailed target keeps clickable examples; opening another word pushes onto the stack
    const targetExample = within(detail).getByLabelText('例句');
    fireEvent.click(within(targetExample).getByRole('button', { name: 'day' }));
    const dayQuick = await screen.findByRole('dialog', { name: 'day 速查' });
    await waitFor(() => expect(within(dayQuick).getByText('day 的释义')).toBeTruthy());
    fireEvent.click(within(dayQuick).getByRole('button', { name: /详细释义/ }));
    const dayDetail = screen.getByRole('dialog', { name: 'day' });
    expect(within(dayDetail).getByRole('button', { name: /返回上一词/ })).toBeTruthy();

    fireEvent.click(within(dayDetail).getByRole('button', { name: /返回上一词/ }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'every' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /返回原词/ }));
    await waitFor(() => expect(screen.getByRole('dialog', { name: 'run' })).toBeTruthy());
    expect(screen.getByText('跑；奔跑')).toBeTruthy();
  });

  it('caches quick lookups per word, updates the popover for another word, and closes the popover before the modal on Escape', async () => {
    const { onClose } = renderDialog();
    await screen.findByText('跑；奔跑');
    const quickSpy = vi.spyOn(api, 'quickLookup').mockImplementation(async (w) => quick(w));
    const example = screen.getByLabelText('例句');

    fireEvent.click(within(example).getByRole('button', { name: 'every' }));
    await screen.findByRole('dialog', { name: 'every 速查' });
    await waitFor(() => expect(quickSpy).toHaveBeenCalledTimes(1));

    fireEvent.click(within(example).getByRole('button', { name: 'day' }));
    await screen.findByRole('dialog', { name: 'day 速查' });
    await waitFor(() => expect(quickSpy).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('dialog', { name: 'every 速查' })).toBeNull();
    const dayButton = within(example).getByRole('button', { name: 'day' });

    // Escape closes only the popover; the modal stays open
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'day 速查' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'run' })).toBeTruthy();
    // keyboard focus returns to the clicked word button
    expect(document.activeElement).toBe(dayButton);

    // reopening the same word hits the cache
    fireEvent.click(dayButton);
    await screen.findByRole('dialog', { name: 'day 速查' });
    expect(quickSpy).toHaveBeenCalledTimes(2);

    // a second Escape closes the modal
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'day 速查' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('shows not-found and error states with retry, and closes the popover on outside click', async () => {
    renderDialog();
    await screen.findByText('跑；奔跑');
    const quickSpy = vi.spyOn(api, 'quickLookup')
      .mockRejectedValueOnce(new ApiError(404, 'WORD_NOT_FOUND', '未找到该单词'))
      .mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', '服务暂时不可用'))
      .mockResolvedValueOnce(quick('every'));
    const example = screen.getByLabelText('例句');
    fireEvent.click(within(example).getByRole('button', { name: 'every' }));
    const popover = await screen.findByRole('dialog', { name: 'every 速查' });

    await waitFor(() => expect(within(popover).getByText(/未找到「every」的释义/)).toBeTruthy());
    expect(within(popover).queryByRole('button', { name: '详细释义' })).toBeNull();

    fireEvent.click(within(popover).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(within(popover).getByText('服务暂时不可用')).toBeTruthy());

    fireEvent.click(within(popover).getByRole('button', { name: /重试/ }));
    await waitFor(() => expect(within(popover).getByText('每一个')).toBeTruthy());
    expect(within(popover).getByRole('button', { name: /详细释义/ })).toBeTruthy();
    expect(quickSpy).toHaveBeenCalledTimes(3);

    fireEvent.mouseDown(document.body);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'every 速查' })).toBeNull());
    expect(screen.getByRole('dialog', { name: 'run' })).toBeTruthy();
  });

  it('labels lemma fallbacks as 按原形 X 查询 and omits the star when no mark metadata exists', async () => {
    vi.mocked(api.lookup).mockResolvedValue(dictionary({ examples: [{ en: 'She is running fast.', zh: '她跑得很快。' }] }));
    renderDialog();
    await screen.findByText('跑；奔跑');
    vi.spyOn(api, 'quickLookup').mockResolvedValue(quick('running', {
      word: 'run',
      matchedWord: 'run',
      queriedWord: 'running',
      lemmaFallback: true,
      phoneticUs: 'rʌn',
      phoneticUk: 'rʌn',
      definitions: [{ pos: 'v.', zh: '跑' }],
      mark: null,
    }));
    const example = screen.getByLabelText('例句');
    fireEvent.click(within(example).getByRole('button', { name: 'running' }));
    const popover = await screen.findByRole('dialog', { name: 'running 速查' });
    await waitFor(() => expect(within(popover).getByText(/按原形 run 查询/)).toBeTruthy());
    expect(within(popover).getByRole('button', { name: '播放 run 的美音' })).toBeTruthy();
    expect(within(popover).queryByRole('button', { name: /标为重点|已标重点|重点标记/ })).toBeNull();
    expect(within(popover).getByText('跑')).toBeTruthy();
  });

  it('optimistically switches to 取消重点 and rolls back with an error toast when saving fails', async () => {
    const { onMarkChange } = renderDialog();
    await screen.findByText('跑；奔跑');
    let rejectMark!: (reason?: unknown) => void;
    const markSpy = vi.spyOn(api, 'markWord').mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectMark = reject; }),
    );
    fireEvent.click(screen.getByRole('button', { name: '把 run 标为重点' }));
    // 请求未返回时按钮已乐观切换为「取消重点」。
    const optimistic = screen.getByRole('button', { name: '取消 run 的重点标记' });
    expect(optimistic.getAttribute('aria-pressed')).toBe('true');
    expect(optimistic.textContent).toContain('取消重点');
    expect((optimistic as HTMLButtonElement).disabled).toBe(true);
    expect(onMarkChange).toHaveBeenCalledWith(10, true);

    rejectMark(new ApiError(500, 'INTERNAL_ERROR', '保存重点标记失败'));
    await screen.findByText('保存重点标记失败');
    const rolledBack = screen.getByRole('button', { name: '把 run 标为重点' });
    expect(rolledBack.getAttribute('aria-pressed')).toBe('false');
    expect(rolledBack.textContent).toContain('标为重点');
    expect(onMarkChange).toHaveBeenLastCalledWith(10, false);
    expect(markSpy).toHaveBeenCalledWith(10, true);
  });

  it('keeps the main lookup error and retry behaviour', async () => {
    const lookup = vi.mocked(api.lookup);
    lookup.mockRejectedValueOnce(new ApiError(404, 'WORD_NOT_FOUND', '未找到该单词'));
    lookup.mockResolvedValueOnce(dictionary());
    renderDialog();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('未找到该单词');
    fireEvent.click(within(alert).getByRole('button', { name: /重试/ }));
    expect(await screen.findByText('跑；奔跑')).toBeTruthy();
  });

  it('turns the popover into a bottom sheet on narrow screens (≤600px)', async () => {
    const original = Object.getOwnPropertyDescriptor(window, 'matchMedia');
    const fakeMatchMedia = (query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as unknown as MediaQueryList;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => fakeMatchMedia(query),
    });
    try {
      renderDialog();
      await screen.findByText('跑；奔跑');
      vi.spyOn(api, 'quickLookup').mockResolvedValue(quick('every'));
      const example = screen.getByLabelText('例句');
      fireEvent.click(within(example).getByRole('button', { name: 'every' }));
      const popover = await screen.findByRole('dialog', { name: 'every 速查' });
      await waitFor(() => expect(within(popover).getByText('每一个')).toBeTruthy());
      expect(popover.className).toContain('lookup-quick--sheet');
      // no inline desktop coordinates: CSS pins the sheet to the bottom edge
      expect(popover.style.top).toBe('');
      expect(popover.style.left).toBe('');
    } finally {
      if (original) Object.defineProperty(window, 'matchMedia', original);
      else delete (window as unknown as Record<string, unknown>).matchMedia;
    }
  });
});
