import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import type { AdminOverview } from '../../api/types';
import { Glyph } from '../../components/Glyph';
import { errorMessage, formatDateTime } from '../../components/wordbooks/utils';

function StatusBadge({ on, onLabel, offLabel }: { on: boolean; onLabel: string; offLabel: string }) {
  return <span className={`badge ${on ? 'badge--ok' : 'badge--quiet'}`}>{on ? onLabel : offLabel}</span>;
}

export function AdminOverviewPage() {
  const [data, setData] = useState<AdminOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.adminOverview()
      .then((res) => { if (cancelled) return; setData(res); setError(null); })
      .catch((e) => { if (!cancelled) setError(errorMessage(e, '加载总览失败')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [tick]);

  return (
    <div className="admin-page">
      <header className="admin-heading">
        <div>
          <div className="eyebrow">// OVERVIEW</div>
          <h1 className="admin-heading__title">总览</h1>
          <p className="admin-heading__desc">站点运行概况：用户、学习、词库与访问状态。所有数字都来自当前数据库。</p>
        </div>
        <div className="admin-heading__actions">
          <button type="button" className="btn btn--secondary btn--sm" disabled={loading} aria-busy={loading || undefined} onClick={reload}><Glyph name="refresh" size={15} /> {loading ? '刷新中…' : '刷新'}</button>
          <Link to="/admin/users" className="btn btn--secondary btn--sm"><Glyph name="users" size={15} /> 账号管理</Link>
          <Link to="/admin/settings" className="btn btn--primary btn--sm"><Glyph name="sliders" size={15} /> 网站设置</Link>
        </div>
      </header>

      {loading && !data && (
        <div className="page-loading" role="status">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <p>正在读取站点总览…</p>
        </div>
      )}

      {error && !data && (
        <div className="admin-empty" role="alert">
          <Glyph name="x" size={22} />
          <strong>总览加载失败</strong>
          <p>{error}</p>
          <button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 重试</button>
        </div>
      )}

      {data && (
        <>
          {error && <div className="callout callout--warn admin-inline-error" role="alert"><div><div className="eyebrow">// LOAD ERROR</div><p>{error}</p></div></div>}

          <section className="admin-statgrid" aria-label="关键指标">
            <article className="admin-stat admin-stat--hero">
              <span className="eyebrow">// USERS</span>
              <strong>{data.users.total}</strong>
              <span className="admin-stat__label">用户总数</span>
              <p>管理员 {data.users.admins}（启用 {data.users.enabledAdmins}） · 禁用 {data.users.disabled}</p>
            </article>
            <article className="admin-stat">
              <span className="eyebrow">// ACTIVE SESSIONS</span>
              <strong>{data.activeSessions}</strong>
              <span className="admin-stat__label">活跃会话</span>
              <p>尚未过期的登录会话</p>
            </article>
            <article className="admin-stat">
              <span className="eyebrow">// LEARNED WORDS</span>
              <strong>{data.learning.learnedWords}</strong>
              <span className="admin-stat__label">学习词数</span>
              <p>已背 + 正在学习的词条</p>
            </article>
            <article className="admin-stat">
              <span className="eyebrow">// STUDY SESSIONS</span>
              <strong>{data.learning.studySessions}</strong>
              <span className="admin-stat__label">学习会话</span>
              <p>累计学习 / 复习 / 抗遗忘</p>
            </article>
            <article className="admin-stat">
              <span className="eyebrow">// OFFICIAL BANKS</span>
              <strong>{data.banks.official}</strong>
              <span className="admin-stat__label">官方词库</span>
              <p>已导入本站的官方词库</p>
            </article>
            <article className="admin-stat">
              <span className="eyebrow">// CUSTOM BANKS</span>
              <strong>{data.banks.custom}</strong>
              <span className="admin-stat__label">自建词库</span>
              <p>全部用户创建的自建词库</p>
            </article>
          </section>

          <div className="admin-overview-grid">
            <section className="panel admin-panel" aria-labelledby="ov-site-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// SITE STATUS</div><h2 id="ov-site-title" className="panel__title">站点状态</h2></div>
                <Link to="/admin/settings" className="btn btn--ghost btn--sm">调整设置 <Glyph name="arrow-right" size={14} /></Link>
              </header>
              <dl className="admin-kv">
                <div><dt>站点名称</dt><dd>{data.site.siteName}</dd></div>
                <div><dt>维护模式</dt><dd>{data.site.maintenanceMode ? <span className="badge badge--warn">维护中</span> : <span className="badge badge--ok">正常运行</span>}</dd></div>
                <div><dt>开放注册</dt><dd><StatusBadge on={data.site.registrationEnabled} onLabel="开放注册" offLabel="已关闭" /></dd></div>
                <div><dt>自建词库</dt><dd><StatusBadge on={data.site.customBanksEnabled} onLabel="已开启" offLabel="已关闭" /></dd></div>
                <div><dt>AI 识图</dt><dd><StatusBadge on={data.site.aiImageEnabled} onLabel="已开启" offLabel="已关闭" /></dd></div>
              </dl>
              {data.site.maintenanceMode && (
                <div className="callout callout--warn admin-callout" role="status">
                  <div><div className="eyebrow">// MAINTENANCE</div><p>主站当前处于维护模式：普通用户与未登录访客只会看到维护页，管理员仍可正常访问。完成后请及时关闭。</p></div>
                </div>
              )}
            </section>

            <section className="panel admin-panel" aria-labelledby="ov-catalog-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// WORD BOOK CATALOG</div><h2 id="ov-catalog-title" className="panel__title">官方词库目录</h2></div>
                <span className="eyebrow">// {data.catalog.total} 本</span>
              </header>
              <div className="admin-catalog">
                <div><span className="eyebrow">// READY</span><strong>{data.catalog.ready}</strong><span>已就绪</span></div>
                <div><span className="eyebrow">// IDLE</span><strong>{data.catalog.idle}</strong><span>待导入</span></div>
                <div className={data.catalog.failed > 0 ? 'is-warn' : ''}><span className="eyebrow">// FAILED</span><strong>{data.catalog.failed}</strong><span>导入失败</span></div>
                <div><span className="eyebrow">// DOWNLOADING</span><strong>{data.catalog.downloading}</strong><span>后台导入中</span></div>
                <div><span className="eyebrow">// TOTAL</span><strong>{data.catalog.total}</strong><span>目录总数</span></div>
              </div>
              {data.catalog.failed > 0 && (
                <p className="field__hint admin-catalog__hint">有 {data.catalog.failed} 本词库后台导入失败，请查看服务端日志；用户仍可在主站选择已就绪的词库。</p>
              )}
            </section>
          </div>

          <section className="panel admin-panel" aria-labelledby="ov-recent-title">
            <header className="panel__head admin-panel__head">
              <div><div className="eyebrow">// RECENT USERS</div><h2 id="ov-recent-title" className="panel__title">最近注册的账号</h2></div>
              <Link to="/admin/users" className="btn btn--ghost btn--sm">查看全部账号 <Glyph name="arrow-right" size={14} /></Link>
            </header>
            {data.recentUsers.length === 0 ? (
              <div className="admin-empty admin-empty--inline"><strong>还没有用户</strong><p>创建第一个账号后，这里会显示最近注册的用户。</p></div>
            ) : (
              <ul className="admin-recent">
                {data.recentUsers.map((u) => (
                  <li key={u.id} className="admin-recent__item">
                    <div className="admin-recent__who">
                      <strong>{u.username}</strong>
                      <span className="admin-recent__id">#{u.id}</span>
                      <span className={`badge ${u.role === 'admin' ? 'badge--ok' : 'badge--quiet'}`}>{u.role === 'admin' ? '管理员' : '普通用户'}</span>
                      {u.disabled && <span className="badge badge--warn">已禁用</span>}
                    </div>
                    <div className="admin-recent__facts">
                      <span>已背 <strong>{u.learnedCount}</strong></span>
                      <span>认识 <strong>{u.knownCount}</strong></span>
                      <span>学习会话 <strong>{u.studySessionCount}</strong></span>
                    </div>
                    <div className="admin-recent__times">
                      <span>注册 {formatDateTime(u.createdAt)}</span>
                      <span>最后登录 {u.lastLoginAt ? formatDateTime(u.lastLoginAt) : '从未登录'}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
