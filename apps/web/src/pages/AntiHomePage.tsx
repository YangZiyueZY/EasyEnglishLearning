import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { api, ApiError } from '../api/client';
import type { HomeData } from '../api/types';
import { useToast } from '../components/Toast';
import { Glyph } from '../components/Glyph';
import { ReportView } from '../components/ReportView';

const OFFSETS = [1, 2, 4, 7, 15, 21];
const STATUS_LABEL: Record<string, string> = { none: '今日无任务', available: '有待复习', in_progress: '进行中', done: '今日已完成' };

export function AntiHomePage() {
  const { settings, banks } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const bankId = settings?.currentBankId ?? banks[0]?.id ?? null;
  const [home, setHome] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [showReport, setShowReport] = useState(false);

  useEffect(() => {
    if (bankId === null) { setLoading(false); setHome(null); return; }
    let cancelled = false;
    setLoading(true); setError(null);
    api.getHome(bankId)
      .then((data) => { if (!cancelled) setHome(data); })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : '加载抗遗忘失败'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, tick]);

  async function startAnti() {
    if (!home || busy) return;
    if (home.anti.activeSessionId) { navigate('/anti/session/' + home.anti.activeSessionId); return; }
    if (bankId === null) return;
    setBusy(true);
    try {
      const res = await api.createSession('anti', bankId);
      navigate('/anti/session/' + res.sessionId);
    } catch (e) {
      toast(e instanceof ApiError ? e.message : '无法开始抗遗忘', 'warn');
      setTick((n) => n + 1);
    } finally { setBusy(false); }
  }

  if (bankId === null) {
    return <div className="page"><header className="page-heading"><div><div className="eyebrow">// ANTI-FORGETTING</div><h1 className="page-heading__title">抗遗忘</h1></div></header><div className="panel empty-panel"><h2>还没有可用词库</h2><p>请先运行 <code>pnpm db:seed</code> 导入词书。</p></div></div>;
  }
  if (loading && !home) return <div className="page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在计算今天的到期词…</p></div></div>;
  if (error && !home) return <div className="page"><div className="panel empty-panel" role="alert"><div className="eyebrow">// ERROR</div><h2>抗遗忘数据加载失败</h2><p>{error}</p><button className="btn btn--primary" onClick={() => setTick((n) => n + 1)}><Glyph name="refresh" size={16} /> 重试</button></div></div>;
  if (!home) return null;

  const { anti, bank } = home;
  if (showReport && anti.todayReport) {
    return (
      <div className="page page--anti">
        <ReportView
          report={anti.todayReport}
          eyebrow="// TODAY'S ANTI-FORGETTING REPORT"
          title="今日抗遗忘报告"
          description="按今天累计、按词去重计算。忘记的词只记录，不重置排期；后续第 1 / 2 / 4 / 7 / 15 / 21 天的安排照常继续。"
          onConfirm={() => setShowReport(false)}
          confirmLabel="返回抗遗忘首页"
        />
      </div>
    );
  }

  const canStart = anti.status === 'available' || (anti.status === 'in_progress' && !!anti.activeSessionId);
  const isDone = anti.status === 'done';
  const buttonLabel = anti.status === 'in_progress' ? '继续抗遗忘' : '开始抗遗忘';
  const heroNumber = isDone ? (anti.todayReport?.total ?? 0) : anti.dueCount;
  const heroTitle = isDone ? '今日已复习' : anti.status === 'in_progress' ? '剩余待复习' : '今日待复习';
  const heroEyebrow = isDone ? '// COMPLETED · 今日已完成' : '// DUE TODAY';

  return (
    <div className="page page--anti">
      <header className="page-heading">
        <div>
          <div className="eyebrow">// ANTI-FORGETTING</div>
          <h1 className="page-heading__title">抗遗忘</h1>
        </div>
        <div className="learn-bank">
          <span className="eyebrow">// 当前词库</span>
          <strong>{bank.title}</strong>
          <span>{anti.localDate}</span>
        </div>
      </header>

      <section className="anti-hero" aria-label="今日抗遗忘">
        <div className="anti-hero__main">
          <div className="eyebrow">{heroEyebrow}{!isDone ? ' · ' + heroTitle : ''}</div>
          <div className="anti-hero__number">{heroNumber}<small> 词</small></div>
          <p className="anti-hero__lead">
            {anti.status === 'none' && '今天没有到期的词。抗遗忘会按照每个词首次听音后的第 1、2、4、7、15、21 天自动出现。'}
            {anti.status === 'available' && '今天有需要复习的词。漏做的日期会自动累加到今天，同一个词只会出现一次。'}
            {anti.status === 'in_progress' && (anti.dueCount > 0 ? '今天的抗遗忘还在进行中，已答的部分已经保存，继续完成剩下的词即可。' : '这一场的词已经全部作答，继续完成并结束抗遗忘，查看今天的报告。')}
            {anti.status === 'done' && '今天到期的词已经全部复习完。忘记的词已记录，后续排期照常继续。'}
          </p>
        </div>
        <div className="anti-hero__side">
          <dl className="anti-facts">
            <div><dt>今日状态</dt><dd><span className={'badge ' + (isDone ? 'badge--ok' : canStart ? 'badge--signal' : 'badge--quiet')}>{STATUS_LABEL[anti.status]}</span></dd></div>
            <div><dt>其中逾期累加</dt><dd><strong>{anti.overdueCount}</strong> 词</dd></div>
            <div><dt>本轮目标</dt><dd>按当天到期去重</dd></div>
          </dl>
          <div className="anti-hero__actions">
            {canStart && (
              <button type="button" className="btn btn--primary btn--lg" disabled={busy} onClick={() => void startAnti()} aria-busy={busy}>
                {busy ? '准备中…' : buttonLabel} <Glyph name="arrow-right" size={18} />
              </button>
            )}
            {isDone && anti.todayReport && (
              <button type="button" className="btn btn--primary btn--lg" onClick={() => setShowReport(true)}>
                <Glyph name="book" size={18} /> 查看今日报告
              </button>
            )}
            {!canStart && !isDone && (
              <div className="anti-empty-note"><Glyph name="check" size={17} /> 今天没有到期词，下一次到期会按排期自动出现。</div>
            )}
            {anti.status === 'available' && anti.todayReport && (
              <button type="button" className="btn btn--secondary" onClick={() => setShowReport(true)}>
                <Glyph name="book" size={17} /> 查看今日报告
              </button>
            )}
          </div>
        </div>
      </section>

      <section className="anti-plan" aria-labelledby="anti-plan-title">
        <header className="anti-plan__head">
          <div>
            <div className="eyebrow">// THE 21-DAY RHYTHM</div>
            <h2 id="anti-plan-title">每个词的 6 次见面</h2>
          </div>
          <p>从第一次听音那天算起，按下面 6 个日子安排复习。错过不丢：没做的会一直累加到后面，重复的词会去重。</p>
        </header>
        <ol className="anti-rhythm">
          {OFFSETS.map((n, i) => (
            <li key={n}>
              <span className="anti-rhythm__index">0{i + 1}</span>
              <strong>第 {n} 天</strong>
              <span className="anti-rhythm__bar" aria-hidden="true" />
              {i < OFFSETS.length - 1 ? <span className="anti-rhythm__arrow" aria-hidden="true">→</span> : <span className="anti-rhythm__end">结束周期</span>}
            </li>
          ))}
        </ol>
        <div className="anti-notes">
          <div><span className="eyebrow">// 忘记</span><p>在抗遗忘里标「忘了」的词只进入报告和已忘记名单，21 天排期不重置、不追加。</p></div>
          <div><span className="eyebrow">// 漏做</span><p>某天没做，未完成的词会累加到之后；一次作答会结清该词截至当天的所有到期任务。</p></div>
          <div><span className="eyebrow">// 报告</span><p>当天到期词全部完成后查看报告：正确率 = 答对去重词数 ÷ 当天抗遗忘去重总词数。</p></div>
        </div>
      </section>
    </div>
  );
}
