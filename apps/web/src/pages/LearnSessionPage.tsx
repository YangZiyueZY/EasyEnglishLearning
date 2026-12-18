import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import type { ScreeningItem, ScreeningStats, SessionSnapshot, SessionWord, Word } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { useSession } from '../hooks/useSession';
import { useToast } from '../components/Toast';
import { SessionTop } from '../components/SessionTop';
import { WordCard } from '../components/WordCard';
import { WordDetailDialog } from '../components/WordDetailDialog';
import { QuizBoard } from '../components/QuizBoard';
import { ReportView } from '../components/ReportView';
import { ReportTop } from '../components/ReportTop';
import { ProgressBar } from '../components/ProgressBar';
import { Glyph } from '../components/Glyph';
import { playWordAudio, PlaybackCancelledError, stopWordAudio } from '../lib/audio';

function messageOf(e: unknown, fallback: string): string {
  return e instanceof Error ? e.message : fallback;
}

function shuffleIds(ids: number[]): number[] {
  const a = [...ids];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function sameOrder(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function LearnSessionPage() {
  const params = useParams();
  const id = Number(params.sessionId);
  const navigate = useNavigate();
  const { snapshot, setSnapshot, loading, error, reload, refresh } = useSession(id);
  const [dictWord, setDictWord] = useState<Word | null>(null);

  if (loading && !snapshot) {
    return <div className="session-page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在恢复学习进度…</p></div></div>;
  }
  if (error && !snapshot) {
    const expired = error instanceof ApiError && error.code === 'SESSION_EXPIRED';
    return (
      <div className="session-page">
        <div className="panel empty-panel" role="alert">
          <div className="eyebrow">// SESSION ERROR</div>
          <h1>{expired ? '这轮会话已过期' : '无法恢复学习进度'}</h1>
          <p>{messageOf(error, '请返回学习首页重试')}</p>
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
        <ReportTop label="// REPORT · 学习测试" bankTitle={snapshot.bankTitle} onExit={() => navigate('/learn')} exitLabel="返回学习首页" />
        <ReportView
          report={snapshot.report}
          eyebrow="// LEARN TEST REPORT"
          title="学习测试报告"
          description="这一轮学习的词已经全部进入抗遗忘排期。忘记的词只做记录，不会在这里重学。"
          onConfirm={() => navigate('/learn')}
          confirmLabel="确定，返回学习首页"
        />
      </div>
    );
  }

  const phase = snapshot.phase;
  const meta = phase === 'screening' ? '筛词' : phase === 'recognizing' ? '识词' : '学习测试';
  return (
    <div className="session-page">
      <SessionTop
        eyebrow={phase === 'screening' ? '// STEP 01 · SCREEN' : phase === 'recognizing' ? '// STEP 02 · RECOGNIZE' : '// STEP 03 · TEST'}
        title={phase === 'screening' ? '筛词' : phase === 'recognizing' ? '识词' : '学习测试'}
        meta={<span>{meta} · 进度自动保存</span>}
        bankTitle={snapshot.bankTitle}
        onExit={() => navigate('/learn')}
      />
      {phase === 'screening' && <ScreeningView snapshot={snapshot} setSnapshot={setSnapshot} refresh={refresh} onDictionary={setDictWord} />}
      {phase === 'recognizing' && <RecognizeView snapshot={snapshot} setSnapshot={setSnapshot} onDictionary={setDictWord} />}
      {phase === 'testing' && <TestingView snapshot={snapshot} setSnapshot={setSnapshot} refresh={refresh} />}
      <WordDetailDialog word={dictWord} open={!!dictWord} onClose={() => setDictWord(null)} />
    </div>
  );
}

function ScreeningView({ snapshot, setSnapshot, refresh, onDictionary }: {
  snapshot: SessionSnapshot; setSnapshot: (s: SessionSnapshot) => void; refresh: () => Promise<void>; onDictionary: (w: Word) => void;
}) {
  const { settings } = useAuth();
  const toast = useToast();
  const initial = snapshot.screening;
  const [items, setItems] = useState<ScreeningItem[]>(initial?.items ?? []);
  const [stats, setStats] = useState<ScreeningStats>(initial?.stats ?? { known: 0, unknown: 0, limit: 45, remainingUnseen: 0, canUndo: false, lastStepNo: null });
  const [played, setPlayed] = useState<Set<number>>(new Set());
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [busyWord, setBusyWord] = useState<number | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(80);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    if (snapshot.screening) {
      setItems(snapshot.screening.items);
      setStats(snapshot.screening.stats);
    }
  }, [snapshot]);

  useEffect(() => () => stopWordAudio(), []);

  const displayed = useMemo(() => items.filter((it) => it.decision !== 'known'), [items]);
  const visible = displayed.slice(0, visibleLimit);
  const locked = stats.unknown >= stats.limit;
  const audioSettings = { audioSource: settings?.audioSource ?? 'auto', accent: settings?.accent ?? 'us' } as const;

  async function handlePlay(word: Word): Promise<boolean> {
    try {
      await playWordAudio(word.headword, audioSettings);
      setPlayed((prev) => new Set(prev).add(word.id));
      return true;
    } catch (e) {
      if (e instanceof PlaybackCancelledError) return false;
      toast(messageOf(e, '发音播放失败'), 'warn');
      return false;
    }
  }

  async function decide(wordId: number, decision: 'known' | 'unknown') {
    if (busyWord !== null || undoing || starting) return;
    if (locked) { toast('已筛满 45 个，先撤销或开始识词', 'info'); return; }
    setBusyWord(wordId);
    try {
      const res = await api.screen(snapshotRef.current.id, wordId, decision);
      setStats(res.stats);
      setItems((prev) => prev.map((it) => it.id === wordId ? { ...it, decision: res.step.decision } : it));
    } catch (e) {
      toast(messageOf(e, '保存筛词结果失败'), 'warn');
      await refresh();
    } finally { setBusyWord(null); }
  }

  async function undo() {
    if (!stats.canUndo || undoing || starting) return;
    setUndoing(true);
    try {
      const res = await api.undo(snapshotRef.current.id);
      setStats(res.stats);
      setItems((prev) => prev.map((it) => it.id === res.undoneStep.wordId ? { ...it, decision: null } : it));
      setPlayed((prev) => { const n = new Set(prev); n.delete(res.undoneStep.wordId); return n; });
      setRevealed((prev) => { const n = new Set(prev); n.delete(res.undoneStep.wordId); return n; });
    } catch (e) {
      toast(messageOf(e, '撤销失败'), 'warn');
      await refresh();
    } finally { setUndoing(false); }
  }

  async function startRecognize() {
    if (stats.unknown <= 0 || starting) return;
    setStarting(true);
    stopWordAudio();
    try {
      const next = await api.startRecognize(snapshotRef.current.id);
      setSnapshot(next);
    } catch (e) {
      toast(messageOf(e, '无法开始识词'), 'warn');
      await refresh();
    } finally { setStarting(false); }
  }

  return (
    <>
      <div className="screen-intro">
        <div>
          <div className="eyebrow">// 当前词库 · {snapshot.bankTitle}</div>
          <p>点卡片循环：第 1 次播放读音，第 2 次显示中文，第 3 次隐藏中文，第 4 次再次播放读音，之后重复。认识的词标「认识」，之后不再出现；不认识的词标「不认识」，进入本轮待学，最多 45 个。</p>
        </div>
      </div>

      <div className="progress-row progress-row--screen">
        <span className="eyebrow">// 本轮待学</span>
        <ProgressBar value={stats.unknown / stats.limit} label="本轮待学名额" />
        <strong className="progress-row__value">{stats.unknown}<small> / {stats.limit}</small></strong>
      </div>

      {locked && (
        <div className="callout callout--warn screen-locked" role="status">
          <strong>已筛满 45 个。</strong> 本轮勾叉已锁定，只能撤销上一步或点击「开始识词」。
        </div>
      )}

      {displayed.length === 0 ? (
        <div className="panel empty-panel screen-empty">
          <div className="eyebrow">// ALL CLEAR</div>
          <h2>当前没有还需要筛的词了</h2>
          <p>{stats.unknown > 0 ? '所有还没筛的词都已标为认识。可以撤销上一误标，或回到首页结束。' : '没有标出不认识的词。撤销上一步误标，或返回首页。'}</p>
          <div className="empty-panel__actions">
            {stats.canUndo && <button type="button" className="btn btn--secondary" onClick={() => void undo()} disabled={undoing}><Glyph name="refresh" size={16} /> 撤销上一步</button>}
            <button type="button" className="btn btn--ghost" onClick={() => window.history.length > 1 ? history.back() : undefined}>返回</button>
          </div>
        </div>
      ) : (
        <div className="screen-list" aria-label="待筛单词列表">
          {visible.map((item) => (
            <WordCard
              key={item.id}
              word={item}
              index={displayed.indexOf(item)}
              played={played.has(item.id)}
              revealed={revealed.has(item.id)}
              answer={item.decision}
              onPlay={() => handlePlay(item)}
              onReveal={() => setRevealed((prev) => new Set(prev).add(item.id))}
              onHide={() => setRevealed((prev) => { const next = new Set(prev); next.delete(item.id); return next; })}
              onDictionary={() => onDictionary(item)}
              onAnswer={(v) => { if (v === 'known' || v === 'unknown') void decide(item.id, v); }}
              showAnswers
              answersDisabled={locked || undoing || starting}
              answerBusy={busyWord === item.id}
              knownLabel="认识"
              negativeLabel="不认识"
              negativeValue="unknown"
            />
          ))}
          {displayed.length > visibleLimit && (
            <button type="button" className="btn btn--ghost screen-list__more" onClick={() => setVisibleLimit((n) => n + 80)}>
              <Glyph name="arrow-right" size={16} /> 显示更多待筛单词（还有 {displayed.length - visibleLimit} 个）
            </button>
          )}
        </div>
      )}

      <div className="action-bar">
        <div className="stats-inline" aria-label="筛词统计">
          <div className="stats-inline__item"><span className="eyebrow">待识记</span><strong>{stats.remainingUnseen}</strong><span>未筛</span></div>
          <div className="stats-inline__item"><span className="eyebrow">已认识</span><strong>{stats.known}</strong><span>本轮</span></div>
          <div className="stats-inline__item"><span className="eyebrow">待学</span><strong>{stats.unknown}<small>/{stats.limit}</small></strong><span>本轮不认识的词</span></div>
        </div>
        <div className="action-bar__actions">
          <button type="button" className="btn btn--secondary" onClick={() => void undo()} disabled={!stats.canUndo || undoing || starting}>
            <Glyph name="refresh" size={16} /> {undoing ? '撤销中…' : '撤销上一步'}
          </button>
          <button type="button" className="btn btn--primary btn--lg" onClick={() => void startRecognize()} disabled={stats.unknown <= 0 || starting}>
            {starting ? '准备中…' : '开始识词'} <Glyph name="arrow-right" size={18} />
          </button>
        </div>
      </div>
    </>
  );
}

function RecognizeView({ snapshot, setSnapshot, onDictionary }: {
  snapshot: SessionSnapshot; setSnapshot: (s: SessionSnapshot) => void; onDictionary: (w: Word) => void;
}) {
  const { settings } = useAuth();
  const toast = useToast();
  const groups = snapshot.groups;
  const storageKey = 'ee:learn:group:' + snapshot.id;
  const lastOrders = useRef<Map<number, number[]>>(new Map());
  const [dictError, setDictError] = useState<string | null>(null);

  function buildOrder(groupIndex: number): number[] {
    const ids = groups[groupIndex]?.wordIds ?? [];
    const prev = lastOrders.current.get(groupIndex);
    let next = shuffleIds(ids);
    if (prev && ids.length > 1 && sameOrder(next, prev)) next = [...next.slice(1), ...next.slice(0, 1)];
    lastOrders.current.set(groupIndex, next);
    return next;
  }

  const [currentGroup, setCurrentGroup] = useState<number>(() => {
    let initial = 0;
    try { initial = Number(sessionStorage.getItem(storageKey) || '0'); } catch { /* ignore */ }
    if (!Number.isFinite(initial) || initial < 0) initial = 0;
    return Math.min(initial, Math.max(0, groups.length - 1));
  });
  const [order, setOrder] = useState<number[]>(() => buildOrder(currentGroup));
  const [played, setPlayed] = useState<Set<number>>(new Set());
  const [revealed, setRevealed] = useState<Set<number>>(new Set());
  const [startingTest, setStartingTest] = useState(false);
  const [audioBusy, setAudioBusy] = useState<number | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  useEffect(() => {
    try { sessionStorage.setItem(storageKey, String(currentGroup)); } catch { /* ignore */ }
  }, [currentGroup, storageKey]);
  useEffect(() => () => stopWordAudio(), []);

  const wordById = useMemo(() => new Map(snapshot.words.map((w) => [w.id, w])), [snapshot.words]);
  const groupWords = order.map((wid) => wordById.get(wid)).filter(Boolean) as SessionWord[];
  const heardTotal = snapshot.words.filter((w) => w.heard).length;
  const groupHeard = groupWords.length > 0 && groupWords.every((w) => w.heard);
  const missing = groupWords.filter((w) => !w.heard).length;
  const isFirst = currentGroup <= 0;
  const isLast = currentGroup >= groups.length - 1;
  const audioSettings = { audioSource: settings?.audioSource ?? 'auto', accent: settings?.accent ?? 'us' } as const;

  function goToGroup(index: number) {
    if (index < 0 || index >= groups.length) return;
    stopWordAudio();
    setCurrentGroup(index);
    setOrder(buildOrder(index));
    setPlayed(new Set());
    setRevealed(new Set());
    setDictError(null);
  }

  async function handlePlay(word: SessionWord): Promise<boolean> {
    if (audioBusy !== null) return false;
    setAudioBusy(word.id);
    try {
      await playWordAudio(word.headword, audioSettings);
      setPlayed((prev) => new Set(prev).add(word.id));
      if (!snapshotRef.current.words.find((w) => w.id === word.id)?.heard) {
        const res = await api.heard(snapshotRef.current.id, word.id);
        setSnapshot({
          ...snapshotRef.current,
          words: snapshotRef.current.words.map((w) => w.id === word.id ? { ...w, heard: true } : w),
        });
        if (res.learnedOn) setDictError(null);
      }
      return true;
    } catch (e) {
      if (e instanceof PlaybackCancelledError) return false;
      toast(messageOf(e, '发音或进度保存失败，请重试'), 'warn');
      return false;
    } finally { setAudioBusy(null); }
  }

  async function startTest() {
    if (!groupHeard || startingTest) return;
    setStartingTest(true);
    stopWordAudio();
    try {
      const next = await api.startTest(snapshotRef.current.id);
      setSnapshot(next);
    } catch (e) {
      toast(messageOf(e, '无法进入学习测试'), 'warn');
    } finally { setStartingTest(false); }
  }

  function next() {
    if (!groupHeard) {
      toast('本组还有 ' + missing + ' 个词没听过读音', 'info');
      return;
    }
    if (isLast) void startTest();
    else goToGroup(currentGroup + 1);
  }

  if (groups.length === 0) {
    return <div className="panel empty-panel"><h2>没有可学习的单词</h2><p>请返回首页重新开始。</p></div>;
  }

  return (
    <>
      <div className="recognize-head">
        <div>
          <div className="eyebrow">// GROUP {String(currentGroup + 1).padStart(2, '0')} / {String(groups.length).padStart(2, '0')}</div>
          <h2>第 {currentGroup + 1} 组，共 {groups.length} 组</h2>
        </div>
        <p>点卡片循环：播放读音 → 显示中文 → 隐藏中文 → 再次播放读音…；右侧「词典」看详细解释。本组 5 个词都听过才能进入下一组，每次进入一组都会重新随机顺序。</p>
      </div>

      <div className="progress-row">
        <span className="eyebrow">// LISTENING</span>
        <ProgressBar value={snapshot.words.length > 0 ? heardTotal / snapshot.words.length : 0} label="本轮听音进度" />
        <strong className="progress-row__value">{heardTotal}<small> / {snapshot.words.length}</small></strong>
      </div>

      {groupWords.length > 0 && (
        <div className="recognize-grid" aria-label="本组单词">
          {groupWords.map((word, i) => (
            <WordCard
              key={word.id}
              word={word}
              index={currentGroup * 5 + i}
              played={played.has(word.id)}
              revealed={revealed.has(word.id)}
              heard={word.heard}
              onPlay={() => handlePlay(word)}
              onReveal={() => setRevealed((prev) => new Set(prev).add(word.id))}
              onHide={() => setRevealed((prev) => { const next = new Set(prev); next.delete(word.id); return next; })}
              onDictionary={() => onDictionary(word)}
            />
          ))}
        </div>
      )}

      <div className="action-bar">
        <div className="stats-inline" aria-label="识词统计">
          <div className="stats-inline__item"><span className="eyebrow">待学</span><strong>{snapshot.words.length}</strong><span>本轮总词数</span></div>
          <div className="stats-inline__item"><span className="eyebrow">已听音</span><strong>{heardTotal}</strong><span>个词</span></div>
          <div className="stats-inline__item"><span className="eyebrow">组号</span><strong>{currentGroup + 1}<small> / {groups.length}</small></strong><span>当前组</span></div>
          <div className="stats-inline__item stats-inline__item--hint"><span className="eyebrow">本组</span><strong>{groupWords.length - missing}<small> / {groupWords.length}</small></strong><span>已听</span></div>
        </div>
        <div className="action-bar__actions">
          <button type="button" className="btn btn--secondary" onClick={() => goToGroup(currentGroup - 1)} disabled={isFirst}>
            <Glyph name="chevron-left" size={17} /> 上一组
          </button>
          <button type="button" className="btn btn--ghost" onClick={() => { setOrder(buildOrder(currentGroup)); }}>
            <Glyph name="shuffle" size={17} /> 随机顺序
          </button>
          <button type="button" className="btn btn--primary btn--lg" onClick={next} disabled={!groupHeard || startingTest} title={!groupHeard ? '本组还有 ' + missing + ' 个词没听读音' : undefined}>
            {startingTest ? '准备中…' : isLast ? '开始测试' : '下一组'} <Glyph name="arrow-right" size={18} />
          </button>
        </div>
      </div>
      {!groupHeard && <p className="action-note"><Glyph name="volume" size={14} /> 本组还有 {missing} 个词没听过读音，「下一组」暂不可用。</p>}
    </>
  );
}

function TestingView({ snapshot, setSnapshot, refresh }: {
  snapshot: SessionSnapshot; setSnapshot: (s: SessionSnapshot) => void; refresh: () => Promise<void>;
}) {
  const toast = useToast();
  const stats = snapshot.stats ?? { total: snapshot.words.length, answered: 0, known: 0, forgotten: 0 };

  const onAnswer = useCallback(async (wordId: number, result: 'known' | 'forgot') => {
    const res = await api.answer(snapshot.id, wordId, result);
    setSnapshot({
      ...snapshot,
      words: snapshot.words.map((w) => w.id === res.item.wordId ? { ...w, answer: res.item.result, answeredAt: res.item.answeredAt } : w),
      stats: res.stats,
    });
  }, [snapshot, setSnapshot]);

  const onComplete = useCallback(async () => {
    try {
      const res = await api.complete(snapshot.id);
      setSnapshot({ ...snapshot, phase: 'completed', status: 'completed', report: res.report });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NOT_ALL_ANSWERED') await refresh();
      throw e;
    }
  }, [snapshot, setSnapshot, refresh]);

  return (
    <>
      <div className="quiz-intro">
        <div>
          <div className="eyebrow">// FINAL CHECK</div>
          <h2>这一轮学过的词，全部过一遍</h2>
        </div>
        <p>每个词点卡片循环：播放读音 → 显示中文 → 隐藏中文；右侧「会」或「忘了」只能选一次。全部答完后完成测试，忘记的词只记录，不在这里重学。</p>
      </div>
      <QuizBoard
        words={snapshot.words}
        stats={stats}
        onAnswer={onAnswer}
        onComplete={onComplete}
        completeLabel="完成测试"
        hints="点击卡片循环：播放读音 / 显示中文 / 隐藏中文；提交后本题答案不可修改。"
      />
    </>
  );
}
