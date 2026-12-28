import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { api } from '../api/client';
import type { CalendarData, HomeData, Word } from '../api/types';
import { Glyph } from '../components/Glyph';
import { useToast } from '../components/Toast';
import { dateLabel, monthBounds, monthLabel, pad2, shiftMonth, todayParts, type MonthInfo } from '../lib/dates';

const STATE_LABEL: Record<string, string> = { none: '无任务', planned: '计划', today: '今日待复习', done: '已完成', overdue: '逾期', makeup: '补做完成' };

export function ProfilePage() {
  const { settings, banks, user, logout } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const bankId = settings?.currentBankId ?? banks[0]?.id ?? null;
  const [home, setHome] = useState<HomeData | null>(null);
  const [homeLoading, setHomeLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [month, setMonth] = useState<MonthInfo | null>(null);
  const [calendar, setCalendar] = useState<CalendarData | null>(null);
  const [calLoading, setCalLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [markedWords, setMarkedWords] = useState<Word[]>([]);
  const [markedLoading, setMarkedLoading] = useState(true);
  const [markedError, setMarkedError] = useState<string | null>(null);
  const [markedTick, setMarkedTick] = useState(0);
  const [markedVisibleCount, setMarkedVisibleCount] = useState(100);
  const [cancelling, setCancelling] = useState<Set<number>>(() => new Set());
  const cancellingRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (bankId === null) { setHome(null); setHomeLoading(false); return; }
    let cancelled = false;
    setHomeLoading(true); setError(null);
    api.getHome(bankId)
      .then((data) => {
        if (cancelled) return;
        setHome(data);
        setMonth((prev) => prev ?? todayParts(data.today));
        setSelected((prev) => prev ?? data.today);
      })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : '加载个人主页失败'); })
      .finally(() => { if (!cancelled) setHomeLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, tick]);

  useEffect(() => {
    if (bankId === null || !month) return;
    let cancelled = false;
    const { from, to } = monthBounds(month);
    setCalLoading(true);
    api.getCalendar(bankId, from, to)
      .then((data) => { if (!cancelled) setCalendar(data); })
      .catch(() => { if (!cancelled) setCalendar(null); })
      .finally(() => { if (!cancelled) setCalLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, month]);

  // 重点单词跟随当前词库加载；切换词库时清空旧列表。
  useEffect(() => {
    if (bankId === null) { setMarkedWords([]); setMarkedError(null); setMarkedLoading(false); return; }
    let cancelled = false;
    setMarkedVisibleCount(100);
    setMarkedWords([]); setMarkedError(null); setMarkedLoading(true);
    api.getMarkedWords(bankId)
      .then((data) => { if (!cancelled) setMarkedWords(data.words); })
      .catch((e) => { if (!cancelled) setMarkedError(e instanceof Error ? e.message : '加载重点单词失败'); })
      .finally(() => { if (!cancelled) setMarkedLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, markedTick]);

  const dayByDate = useMemo(() => new Map((calendar?.days ?? []).map((d) => [d.date, d])), [calendar]);
  const selectedDay = selected ? dayByDate.get(selected) ?? null : null;

  function changeMonth(delta: number) {
    if (!month) return;
    setMonth(shiftMonth(month, delta));
    setSelected(null);
  }

  async function cancelMark(word: Word) {
    if (cancellingRef.current.has(word.id)) return;
    cancellingRef.current.add(word.id);
    setCancelling(new Set(cancellingRef.current));
    try {
      await api.markWord(word.id, false);
      setMarkedWords((prev) => prev.filter((w) => w.id !== word.id));
      toast('已取消重点', 'ok');
    } catch (e) {
      toast(e instanceof Error ? e.message : '取消重点失败，请重试', 'warn');
    } finally {
      cancellingRef.current.delete(word.id);
      setCancelling(new Set(cancellingRef.current));
    }
  }

  if (bankId === null) return <div className="page"><div className="panel empty-panel"><h2>还没有可用词库</h2><p>请先运行 <code>pnpm db:seed</code> 导入词书。</p></div></div>;
  if (homeLoading && !home) return <div className="page"><div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在读取学习档案…</p></div></div>;
  if (error && !home) return <div className="page"><div className="panel empty-panel" role="alert"><div className="eyebrow">// ERROR</div><h2>个人主页加载失败</h2><p>{error}</p><button className="btn btn--primary" onClick={() => setTick((n) => n + 1)}><Glyph name="refresh" size={16} /> 重试</button></div></div>;
  if (!home) return null;

  const { stats } = home;
  const bounds = month ? monthBounds(month) : null;
  const leading = bounds?.firstWeekday ?? 0;
  const days = calendar?.days ?? [];
  const isCurrentMonth = !!home && month?.year === todayParts(home.today).year && month?.month === todayParts(home.today).month;

  async function handleLogout() {
    try { await logout(); }
    catch (err) { toast(err instanceof Error ? err.message : '退出登录失败，请重试', 'warn'); }
    finally { navigate('/login', { replace: true }); }
  }

  return (
    <div className="page page--profile">
      <header className="page-heading">
        <div>
          <div className="eyebrow">// PROFILE</div>
          <h1 className="page-heading__title">个人主页</h1>
          <p className="page-heading__desc">当前词库：{home.bank.title} · 共 {stats.total} 词。学习记录会随账号同步。</p>
        </div>
        <div className="page-heading__actions">
          {user?.role === 'admin' && (
            <button type="button" className="btn btn--secondary" onClick={() => navigate('/admin')}><Glyph name="shield" size={16} /> 管理后台</button>
          )}
          <button type="button" className="btn btn--secondary" onClick={() => navigate('/print?date=' + home.today + '&ipa=1')}><Glyph name="printer" size={16} /> 打印单词</button>
          <button type="button" className="btn btn--ghost hide-mobile" onClick={() => navigate('/settings')}><Glyph name="settings" size={16} /> 设置</button>
        </div>
      </header>

      <section className="profile-stats" aria-label="学习统计">
        <div className="profile-stat profile-stat--main">
          <span className="eyebrow">// LEARNED</span>
          <strong>{stats.learnedTotal}</strong>
          <span>已背单词</span>
          <p>已认识 + 正在学习</p>
        </div>
        <div className="profile-stat">
          <span className="eyebrow">// KNOWN</span>
          <strong>{stats.known}</strong>
          <span>已认识</span>
          <p>筛词时已掌握</p>
        </div>
        <div className="profile-stat">
          <span className="eyebrow">// IN LEARNING</span>
          <strong>{stats.inLearning}</strong>
          <span>正在学习</span>
          <p>待首测 {stats.learning} · 已首测 {stats.learned}</p>
        </div>
        <div className="profile-stat">
          <span className="eyebrow">// REMAINING</span>
          <strong>{stats.remaining}</strong>
          <span>剩余未学</span>
          <p>未筛 {stats.unseen} · 待学 {stats.toLearn}</p>
        </div>
        <div className="profile-stat">
          <span className="eyebrow">// TODAY</span>
          <strong>{stats.todayLearned}</strong>
          <span>今日新学</span>
          <p>今天首次听音</p>
        </div>
      </section>

      <div className="profile-grid">
        <section className="panel calendar-panel" aria-labelledby="calendar-title">
          <header className="calendar-head">
            <div>
              <div className="eyebrow">// ANTI-FORGETTING CALENDAR</div>
              <h2 id="calendar-title">抗遗忘日历</h2>
            </div>
            <div className="calendar-nav">
              <button type="button" className="icon-btn" onClick={() => changeMonth(-1)} aria-label="上个月"><Glyph name="chevron-left" size={19} /></button>
              <span className="calendar-nav__label">{month ? monthLabel(month) : ''}</span>
              <button type="button" className="icon-btn" onClick={() => changeMonth(1)} aria-label="下个月"><Glyph name="chevron-right" size={19} /></button>
            </div>
          </header>
          <p className="calendar-desc">有安排的日子显示到期词数；没有安排的日子标「无」。计划按每个词首次听音后的第 1 / 2 / 4 / 7 / 15 / 21 天生成。{!isCurrentMonth && <button type="button" className="text-link" onClick={() => { if (home) { setMonth(todayParts(home.today)); setSelected(home.today); } }}>回到本月</button>}</p>

          <div className="calendar" role="grid" aria-label={month ? monthLabel(month) + ' 抗遗忘日历' : '抗遗忘日历'}>
            {['一', '二', '三', '四', '五', '六', '日'].map((w) => <div key={w} className="calendar__weekday" role="columnheader">{w}</div>)}
            {Array.from({ length: leading }).map((_, i) => <div key={'blank' + i} className="calendar__blank" aria-hidden="true" />)}
            {month && Array.from({ length: bounds?.daysInMonth ?? 0 }, (_, i) => {
              const date = month.year + '-' + pad2(month.month) + '-' + pad2(i + 1);
              const day = dayByDate.get(date);
              const state = day?.state ?? 'none';
              const countText = !day || state === 'none'
                ? '无'
                : state === 'planned' ? '计划 ' + day.dueCount
                : state === 'today' ? '待 ' + day.pendingCount + ' / 共 ' + day.dueCount
                : state === 'overdue' ? '逾期 ' + day.pendingCount
                : state === 'makeup' ? '补做 ' + day.doneCount + '/' + day.dueCount
                : day.doneCount + '/' + day.dueCount;
              const isToday = date === home.today;
              const isSel = date === selected;
              return (
                <button
                  key={date}
                  type="button"
                  role="gridcell"
                  className={'calendar__day calendar__day--' + state + (isToday ? ' is-today' : '') + (isSel ? ' is-selected' : '')}
                  onClick={() => setSelected(date)}
                  aria-pressed={isSel}
                  aria-label={dateLabel(date) + '，' + (day ? STATE_LABEL[state] : '无任务') + '，' + countText}
                >
                  <span className="calendar__num">{i + 1}</span>
                  <span className="calendar__count">{countText}</span>
                  {day && day.lateCount > 0 && state !== 'makeup' && <span className="calendar__late">补 {day.lateCount}</span>}
                </button>
              );
            })}
          </div>

          <div className="calendar-legend" aria-label="日历图例">
            {(['planned', 'today', 'overdue', 'done', 'makeup', 'none'] as const).map((s) => (
              <span key={s}><i className={'legend-dot legend-dot--' + s} aria-hidden="true" />{STATE_LABEL[s]}</span>
            ))}
          </div>

          <div className="calendar-detail" aria-live="polite">
            {selectedDay ? (
              <>
                <div className="calendar-detail__head">
                  <strong>{dateLabel(selectedDay.date)}</strong>
                  <span className={'badge ' + (selectedDay.state === 'overdue' ? 'badge--warn' : 'badge--quiet')}>{STATE_LABEL[selectedDay.state]}</span>
                </div>
                <dl className="kv kv--compact">
                  <div><dt>到期词数</dt><dd>{selectedDay.dueCount}</dd></div>
                  <div><dt>其中已完成</dt><dd>{selectedDay.doneCount}</dd></div>
                  <div><dt>仍未完成</dt><dd>{selectedDay.pendingCount}</dd></div>
                  <div><dt>当天实际作答</dt><dd>{selectedDay.answeredCount}</dd></div>
                  <div><dt>逾期后补做</dt><dd>{selectedDay.lateCount}</dd></div>
                </dl>
              </>
            ) : (
              <p className="calendar-detail__hint">{calLoading ? '正在加载本月安排…' : '点击日历中的某一天，查看当天的到期与完成情况。'}</p>
            )}
          </div>
        </section>

        <aside className="profile-side">
          <section className="panel print-card" aria-labelledby="print-title">
            <header className="panel__head"><div><div className="eyebrow">// PRINT WORDS</div><h2 id="print-title" className="panel__title">打印当天学过的单词</h2></div></header>
            <p>把同一天首次听音的全部单词排成 A4 纸：左边英文，右边中文，5 个词一组；每行 2 组，每页最多 8 行（16 组 / 80 词）。可选择是否带音标，导出为 PDF 或直接打印。</p>
            <ul className="print-card__spec">
              <li><span className="eyebrow">PAPER</span> A4 · 纵向</li>
              <li><span className="eyebrow">LAYOUT</span> 每行 2 组 × 每组 5 词（最多 80 词/页）</li>
              <li><span className="eyebrow">OPTION</span> 显示 / 隐藏音标</li>
            </ul>
            <button type="button" className="btn btn--primary btn--block" onClick={() => navigate('/print?date=' + home.today + '&ipa=1')}>
              <Glyph name="printer" size={18} /> 打开打印与导出
            </button>
          </section>

          <section className="panel marked-panel" aria-labelledby="marked-title">
            <header className="panel__head">
              <div>
                <div className="eyebrow">// IMPORTANT WORDS</div>
                <h2 id="marked-title" className="panel__title">重点单词</h2>
              </div>
              {!markedLoading && !markedError && (
                <span className="marked-panel__count" aria-label={`共 ${markedWords.length} 个重点单词`}>{markedWords.length} 个</span>
              )}
            </header>
            <p className="marked-panel__desc">在学习卡片、词典或例句速查里点击星标即可标记为重点；标记过的词会列在这里，可以随时取消。</p>
            {markedLoading && (
              <div className="marked-panel__status" role="status">
                <span className="skeleton-line" />
                <span className="skeleton-line skeleton-line--short" />
                正在加载重点单词…
              </div>
            )}
            {!markedLoading && markedError && (
              <div className="marked-panel__error" role="alert">
                <p>{markedError}</p>
                <button type="button" className="btn btn--sm btn--secondary" onClick={() => setMarkedTick((n) => n + 1)}>
                  <Glyph name="refresh" size={15} /> 重试
                </button>
              </div>
            )}
            {!markedLoading && !markedError && markedWords.length === 0 && (
              <p className="marked-panel__empty">还没有重点单词。可以在学习卡片、词典或例句速查中点击星标，把难记的词标为重点；标记后会出现在这里。</p>
            )}
            {!markedLoading && !markedError && markedWords.length > 0 && (
              <ul className="marked-list" aria-label="重点单词列表">
                {markedWords.slice(0, markedVisibleCount).map((word) => (
                  <li key={word.id} className="marked-list__item">
                    <div className="marked-list__word">
                      <strong className="marked-list__headword">{word.headword}</strong>
                      <span className="marked-list__meaning">{word.pos ? `${word.pos}. ` : ''}{word.meaningZh || '暂无中文释义'}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost marked-list__cancel"
                      aria-label={`取消 ${word.headword} 的重点`}
                      disabled={cancelling.has(word.id)}
                      onClick={() => void cancelMark(word)}
                    >
                      <Glyph name="star" size={14} /> {cancelling.has(word.id) ? '取消中…' : '取消重点'}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!markedLoading && !markedError && markedWords.length > markedVisibleCount && (
              <div className="marked-panel__more">
                <button type="button" className="btn btn--sm btn--secondary" onClick={() => setMarkedVisibleCount((n) => n + 100)}>
                  加载更多（还有 {markedWords.length - markedVisibleCount} 个，已显示 {markedVisibleCount} / {markedWords.length}）
                </button>
              </div>
            )}
          </section>

          <section className="panel account-card" aria-labelledby="account-title">
            <header className="panel__head"><div><div className="eyebrow">// ACCOUNT</div><h2 id="account-title" className="panel__title">账号与同步</h2></div></header>
            <dl className="kv">
              <div><dt>用户名</dt><dd>{user?.username ?? '—'}</dd></div>
              <div><dt>当前词库</dt><dd>{home.bank.title}</dd></div>
              <div><dt>今日</dt><dd>{home.today}</dd></div>
              <div><dt>抗遗忘</dt><dd>{home.anti.status === 'done' ? '今日已完成' : home.anti.dueCount > 0 ? '今日待复习 ' + home.anti.dueCount + ' 词' : '今日无到期词'}</dd></div>
            </dl>
            <div className="account-card__actions">
              <button type="button" className="btn btn--secondary btn--block" onClick={() => navigate('/settings')}><Glyph name="settings" size={16} /> 设置与数据源</button>
              <button type="button" className="btn btn--secondary btn--block account-card__logout" onClick={() => void handleLogout()}><Glyph name="log-out" size={16} /> 退出登录</button>
              {user?.role === 'admin' && (
                <button type="button" className="btn btn--ghost" onClick={() => navigate('/admin')}><Glyph name="shield" size={16} /> 管理后台</button>
              )}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
