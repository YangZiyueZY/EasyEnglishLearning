import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Word } from '../api/types';
import { Glyph } from './Glyph';
import { WordAudioButton } from './WordAudioButton';

export interface WordCardProps {
  word: Word;
  index?: number;
  played: boolean;
  revealed: boolean;
  heard?: boolean;
  answer?: 'known' | 'forgot' | 'unknown' | null;
  /** Resolve true only when playback actually started; false keeps the cycle on "play". */
  onPlay: () => Promise<boolean>;
  onReveal: () => void;
  onHide?: () => void;
  onDictionary: () => void;
  onAnswer?: (value: 'known' | 'forgot' | 'unknown') => void;
  showAnswers?: boolean;
  answersDisabled?: boolean;
  answerBusy?: boolean;
  knownLabel?: string;
  negativeLabel?: string;
  negativeValue?: 'forgot' | 'unknown';
  tag?: string;
  /** Show the important-word star (recognize: only once heard; quiz pages: always). */
  showMark?: boolean;
  marked?: boolean;
  markBusy?: boolean;
  onMark?: () => void;
}

function wordLengthClass(headword: string): string {
  const length = [...headword].length;
  if (length >= 18) return ' word-card__word--xlong';
  if (length >= 12) return ' word-card__word--long';
  return '';
}

export function WordCard({
  word, index, played, revealed, heard, answer,
  onPlay, onReveal, onHide, onDictionary, onAnswer,
  showAnswers = false, answersDisabled = false, answerBusy = false,
  knownLabel = '认识', negativeLabel = '不认识', negativeValue = 'unknown', tag,
  showMark = false, marked = false, markBusy = false, onMark,
}: WordCardProps) {
  const [loading, setLoading] = useState(false);
  type CyclePhase = 'audio' | 'show' | 'hide';
  const [phase, setPhase] = useState<CyclePhase>(() => revealed ? 'hide' : played ? 'show' : 'audio');
  const prevRevealed = useRef(revealed);

  // Parent-driven resets (undo, group switch, another card being opened, answer reset)
  // restart the cycle so the next click on this card plays the audio first again.
  useEffect(() => {
    const wasRevealed = prevRevealed.current;
    prevRevealed.current = revealed;
    if (revealed) { setPhase('hide'); return; }
    if (!played || wasRevealed) setPhase('audio');
  }, [revealed, played]);

  async function playThenAdvance() {
    if (loading) return;
    setLoading(true);
    try {
      const started = await onPlay();
      if (started) setPhase('show');
    } catch {
      /* parent surfaces the error; stay on the play step for retry */
    } finally { setLoading(false); }
  }

  async function activate(): Promise<void> {
    if (loading) return;
    if (phase === 'audio') { await playThenAdvance(); return; }
    if (phase === 'show') { onReveal(); setPhase('hide'); return; }
    onHide?.();
    setPhase('audio');
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.target !== e.currentTarget) return;
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void activate(); }
  }

  const stateClass = answer === 'known' ? 'is-known' : answer === 'forgot' || answer === 'unknown' ? 'is-forgot' : '';
  const status = loading ? '正在加载读音'
    : phase === 'hide' ? '已显示中文，再点击隐藏中文'
      : phase === 'show' ? '已播放读音，再点击显示中文'
        : played ? '中文已隐藏，再点击播放读音' : '点击播放读音';
  const actionLabel = phase === 'audio' ? '播放 ' + word.headword + ' 的发音'
    : phase === 'show' ? '显示 ' + word.headword + ' 的中文'
      : '隐藏 ' + word.headword + ' 的中文';
  const shownPhonetic = word.phoneticUs || word.phoneticUk;
  const phoneticAccent: 'us' | 'uk' = word.phoneticUs ? 'us' : 'uk';
  const wordClass = wordLengthClass(word.headword);
  const markLabel = marked ? `取消重点标记：${word.headword}` : `标记为重点：${word.headword}`;
  return (
    <article
      className={`word-card ${stateClass} ${revealed ? 'is-revealed' : ''} ${played ? 'is-played' : ''} ${marked ? 'is-marked' : ''}`}
      data-cycle-phase={phase}
      onClick={() => void activate()}
      onKeyDown={onKeyDown}
      tabIndex={0}
      role="group"
      aria-label={`${word.headword}，${status}`}
    >
      <header className="word-card__meta">
        <span className="word-card__no">{typeof index === 'number' ? `No.${String(index + 1).padStart(3, '0')}` : 'WORD'}</span>
        <span className="word-card__flags">
          {tag && <span className="word-card__tag">{tag}</span>}
          {heard && <span className="word-card__heard"><Glyph name="check" size={12} /> 已听</span>}
        </span>
      </header>

      <div className="word-card__head">
        <button type="button" className={`word-card__word-btn ${loading ? 'is-loading' : ''}`} onClick={(e) => { e.stopPropagation(); void activate(); }} aria-label={actionLabel}>
          <span className={`word-card__word${wordClass}`}>{word.headword}</span>
          <span className="word-card__audio" aria-hidden="true"><Glyph name="volume" size={18} /></span>
        </button>
        <div className="word-card__tools">
          {showMark && (
            <button
              type="button"
              className={`icon-btn word-card__mark ${marked ? 'is-on' : ''}`}
              onClick={(e) => { e.stopPropagation(); onMark?.(); }}
              disabled={markBusy}
              aria-pressed={marked}
              aria-busy={markBusy}
              aria-label={markLabel}
              title={marked ? '取消重点标记' : '标记为重点'}
            >
              <Glyph name="star" size={18} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn word-card__dict"
            onClick={(e) => { e.stopPropagation(); onDictionary(); }}
            aria-label={`查看 ${word.headword} 的详细解释`}
            title="详细解释"
          >
            <Glyph name="book" size={19} />
          </button>
        </div>
      </div>

      {revealed && (
        <div className="word-card__body" aria-live="polite">
          <div className="word-card__meaning">
            {shownPhonetic && (
              <div className="word-card__phonetic">
                <span className="word-card__phonetic-accent">{phoneticAccent === 'us' ? 'US' : 'UK'}</span>
                <span className="word-card__ipa">/{shownPhonetic}/</span>
                <WordAudioButton
                  word={word.headword}
                  accent={phoneticAccent}
                  size={14}
                  className="word-card__ipa-audio"
                  ariaLabel={`播放 ${word.headword} 的${phoneticAccent === 'us' ? '美' : '英'}音`}
                />
              </div>
            )}
            <div className="word-card__zh">
              {word.pos && <span className="word-card__pos">{word.pos}</span>}
              <span>{word.meaningZh || '暂无中文释义'}</span>
            </div>
          </div>
        </div>
      )}

      <span className="sr-only" role="status" aria-live="polite">
        {loading ? '正在加载读音' : phase === 'hide' ? '已显示中文' : phase === 'show' ? '已播放读音，可点击显示中文' : played ? '中文已隐藏，可点击再次播放读音' : ''}
      </span>

      {showAnswers && (
        <div className="word-card__answers" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className={`answer-btn answer-btn--yes ${answer === 'known' ? 'is-on' : ''}`}
            aria-pressed={answer === 'known'}
            aria-label={`${knownLabel}：${word.headword}`}
            aria-busy={answerBusy}
            disabled={answersDisabled || answerBusy}
            onClick={() => onAnswer?.('known')}
          >
            <Glyph name="check" size={18} />
            <span>{knownLabel}</span>
          </button>
          <button
            type="button"
            className={`answer-btn answer-btn--no ${answer === negativeValue ? 'is-on' : ''}`}
            aria-pressed={answer === negativeValue}
            aria-label={`${negativeLabel}：${word.headword}`}
            aria-busy={answerBusy}
            disabled={answersDisabled || answerBusy}
            onClick={() => onAnswer?.(negativeValue)}
          >
            <Glyph name="x" size={18} />
            <span>{negativeLabel}</span>
          </button>
        </div>
      )}
    </article>
  );
}
