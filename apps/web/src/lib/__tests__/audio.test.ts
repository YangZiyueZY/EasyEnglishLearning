// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaybackCancelledError, playWordAudio, stopWordAudio } from '../audio';

class FakeUtterance {
  lang = ''; rate = 1; voice: unknown = null;
  onstart: ((e: unknown) => void) | null = null;
  onend: ((e: unknown) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  constructor(public text: string) {}
}

class FakeAudio {
  static instances: FakeAudio[] = [];
  static nextPlayImpl: ((self: FakeAudio) => Promise<void>) | null = null;
  listeners = new Map<string, Set<EventListener>>();
  src = '';
  preload = '';
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn((name: string) => { if (name === 'src') this.src = ''; });
  constructor() { FakeAudio.instances.push(this); }
  addEventListener(type: string, fn: EventListener) {
    const set = this.listeners.get(type) ?? new Set<EventListener>();
    set.add(fn); this.listeners.set(type, set);
  }
  removeEventListener(type: string, fn: EventListener) { this.listeners.get(type)?.delete(fn); }
  emit(type: string) { for (const fn of [...(this.listeners.get(type) ?? [])]) fn(new Event(type)); }
  play(): Promise<void> {
    if (FakeAudio.nextPlayImpl) return FakeAudio.nextPlayImpl(this);
    return Promise.resolve().then(() => { this.emit('playing'); });
  }
}

const synthMock = { speaking: false, getVoices: vi.fn(() => []), speak: vi.fn(), cancel: vi.fn() };

beforeEach(() => {
  stopWordAudio();
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  FakeAudio.nextPlayImpl = null;
  Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: synthMock });
  synthMock.speak.mockReset();
  synthMock.cancel.mockClear();
});

afterEach(() => {
  stopWordAudio();
  vi.unstubAllGlobals();
});

describe('audio 播放生命周期与停止', () => {
  it('play() resolve 后 playWordAudio 返回 audio，stopWordAudio 仍能 pause 并清除 src/load', async () => {
    await expect(playWordAudio('apple', { audioSource: 'auto', accent: 'us' })).resolves.toBe('audio');
    const audio = FakeAudio.instances[0]!;
    audio.pause.mockClear(); audio.load.mockClear(); audio.removeAttribute.mockClear();
    expect(audio.src).not.toBe('');

    stopWordAudio();
    expect(audio.pause).toHaveBeenCalledTimes(1);
    expect(audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(audio.load).toHaveBeenCalled();
    expect(audio.src).toBe('');
  });

  it('切新词会立即停止上一段仍在播放的声音，并复用同一 HTMLAudioElement', async () => {
    await expect(playWordAudio('apple', { audioSource: 'auto', accent: 'us' })).resolves.toBe('audio');
    const shared = FakeAudio.instances[0]!;
    const countBefore = FakeAudio.instances.length;
    shared.pause.mockClear(); shared.removeAttribute.mockClear();

    await expect(playWordAudio('banana', { audioSource: 'auto', accent: 'us' })).resolves.toBe('audio');
    expect(shared.pause).toHaveBeenCalled();
    expect(shared.removeAttribute).toHaveBeenCalledWith('src');
    expect(FakeAudio.instances.length).toBe(countBefore);
    expect(shared.src).toContain('banana');
  });

  it('起播前 stopWordAudio 以 PlaybackCancelledError 取消且不回退 TTS', async () => {
    FakeAudio.nextPlayImpl = () => new Promise<void>(() => { /* 永不 resolve */ });
    const promise = playWordAudio('apple', { audioSource: 'auto', accent: 'us' });
    const assertion = expect(promise).rejects.toBeInstanceOf(PlaybackCancelledError);
    await Promise.resolve();
    stopWordAudio();
    await assertion;
    const audio = FakeAudio.instances[0]!;
    expect(audio.pause).toHaveBeenCalled();
    expect(audio.removeAttribute).toHaveBeenCalledWith('src');
    expect(synthMock.speak).not.toHaveBeenCalled();
  });

  it('音频加载失败后回退 TTS，且 TTS 起播后 stopWordAudio 可取消 synth 并清理回调', async () => {
    FakeAudio.nextPlayImpl = (self) => { queueMicrotask(() => self.emit('error')); return Promise.resolve(); };
    let utteranceRef: FakeUtterance | null = null;
    synthMock.speak.mockImplementation((u: FakeUtterance) => {
      utteranceRef = u;
      queueMicrotask(() => u.onstart?.({ utterance: u }));
    });
    const result = await playWordAudio('hello', { audioSource: 'auto', accent: 'uk' });
    expect(result).toBe('tts');
    expect(utteranceRef).not.toBeNull();
    synthMock.cancel.mockClear();
    stopWordAudio();
    expect(synthMock.cancel).toHaveBeenCalled();
    expect(utteranceRef!.onend).toBeNull();
    expect(utteranceRef!.onerror).toBeNull();
    expect(utteranceRef!.onstart).toBeNull();
  });
});