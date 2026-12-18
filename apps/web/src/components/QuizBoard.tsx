import { useState } from 'react';
import type { SessionWord } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { playWordAudio, PlaybackCancelledError } from '../lib/audio';
import { WordCard } from './WordCard';
import { WordDetailDialog } from './WordDetailDialog';
import { useToast } from './Toast';
import { Glyph } from './Glyph';
import { ProgressBar } from './ProgressBar';

export function QuizBoard({ words, stats, onAnswer, onComplete, completeLabel, hints, sourceTags = true }: {
  words: SessionWord[];
  stats: { total: number; answered: number; known: number; forgotten: number };
  onAnswer: (wordId: number, result: 'known' | 'forgot') => Promise<void>;
  onComplete: () => Promise<void>;
  completeLabel: string;
  hints?: string;
  sourceTags?: boolean;
}) {
  const { settings } = useAuth();
  const toast = useToast();
  const [played, setPlayed] = useState<Set<number>>(new Set());
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [busyWord, setBusyWord] = useState<number | null>(null);
  const [dictWord, setDictWord] = useState<SessionWord | null>(null);
  const [completing, setCompleting] = useState(false);

  const remaining = stats.total - stats.answered;
  const allAnswered = remaining <= 0 && stats.total > 0;
  const audioSettings = { audioSource: settings?.audioSource ?? 'auto', accent: settings?.accent ?? 'us' } as const;

  async function handlePlay(word: SessionWord): Promise<boolean> {
    try {
      await playWordAudio(word.headword, audioSettings);
      setPlayed((prev) => new Set(prev).add(word.id));
      return true;
    } catch (e) {
      if (e instanceof PlaybackCancelledError) return false;
      toast(e instanceof Error ? e.message : '发音播放失败', 'warn');
      return false;
    }
  }

  async function handleAnswer(wordId: number, result: 'known' | 'forgot') {
    if (busyWord !== null) return;
    setBusyWord(wordId);
    try {
      await onAnswer(wordId, result);
    } catch (e) {
      toast(e instanceof Error ? e.message : '保存作答失败，请重试', 'warn');
    } finally { setBusyWord(null); }
  }

  async function handleComplete() {
    if (!allAnswered || completing) return;
    setCompleting(true);
    try { await onComplete(); }
    catch (e) { toast(e instanceof Error ? e.message : '完成失败，请稍后重试', 'warn'); }
    finally { setCompleting(false); }
  }

  return (
    <>
      {hints && <p className="quiz-hint">{hints}</p>}
      <div className="progress-row">
        <span className="eyebrow">// PROGRESS</span>
        <ProgressBar value={stats.total > 0 ? stats.answered / stats.total : 0} label="作答进度" />
        <strong className="progress-row__value">{stats.answered}<small> / {stats.total}</small></strong>
      </div>
      <div className="answer-grid">
        {words.map((word, i) => (
          <WordCard
            key={word.id}
            word={word}
            index={i}
            played={played.has(word.id)}
            revealed={revealed.has(word.id)}
            answer={word.answer}
            onPlay={() => handlePlay(word)}
            onReveal={() => setRevealed((prev) => new Set(prev).add(word.id))}
            onHide={() => setRevealed((prev) => { const next = new Set(prev); next.delete(word.id); return next; })}
            onDictionary={() => setDictWord(word)}
            onAnswer={(v) => { if (v === 'known' || v === 'forgot') void handleAnswer(word.id, v); }}
            showAnswers
            answersDisabled={busyWord !== null}
            answerBusy={busyWord === word.id}
            knownLabel="会"
            negativeLabel="忘了"
            negativeValue="forgot"
            tag={sourceTags ? (word.source === 'today' ? '今日必学' : word.source === 'weighted' ? '旧词复习' : word.source === 'due' ? '到期词' : undefined) : undefined}
          />
        ))}
      </div>

      <div className="action-bar">
        <div className="stats-inline" aria-label="作答统计">
          <div className="stats-inline__item"><span className="eyebrow">TOTAL</span><strong>{stats.total}</strong><span>总词数</span></div>
          <div className="stats-inline__item"><span className="eyebrow">DONE</span><strong>{stats.answered}</strong><span>已作答</span></div>
          <div className="stats-inline__item"><span className="eyebrow">KNOWN</span><strong>{stats.known}</strong><span>会</span></div>
          <div className="stats-inline__item"><span className="eyebrow">FORGOT</span><strong>{stats.forgotten}</strong><span>忘记</span></div>
        </div>
        <div className="action-bar__actions">
          {!allAnswered && <span className="action-bar__hint">还有 {Math.max(0, remaining)} 个词未作答</span>}
          <button type="button" className="btn btn--primary btn--lg" onClick={() => void handleComplete()} disabled={!allAnswered || completing} aria-busy={completing}>
            {completing ? '正在生成报告…' : completeLabel} <Glyph name="arrow-right" size={18} />
          </button>
        </div>
      </div>

      <WordDetailDialog word={dictWord} open={!!dictWord} onClose={() => setDictWord(null)} />
    </>
  );
}
