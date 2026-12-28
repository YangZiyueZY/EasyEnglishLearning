// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSession } from '../useSession';
import type { SessionSnapshot, SessionWord } from '../../api/types';

const mocks = vi.hoisted(() => ({ getSession: vi.fn() }));

vi.mock('../../api/client', () => ({ api: { getSession: mocks.getSession } }));

function word(id: number, answer: 'known' | 'forgot' | null): SessionWord {
  return {
    id, headword: 'w' + id, phoneticUs: 'w', phoneticUk: null, meaningZh: '词' + id, pos: null,
    marked: false, heard: true, answer, answeredAt: null, source: 'screened_unknown', groupNo: null, position: id, weight: null,
  };
}

function snapshot(revision: number, answers: Array<'known' | 'forgot' | null> = [null, null]): SessionSnapshot {
  return {
    id: 7, bankId: 1, bankTitle: '测试词库', kind: 'learn', phase: 'testing', status: 'active',
    testStage: 'initial', localDate: '2026-12-28', revision,
    createdAt: '2026-12-27T16:00:00.000Z', updatedAt: '2026-12-27T16:00:00.000Z',
    screening: null, words: answers.map((a, i) => word(i + 1, a)), groups: [],
    stats: { total: answers.length, answered: answers.filter(Boolean).length, known: 0, forgotten: 0 },
    finalReview: null, report: null,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let session: ReturnType<typeof useSession> | null = null;

function Probe() {
  const s = useSession(7);
  session = s;
  return (
    <div>
      <output data-testid="revision">{s.snapshot ? String(s.snapshot.revision) : 'none'}</output>
      <output data-testid="answers">{s.snapshot ? s.snapshot.words.map((w) => w.answer ?? '-').join(',') : ''}</output>
    </div>
  );
}

beforeEach(() => { vi.resetAllMocks(); session = null; });
afterEach(() => { cleanup(); });

describe('useSession 静默轮询与本地写入的竞态', () => {
  it('本地作答后，先前发起的静默刷新返回过期快照时不会回滚', async () => {
    mocks.getSession.mockResolvedValueOnce(snapshot(1));
    render(<Probe />);
    await screen.findByText('1');

    const stale = deferred<SessionSnapshot>();
    mocks.getSession.mockReturnValueOnce(stale.promise);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(2));

    act(() => {
      session!.setSnapshot((prev) => prev ? {
        ...prev,
        revision: 3,
        words: prev.words.map((w) => w.id === 1 ? { ...w, answer: 'known' as const, answeredAt: '2026-12-28T00:00:01.000Z' } : w),
      } : prev);
    });
    expect(screen.getByTestId('revision').textContent).toBe('3');
    expect(screen.getByTestId('answers').textContent).toBe('known,-');

    await act(async () => { stale.resolve(snapshot(1)); await stale.promise; });
    expect(screen.getByTestId('revision').textContent).toBe('3');
    expect(screen.getByTestId('answers').textContent).toBe('known,-');
  });

  it('没有本地变更时静默刷新照常更新；发起后发生本地变更则丢弃该次响应', async () => {
    mocks.getSession.mockResolvedValueOnce(snapshot(1));
    render(<Probe />);
    await screen.findByText('1');

    const fresh = deferred<SessionSnapshot>();
    mocks.getSession.mockReturnValueOnce(fresh.promise);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(2));
    await act(async () => { fresh.resolve(snapshot(2, ['forgot', null])); await fresh.promise; });
    expect(screen.getByTestId('revision').textContent).toBe('2');
    expect(screen.getByTestId('answers').textContent).toBe('forgot,-');

    const stale = deferred<SessionSnapshot>();
    mocks.getSession.mockReturnValueOnce(stale.promise);
    act(() => { window.dispatchEvent(new Event('focus')); });
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(3));
    act(() => {
      session!.setSnapshot((prev) => prev ? {
        ...prev,
        revision: 4,
        words: prev.words.map((w) => w.id === 2 ? { ...w, answer: 'known' as const, answeredAt: '2026-12-28T00:00:02.000Z' } : w),
      } : prev);
    });
    await act(async () => { stale.resolve(snapshot(2, ['forgot', null])); await stale.promise; });
    expect(screen.getByTestId('revision').textContent).toBe('4');
    expect(screen.getByTestId('answers').textContent).toBe('forgot,known');
  });
});

describe('useSession 前台事件单在途去重与可见性守卫', () => {
  it('focus 与 visibilitychange 连续同时触发且请求在途时只请求一次', async () => {
    mocks.getSession.mockResolvedValueOnce(snapshot(1));
    render(<Probe />);
    await screen.findByText('1');

    const pending = deferred<SessionSnapshot>();
    mocks.getSession.mockReturnValueOnce(pending.promise);
    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await vi.waitFor(() => expect(mocks.getSession).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(mocks.getSession).toHaveBeenCalledTimes(2);
    await act(async () => { pending.resolve(snapshot(2)); await pending.promise; });
    expect(screen.getByTestId('revision').textContent).toBe('2');
  });

  it('document.visibilityState 为 hidden 时不发起静默刷新', async () => {
    mocks.getSession.mockResolvedValueOnce(snapshot(1));
    render(<Probe />);
    await screen.findByText('1');
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(mocks.getSession).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
