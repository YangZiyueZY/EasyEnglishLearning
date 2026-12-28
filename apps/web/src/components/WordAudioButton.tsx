import { memo, useState, type MouseEvent } from 'react';
import { useAuth } from '../auth/AuthContext';
import { playWordAudio, PlaybackCancelledError } from '../lib/audio';
import type { Accent, AudioSourceChoice } from '../api/types';
import { Glyph } from './Glyph';
import { useToast } from './Toast';

export interface WordAudioButtonProps {
  word: string;
  accent?: 'us' | 'uk';
  size?: number;
  className?: string;
  ariaLabel?: string;
}

interface InnerProps extends WordAudioButtonProps {
  audioSource: AudioSourceChoice;
  defaultAccent: Accent;
}

/**
 * Memoized button subtree: unrelated auth updates (fontLoading / fontError / banks) re-render
 * only the thin wrapper, never the icon or the audio state.
 */
const WordAudioButtonInner = memo(function WordAudioButtonInner({ word, accent, size = 18, className = '', ariaLabel, audioSource, defaultAccent }: InnerProps) {
  const toast = useToast();
  const [loading, setLoading] = useState(false);

  async function play(e: MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    if (loading) return;
    setLoading(true);
    try {
      await playWordAudio(word, {
        audioSource,
        accent: accent ?? defaultAccent,
      });
    } catch (err) {
      if (!(err instanceof PlaybackCancelledError)) {
        toast(err instanceof Error ? err.message : '发音播放失败', 'warn');
      }
    } finally { setLoading(false); }
  }

  return (
    <button
      type="button"
      className={`icon-btn word-audio-btn ${loading ? 'is-loading' : ''} ${className}`.trim()}
      onClick={(e) => void play(e)}
      onKeyDown={(e) => e.stopPropagation()}
      disabled={loading}
      aria-label={ariaLabel ?? `播放 ${word} 的读音`}
      title={accent === 'uk' ? '播放英音' : accent === 'us' ? '播放美音' : '播放读音'}
      aria-busy={loading}
    >
      <Glyph name="volume" size={size} />
    </button>
  );
});

/** Shared pronunciation button used by word cards, dictionary dialogs and example lookups. */
export const WordAudioButton = memo(function WordAudioButton(props: WordAudioButtonProps) {
  const { settings } = useAuth();
  return (
    <WordAudioButtonInner
      {...props}
      audioSource={settings?.audioSource ?? 'auto'}
      defaultAccent={settings?.accent ?? 'us'}
    />
  );
});
