import { useCallback, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import type { SessionSnapshot } from '../api/types';
import { useSession } from '../hooks/useSession';
import { useToast } from '../components/Toast';
import { SessionTop } from '../components/SessionTop';
import { QuizBoard } from '../components/QuizBoard';
import { ReportView } from '../components/ReportView';
import { ReportTop } from '../components/ReportTop';
import { Glyph } from '../components/Glyph';

export function AntiSessionPage() {
  const params = useParams();
  const id = Number(params.sessionId);
  const navigate = useNavigate();
  const toast = useToast();
  const { snapshot, setSnapshot, loading, error, reload, refresh } = useSession(id);
  const [continuing, setContinuing] = useState(false);

  const handleExpired = useCallback(() => {
    toast('抗遗忘按天计算，这一轮已过期，已为你刷新今天的任务', 'info');
    navigate('/anti', { replace: true });
  }, [navigate, toast]);

  const onAnswer = useCallback(async (wordId: number, result: 'known' | 'forgot') => {
    if (!snapshot) return;
    try {
      const res = await api.answer(snapshot.id, wordId, result);
      setSnapshot((prev) => prev ? {
        ...prev,
        words: prev.words.map((w) => w.id === res.item.wordId ? { ...w, answer: res.item.result, answeredAt: res.item.answeredAt } : w),
        stats: res.stats,
      } : prev);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'SESSION_EXPIRED') { handleExpired(); }
      throw e;
    }
  }, [snapshot, setSnapshot, handleExpired]);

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
      if (e instanceof ApiError && e.code === 'SESSION_EXPIRED') { handleExpired(); }
      throw e;
    }
  }, [snapshot, setSnapshot, handleExpired]);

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
      if (e instanceof ApiError && e.code === 'SESSION_EXPIRED') { handleExpired(); }
      if (e instanceof ApiError && e.code === 'NOT_ALL_ANSWERED') await refresh();
      throw e;
    }
  }, [snapshot, setSnapshot, refresh, handleExpired]);

  async function continueToday() {
    if (!snapshot || continuing) return;
    setContinuing(true);
    try {
      const res = await api.createSession('anti', snapshot.bankId);
      navigate('/anti/session/' + res.sessionId);
    } catch (e) {
      toast(e instanceof Error ? e.message : '无法继续抗遗忘', 'warn');
    } finally { setContinuing(false); }
  }

  if (loading && !snapshot) {
    return <div className="session-page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在准备今天的抗遗忘词单…</p></div></div>;
  }
  if (error && !snapshot) {
    if (error instanceof ApiError && error.code === 'SESSION_EXPIRED') {
      return (
        <div className="session-page">
          <div className="panel empty-panel" role="alert">
            <div className="eyebrow">// DAY ROLLOVER</div>
            <h1>今天的抗遗忘任务已经刷新</h1>
            <p>跨天后旧的抗遗忘会话会自动结束，已作答的部分保留，未答的词累加到今天的队列。</p>
            <button type="button" className="btn btn--primary" onClick={() => navigate('/anti', { replace: true })}>查看今天的抗遗忘</button>
          </div>
        </div>
      );
    }
    return (
      <div className="session-page">
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// SESSION ERROR</div>
          <h1>无法恢复抗遗忘进度</h1>
          <p>{error instanceof Error ? error.message : '请返回抗遗忘首页重试'}</p>
          <div className="empty-panel__actions">
            <button type="button" className="btn btn--secondary" onClick={() => void reload()}><Glyph name="refresh" size={16} /> 重试</button>
            <button type="button" className="btn btn--primary" onClick={() => navigate('/anti')}>返回抗遗忘</button>
          </div>
        </div>
      </div>
    );
  }
  if (!snapshot) return null;
  if (snapshot.phase === 'completed' && snapshot.report) {
    const report = snapshot.report;
    const remaining = report.remainingDue ?? 0;
    return (
      <div className="session-page session-page--report">
        <ReportTop label="// REPORT · 抗遗忘" bankTitle={snapshot.bankTitle} onExit={() => navigate('/anti')} exitLabel="返回抗遗忘" />
        {remaining > 0 && (
          <div className="callout callout--warn report__extra-note" role="status">
            <strong>今天还有 {remaining} 个到期词。</strong> 可以继续完成，再查看今天累计的正确率；已完成的这一场已计入当天报告。
          </div>
        )}
        <ReportView
          report={report}
          eyebrow="// ANTI-FORGETTING REPORT"
          title="抗遗忘报告"
          description="正确率 = 今天答对的去重词数 ÷ 今天抗遗忘的去重总词数（包含之前漏做累加的词）。忘记的词只记录，不重置、不追加，后续 21 天排期照常继续。"
          onConfirm={() => navigate('/anti')}
          confirmLabel={remaining > 0 ? '先返回抗遗忘首页' : '确定，返回抗遗忘首页'}
          extraActions={remaining > 0 ? (
            <button type="button" className="btn btn--primary btn--lg" onClick={() => void continueToday()} disabled={continuing}>
              {continuing ? '准备中…' : '继续今日抗遗忘'} <Glyph name="arrow-right" size={18} />
            </button>
          ) : undefined}
        />
      </div>
    );
  }
  if (snapshot.kind !== 'anti') {
    return <div className="session-page"><div className="panel empty-panel"><h1>这不是抗遗忘会话</h1><button className="btn btn--primary" onClick={() => navigate('/anti')}>返回抗遗忘</button></div></div>;
  }

  const stats = snapshot.stats ?? { total: snapshot.words.length, answered: 0, known: 0, forgotten: 0 };
  return (
    <div className="session-page">
      <SessionTop
        eyebrow="// ANTI-FORGETTING · 抗遗忘"
        title="今天的抗遗忘"
        meta={<span>{snapshot.localDate} · 按天去重</span>}
        bankTitle={snapshot.bankTitle}
        onExit={() => navigate('/anti')}
      />
      <div className="quiz-intro">
        <div>
          <div className="eyebrow">// DUE TODAY</div>
          <h2>今天到期的词，全部过一遍</h2>
        </div>
        <p>这些是今天到期的词，包含之前漏做累加进来的部分，同一个词只出现一次。点击卡片循环：播放读音 → 显示中文 → 隐藏中文，同一时间只展开一张卡片；右侧勾「会」或「忘了」，在结束前可以随时改选。全部答完后点「结束抗遗忘」，查看今天的报告。</p>
      </div>
      <QuizBoard
        words={snapshot.words}
        stats={stats}
        onAnswer={onAnswer}
        onComplete={onComplete}
        onMark={onMark}
        onMarkChange={onMarkChange}
        completeLabel="结束抗遗忘"
        hints="点击卡片循环：播放读音 / 显示中文 / 隐藏中文；勾「会」或「忘了」，结束抗遗忘前可以随时改选。忘记的词会进入报告与已忘记名单，排期继续。"
      />
    </div>
  );
}
