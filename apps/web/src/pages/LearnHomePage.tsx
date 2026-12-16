import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { api, ApiError } from '../api/client';
import type { HomeData } from '../api/types';
import { useToast } from '../components/Toast';
import { Glyph } from '../components/Glyph';
import { ProgressDial } from '../components/ProgressDial';

export function LearnHomePage() {
  const { settings, banks } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const bankId = settings?.currentBankId ?? banks[0]?.id ?? null;
  const [home, setHome] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'learn' | 'review' | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (bankId === null) { setLoading(false); setHome(null); return; }
    let cancelled = false;
    setLoading(true); setError(null);
    api.getHome(bankId)
      .then((data) => { if (!cancelled) setHome(data); })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : '加载学习首页失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, tick]);

  const start = useCallback(async (kind: 'learn' | 'review', existingId?: number) => {
    if (existingId) { navigate(kind === 'learn' ? `/learn/session/${existingId}` : `/review/session/${existingId}`); return; }
    if (bankId === null) return;
    setBusy(kind);
    try {
      const res = await api.createSession(kind, bankId);
      navigate(kind === 'learn' ? `/learn/session/${res.sessionId}` : `/review/session/${res.sessionId}`);
    } catch (e) {
      const msg = e instanceof ApiError ? e.message : '无法开始，请稍后重试';
      toast(msg, 'warn');
      setTick((n) => n + 1);
    } finally { setBusy(null); }
  }, [bankId, navigate, toast]);

  if (bankId === null) {
    return (
      <div className="page">
        <header className="page-heading"><div><div className="eyebrow">// LEARNING DESK</div><h1 className="page-heading__title">学习</h1></div></header>
        <div className="panel empty-panel"><h2>还没有可用词库</h2><p>请先运行 <code>pnpm db:seed</code> 导入词书，然后刷新页面。</p></div>
      </div>
    );
  }

  if (loading && !home) {
    return <div className="page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在载入学习进度…</p></div></div>;
  }
  if (error && !home) {
    return (
      <div className="page">
        <div className="panel empty-panel" role="alert"><div className="eyebrow">// ERROR</div><h2>首页加载失败</h2><p>{error}</p><button className="btn btn--primary" onClick={() => setTick((n) => n + 1)}><Glyph name="refresh" size={16} /> 重试</button></div>
      </div>
    );
  }
  if (!home) return null;

  const { stats } = home;
  const learn = home.activeSessions.learn;
  const review = home.activeSessions.review;
  const learnBlocked = !learn && stats.unseen <= 0;
  const reviewBlockedByLearn = !!learn;
  const reviewEmpty = !learn && !review && home.reviewPool.total <= 0;

  let reviewLabel = '开始复习';
  let reviewHint = `今日新学 ${home.reviewPool.mCount} · 可补充旧词 ${home.reviewPool.pCount}`;
  let canReview = true;
  if (learn) { reviewLabel = '开始复习'; reviewHint = '先完成本轮学习，再开始复习'; canReview = false; }
  else if (review) { reviewLabel = '继续复习'; reviewHint = '继续上一次未完成的复习'; }
  else if (reviewEmpty) { reviewLabel = '开始复习'; reviewHint = '暂无可复习的单词'; canReview = false; }

  let learnLabel = '开始学习';
  if (learn) learnLabel = '继续学习';
  else if (stats.unseen <= 0) learnLabel = '开始学习';

  return (
    <div className="page page--learn">
      <header className="page-heading page-heading--learn">
        <div>
          <div className="eyebrow">// LEARNING DESK</div>
          <h1 className="page-heading__title">学习</h1>
        </div>
        <div className="learn-bank">
          <span className="eyebrow">// 当前词库</span>
          <strong>{home.bank.title}</strong>
          <span>{home.bank.wordCount} 词</span>
        </div>
      </header>

      <section className="learn-hero" aria-label="学习进度总览">
        <div className="learn-hero__side learn-hero__side--left">
          <div className="metric-block">
            <span className="eyebrow">// KNOWN</span>
            <strong className="metric-block__value">{stats.known}</strong>
            <span className="metric-block__label">已认识</span>
            <p>筛词时已经认识的词，不再进入学习。</p>
          </div>
          <div className="metric-block">
            <span className="eyebrow">// REMAINING</span>
            <strong className="metric-block__value">{stats.remaining}</strong>
            <span className="metric-block__label">剩余未学</span>
            <p>还没开始学习的词：未筛 {stats.unseen} · 待学 {stats.toLearn}。</p>
          </div>
        </div>

        <div className="learn-hero__center">
          <ProgressDial known={stats.known} inLearning={stats.inLearning} remaining={stats.remaining} total={stats.total} />
        </div>

        <div className="learn-hero__side learn-hero__side--right">
          <div className="metric-block">
            <span className="eyebrow">// IN LEARNING</span>
            <strong className="metric-block__value">{stats.inLearning}</strong>
            <span className="metric-block__label">正在学习</span>
            <p>已经听过读音的词，包含待首测 {Math.max(0, stats.learning)} 与已首测 {stats.learned}。</p>
          </div>
          <div className="metric-block metric-block--accent">
            <span className="eyebrow">// TODAY</span>
            <strong className="metric-block__value">{stats.todayLearned}</strong>
            <span className="metric-block__label">今日新学</span>
            <p>今天首次听音并加入正在学习的词。</p>
          </div>
        </div>
      </section>

      <section className="learn-extra" aria-label="学习节奏与复习池">
        <article className="learn-extra__panel">
          <header className="learn-extra__head">
            <div>
              <div className="eyebrow">// 抗遗忘 · ANTI-FORGETTING</div>
              <h2>今天的复习节奏</h2>
            </div>
            <Glyph name="clock" size={22} />
          </header>
          <div className="learn-extra__body">
            <div className="learn-extra__metric">
              <strong>{home.anti.status === 'done' ? (home.anti.todayReport?.total ?? 0) : (home.anti.status === 'none' ? 0 : home.anti.dueCount)}</strong>
              <span>词</span>
              <em>{home.anti.status === 'done' ? '今日已复习' : home.anti.status === 'in_progress' ? '剩余待复习' : '今日待复习'}</em>
            </div>
            <p>
              {home.anti.status === 'done'
                ? '今天到期的词已经全部复习完，忘记的词已记录，后续排期照常继续。'
                : home.anti.status === 'in_progress'
                  ? '抗遗忘正在进行中，已答的部分已经保存，继续把剩下的词完成。'
                  : home.anti.dueCount > 0
                    ? `按第 1 / 2 / 4 / 7 / 15 / 21 天到期。${home.anti.overdueCount > 0 ? ` 其中 ${home.anti.overdueCount} 词为逾期累加。` : ''}`
                    : '今天没有到期的词，下一次到期会按你的学习日排期自动出现。'}
            </p>
          </div>
          <ol className="learn-rhythm" aria-label="21 天抗遗忘节奏">
            {[1, 2, 4, 7, 15, 21].map((n) => <li key={n}><span>{n}</span><small>天</small></li>)}
          </ol>
          <button type="button" className="learn-extra__link" onClick={() => navigate('/anti')}>
            前往抗遗忘 <Glyph name="arrow-right" size={15} />
          </button>
        </article>

        <article className="learn-extra__panel">
          <header className="learn-extra__head">
            <div>
              <div className="eyebrow">// 复习池 · REVIEW POOL</div>
              <h2>开始复习会抽到什么</h2>
            </div>
            <Glyph name="shuffle" size={22} />
          </header>
          <div className="learn-extra__body">
            <div className="learn-extra__split">
              <div><strong>{home.reviewPool.mCount}</strong><span>今日已学 · 必含</span></div>
              <div><strong>{home.reviewPool.pCount}</strong><span>更早正在学习</span></div>
              <div><strong>{home.reviewPool.total}</strong><span>当前可复习</span></div>
            </div>
            <p>当天首次听音的全部词都会出现；如果不足 120 个，再从更早的词里按学习时间加权抽取。越早学到的词越容易被抽中。</p>
          </div>
          <div className="learn-extra__foot">
            <span className="eyebrow">// 已背合计</span>
            <strong>{stats.learnedTotal}<small> 词</small></strong>
          </div>
        </article>
      </section>

      <div className="home-actionbar">
        <div className="home-actionbar__summary">
          <div className="eyebrow">// NEXT ACTION</div>
          <p>{reviewHint}</p>
        </div>
        <div className="home-actionbar__actions">
          <button type="button" className="btn btn--secondary btn--lg" disabled={!canReview || busy !== null} title={canReview ? undefined : reviewHint} onClick={() => void start('review', review?.id)}>
            {busy === 'review' ? '准备中…' : reviewLabel} <Glyph name="clock" size={18} />
          </button>
          <button type="button" className="btn btn--primary btn--lg" disabled={learnBlocked || busy !== null} title={learnBlocked ? '词库中的单词都已筛过，没有新的未学单词' : undefined} onClick={() => void start('learn', learn?.id)}>
            {busy === 'learn' ? '准备中…' : learnBlocked ? '已无未学单词' : learnLabel} <Glyph name="arrow-right" size={18} />
          </button>
        </div>
      </div>
    </div>
  );
}
