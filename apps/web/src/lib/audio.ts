import { api } from '../api/client';
import type { Settings } from '../api/types';

export class PlaybackCancelledError extends Error {
  constructor() { super('playback cancelled'); this.name = 'PlaybackCancelledError'; }
}

let sharedAudio: HTMLAudioElement | null = null;
let cancelCurrent: (() => void) | null = null;
let sequence = 0;

function getSharedAudio(): HTMLAudioElement {
  if (!sharedAudio) sharedAudio = new Audio();
  return sharedAudio;
}

/** 立即停止元素发声并释放媒体资源（Safari/Chrome 均需 load() 重置解码器）。 */
function silenceAudio(audio: HTMLAudioElement): void {
  try { audio.pause(); } catch { /* ignore */ }
  try {
    audio.removeAttribute('src');
    audio.load();
  } catch { /* ignore */ }
}

function clearCurrent() {
  const cancel = cancelCurrent;
  cancelCurrent = null;
  cancel?.();
}

export function stopWordAudio(): void {
  sequence += 1;
  const hadActive = cancelCurrent !== null;
  clearCurrent();
  // 兜底：没有活动回调（如结束后残留播放）时确保共享 Audio 元素静音，且避免重复 load()。
  if (!hadActive && sharedAudio) silenceAudio(sharedAudio);
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  }
}

/**
 * 启动 Promise 在 playing / play() resolve 时即完成（返回 'audio'），
 * 但活动取消引用一直保留到 ended / error / abort / 主动 stop，确保播放中可停。
 */
function startAudio(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const audio = getSharedAudio();
    silenceAudio(audio);
    let started = false;
    let finished = false;

    const cleanupListeners = () => {
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
      audio.removeEventListener('abort', onAbort);
      window.clearTimeout(startTimer);
      window.clearTimeout(endGuardTimer);
    };
    const isActive = () => cancelCurrent === cancelFn;
    const clearActive = () => { if (isActive()) cancelCurrent = null; };

    const onPlaying = () => {
      if (finished || started) return;
      started = true;
      window.clearTimeout(startTimer);
      audio.removeEventListener('playing', onPlaying);
      resolve();
    };
    const onEnded = () => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      clearActive();
      silenceAudio(audio);
    };
    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      clearActive();
      if (!started) {
        silenceAudio(audio);
        reject(new PlaybackCancelledError());
      }
    };
    const onError = () => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      clearActive();
      silenceAudio(audio);
      if (!started) reject(new Error('AUDIO_LOAD_FAILED'));
    };

    const cancelFn = () => {
      if (finished) return;
      finished = true;
      cleanupListeners();
      clearActive();
      silenceAudio(audio);
      if (!started) reject(new PlaybackCancelledError());
    };

    // 启动超时仅约束起播阶段；起播后由 ended/error 清理，endGuard 防止异常环境永远不派发 ended。
    const startTimer = window.setTimeout(() => {
      if (finished || started) return;
      finished = true;
      cleanupListeners();
      clearActive();
      silenceAudio(audio);
      reject(new Error('AUDIO_TIMEOUT'));
    }, 7000);
    const endGuardTimer = window.setTimeout(onEnded, 60_000);

    audio.preload = 'auto';
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    audio.addEventListener('abort', onAbort);
    cancelCurrent = cancelFn;
    audio.src = url;

    try {
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        // Per the HTML spec, play() resolves once playback has actually begun.
        // Some headless / muted environments never emit the 'playing' event, so
        // treat a resolved play() promise as a successful start as well.
        p.then(onPlaying).catch(() => {
          if (finished || started) return;
          finished = true;
          cleanupListeners();
          clearActive();
          silenceAudio(audio);
          reject(new Error('AUDIO_PLAY_REJECTED'));
        });
      }
    } catch {
      if (finished) return;
      finished = true;
      cleanupListeners();
      clearActive();
      silenceAudio(audio);
      reject(new Error('AUDIO_PLAY_REJECTED'));
    }
  });
}

function startTts(word: string, lang: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      reject(new Error('TTS_UNAVAILABLE'));
      return;
    }
    const synth = window.speechSynthesis;
    let started = false;
    let finished = false;
    const utterance = new SpeechSynthesisUtterance(word);

    const cleanup = () => {
      window.clearTimeout(timer);
      window.clearTimeout(lifeTimer);
      utterance.onstart = null;
      utterance.onend = null;
      utterance.onerror = null;
    };
    const clearActive = () => { if (cancelCurrent === cancelFn) cancelCurrent = null; };
    const finishStart = () => {
      if (finished || started) return;
      started = true;
      window.clearTimeout(timer);
      resolve();
    };
    const onEnded = () => {
      if (finished) return;
      finished = true;
      cleanup();
      clearActive();
    };
    const onError = () => {
      if (finished) return;
      finished = true;
      cleanup();
      clearActive();
      if (!started) reject(new Error('TTS_FAILED'));
    };
    const cancelFn = () => {
      if (finished) return;
      finished = true;
      try { synth.cancel(); } catch { /* ignore */ }
      cleanup();
      clearActive();
      if (!started) reject(new PlaybackCancelledError());
    };

    utterance.lang = lang;
    utterance.rate = 0.92;
    const voices = synth.getVoices();
    const exact = voices.find((v) => v.lang.replace('_', '-').toLowerCase() === lang.toLowerCase());
    const anyEnglish = voices.find((v) => v.lang.toLowerCase().startsWith('en'));
    const chosenVoice = exact ?? anyEnglish;
    if (chosenVoice) utterance.voice = chosenVoice;
    utterance.onstart = finishStart;
    utterance.onend = onEnded;
    utterance.onerror = onError;
    const timer = window.setTimeout(() => {
      if (started || finished) return;
      if (synth.speaking) finishStart();
      else {
        finished = true;
        try { synth.cancel(); } catch { /* ignore */ }
        cleanup();
        clearActive();
        reject(new Error('TTS_TIMEOUT'));
      }
    }, 2200);
    const lifeTimer = window.setTimeout(onEnded, 30_000);
    cancelCurrent = cancelFn;
    try {
      synth.cancel();
      synth.speak(utterance);
    } catch {
      onError();
    }
  });
}

/**
 * Play a word using the configured server-side audio source.
 * Resolves only after playback has actually started. Falls back to browser TTS.
 */
export async function playWordAudio(word: string, settings: Pick<Settings, 'audioSource' | 'accent'>): Promise<'audio' | 'tts'> {
  const token = ++sequence;
  clearCurrent();
  try {
    await startAudio(api.audioUrl(word, settings.audioSource, settings.accent));
    return 'audio';
  } catch (e) {
    if (e instanceof PlaybackCancelledError || token !== sequence) throw new PlaybackCancelledError();
  }
  if (token !== sequence) throw new PlaybackCancelledError();
  try {
    await startTts(word, settings.accent === 'uk' ? 'en-GB' : 'en-US');
    return 'tts';
  } catch (e) {
    if (e instanceof PlaybackCancelledError || token !== sequence) throw new PlaybackCancelledError();
    throw new Error('发音播放失败，请重试或到设置里切换发音源');
  }
}
