import { api } from '../api/client';
import type { Settings } from '../api/types';

export class PlaybackCancelledError extends Error {
  constructor() { super('playback cancelled'); this.name = 'PlaybackCancelledError'; }
}

let cancelCurrent: (() => void) | null = null;
let sequence = 0;

function clearCurrent() {
  const cancel = cancelCurrent;
  cancelCurrent = null;
  cancel?.();
}

export function stopWordAudio(): void {
  sequence += 1;
  clearCurrent();
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
  }
}

function startAudio(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const audio = new Audio();
    let settled = false;
    const cleanup = () => {
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('error', onError);
      window.clearTimeout(timer);
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      cancelCurrent = null;
      fn();
    };
    const onPlaying = () => finish(resolve);
    const onError = () => finish(() => reject(new Error('AUDIO_LOAD_FAILED')));
    const timer = window.setTimeout(() => finish(() => reject(new Error('AUDIO_TIMEOUT'))), 7000);
    audio.preload = 'auto';
    audio.src = url;
    cancelCurrent = () => {
      audio.pause();
      audio.removeAttribute('src');
      finish(() => reject(new PlaybackCancelledError()));
    };
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('error', onError);
    try {
      const p = audio.play();
      if (p && typeof p.then === 'function') {
        // Per the HTML spec, play() resolves once playback has actually begun.
        // Some headless / muted environments never emit the 'playing' event, so
        // treat a resolved play() promise as a successful start as well.
        p.then(() => finish(resolve)).catch(() => finish(() => reject(new Error('AUDIO_PLAY_REJECTED'))));
      }
    } catch {
      finish(() => reject(new Error('AUDIO_PLAY_REJECTED')));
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
    let settled = false;
    const cleanup = () => { window.clearTimeout(timer); };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      cancelCurrent = null;
      fn();
    };
    const utterance = new SpeechSynthesisUtterance(word);
    utterance.lang = lang;
    utterance.rate = 0.92;
    const voices = synth.getVoices();
    const exact = voices.find((v) => v.lang.replace('_', '-').toLowerCase() === lang.toLowerCase());
    const anyEnglish = voices.find((v) => v.lang.toLowerCase().startsWith('en'));
    const chosenVoice = exact ?? anyEnglish;
    if (chosenVoice) utterance.voice = chosenVoice;
    utterance.onstart = () => finish(resolve);
    utterance.onerror = () => finish(() => reject(new Error('TTS_FAILED')));
    const timer = window.setTimeout(() => {
      if (synth.speaking) finish(resolve);
      else finish(() => reject(new Error('TTS_TIMEOUT')));
    }, 2200);
    cancelCurrent = () => {
      try { synth.cancel(); } catch { /* ignore */ }
      finish(() => reject(new PlaybackCancelledError()));
    };
    try {
      synth.cancel();
      synth.speak(utterance);
    } catch {
      finish(() => reject(new Error('TTS_FAILED')));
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
  try {
    await startTts(word, settings.accent === 'uk' ? 'en-GB' : 'en-US');
    return 'tts';
  } catch (e) {
    if (e instanceof PlaybackCancelledError || token !== sequence) throw new PlaybackCancelledError();
    throw new Error('发音播放失败，请重试或到设置里切换发音源');
  }
}
