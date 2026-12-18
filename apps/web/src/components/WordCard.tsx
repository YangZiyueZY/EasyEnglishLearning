import { useEffect, useState, type KeyboardEvent } from 'react';
import type { Word } from '../api/types';
import { Glyph } from './Glyph';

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
}

export function WordCard({
  word, index, played, revealed, heard, answer,
  onPlay, onReveal, onHide, onDictionary, onAnswer,
  showAnswers = false, answersDisabled = false, answerBusy = false,
  knownLabel = '认识', negativeLabel = '不认识', negativeValue = 'unknown', tag,
}: WordCardProps) {
  const [loading, setLoading] = useState(false);
  type CyclePhase = 'audio' | 'show' | 'hide';
  const [phase, setPhase] = useState<CyclePhase>(() => revealed ? 'hide' : played ? 'show' : 'audio');

  // Parent-driven resets (undo, group switch, answer reset) restart the cycle.
  // After our hide step the parent keeps played=true and revealed=false; keep
  // the local "audio" phase so the next click plays instead of revealing again.
  useEffect(() => {
    if (revealed) setPhase('hide');
    else if (!played) setPhase('audio');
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
  return (
    <article
      className={`word-card ${stateClass} ${revealed ? 'is-revealed' : ''} ${played ? 'is-played' : ''}`}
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
          <span className="word-card__word">{word.headword}</span>
          <span className="word-card__audio" aria-hidden="true"><Glyph name="volume" size={18} /></span>
        </button>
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

      {revealed && (
        <div className="word-card__body" aria-live="polite">
          <div className="word-card__meaning">
            {(word.phoneticUs || word.phoneticUk) && (
              <div className="word-card__phonetic">/{word.phoneticUs || word.phoneticUk}/</div>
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
            disabled={answersDisabled || answerBusy || (answer !== null && answer !== undefined)}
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
            disabled={answersDisabled || answerBusy || (answer !== null && answer !== undefined)}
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
