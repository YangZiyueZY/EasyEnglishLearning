import { useCallback } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import type { SessionSnapshot } from '../api/types';
import { useSession } from '../hooks/useSession';
import { SessionTop } from '../components/SessionTop';
import { QuizBoard } from '../components/QuizBoard';
import { ReportView } from '../components/ReportView';
import { ReportTop } from '../components/ReportTop';
import { Glyph } from '../components/Glyph';

export function ReviewSessionPage() {
  const params = useParams();
  const id = Number(params.sessionId);
  const navigate = useNavigate();
  const { snapshot, setSnapshot, loading, error, reload, refresh } = useSession(id);

  const onAnswer = useCallback(async (wordId: number, result: 'known' | 'forgot') => {
    if (!snapshot) return;
    const res = await api.answer(snapshot.id, wordId, result);
    setSnapshot((prev) => prev ? {
      ...prev,
      words: prev.words.map((w) => w.id === res.item.wordId ? { ...w, answer: res.item.result, answeredAt: res.item.answeredAt } : w),
      stats: res.stats,
    } : prev);
  }, [snapshot, setSnapshot]);

  const onMark = useCallback(async (wordId: number, marked: boolean) => {
    if (!snapshot) return;
    // 乐观更新：先改本地 marked，再请求服务端；失败时回滚到原状态。
    setSnapshot((prev) => prev ? {
      ...prev,
      words: prev.words.map((w) => w.id === wordId ? { ...w, marked } : w),
    } : prev);
    try {
      const res = await api.markWord(wordId, marked);
      setSnapshot((prev) => prev ? {
        ...prev,
        words: prev.words.map((w) => w.id === res.wordId ? { ...w, marked: res.marked } : w),
      } : prev);
    } catch (e) {
      setSnapshot((prev) => prev ? {
        ...prev,
        words: prev.words.map((w) => w.id === wordId && w.marked === marked ? { ...w, marked: !marked } : w),
      } : prev);
      throw e;
    }
  }, [snapshot, setSnapshot]);

  const onMarkChange = useCallback((wordId: number, marked: boolean) => {
    setSnapshot((prev) => prev ? {
      ...prev,
      words: prev.words.map((w) => w.id === wordId ? { ...w, marked } : w),
    } : prev);
  }, [setSnapshot]);

  const onComplete = useCallback(async () => {
    if (!snapshot) return;
    try {
      const res = await api.complete(snapshot.id);
      setSnapshot({ ...res.snapshot, report: res.report ?? res.snapshot.report });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NOT_ALL_ANSWERED') await refresh();
      throw e;
    }
  }, [snapshot, setSnapshot, refresh]);

  if (loading && !snapshot) {
    return <div className="session-page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在准备复习词单…</p></div></div>;
  }
  if (error && !snapshot) {
    return (
      <div className="session-page">
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// SESSION ERROR</div>
          <h1>无法恢复复习进度</h1>
          <p>{error instanceof Error ? error.message : '请返回学习首页重试'}</p>
          <div className="empty-panel__actions">
            <button type="button" className="btn btn--secondary" onClick={() => void reload()}><Glyph name="refresh" size={16} /> 重试</button>
            <button type="button" className="btn btn--primary" onClick={() => navigate('/learn')}>返回学习首页</button>
          </div>
        </div>
      </div>
    );
  }
  if (!snapshot) return null;
  if (snapshot.phase === 'completed' && snapshot.report) {
    return (
      <div className="session-page session-page--report">
        <ReportTop label="// REPORT · 开始复习" bankTitle={snapshot.bankTitle} onExit={() => navigate('/learn')} exitLabel="返回学习首页" />
        <ReportView
          report={snapshot.report}
          eyebrow="// REVIEW REPORT"
          title="复习报告"
          description="本轮复习已经完成。忘记的词只在这里记录，不安排重学或重测；它们仍留在正在学习列表，按自己的 21 天排期继续。"
          onConfirm={() => navigate('/learn')}
          confirmLabel="确定，返回学习首页"
        />
      </div>
    );
  }
  if (snapshot.kind !== 'review') {
    return <div className="session-page"><div className="panel empty-panel"><h1>这不是复习会话</h1><button className="btn btn--primary" onClick={() => navigate('/learn')}>返回学习首页</button></div></div>;
  }

  const stats = snapshot.stats ?? { total: snapshot.words.length, answered: 0, known: 0, forgotten: 0 };
  return (
    <div className="session-page">
      <SessionTop
        eyebrow="// REVIEW · 开始复习"
        title="开始复习"
        meta={<span>今天已学全部必含 · 目标 120 词</span>}
        bankTitle={snapshot.bankTitle}
        onExit={() => navigate('/learn')}
      />
      <div className="quiz-intro">
        <div>
          <div className="eyebrow">// TODAY + EARLIER WORDS</div>
          <h2>先过今天学过的，再抽一些更早的词</h2>
        </div>
        <p>本轮包含今天首次听音的全部词，并从更早的正在学习词里按学习时间加权抽取。全部答完后点击「完成复习」；勾「会」或「忘了」在完成前可以随时改选。忘记的词进入复习报告，不重学、不重测。</p>
      </div>
      <QuizBoard
        words={snapshot.words}
        stats={stats}
        onAnswer={onAnswer}
        onComplete={onComplete}
        onMark={onMark}
        onMarkChange={onMarkChange}
        completeLabel="完成复习"
        hints="点击卡片循环：播放读音 / 显示中文 / 隐藏中文；勾「会」或「忘了」，完成复习前可以随时改选。"
      />
    </div>
  );
}
