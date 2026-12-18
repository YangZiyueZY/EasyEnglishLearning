import { Link } from 'react-router-dom';
import type { PublicSite } from '../api/types';
import { Glyph } from '../components/Glyph';
import { useSite } from '../site/SiteContext';

/** 维护模式下面向普通访客与未登录用户的 503 页面。管理员访问 /admin 不受影响。 */
export function MaintenancePage({ site }: { site: PublicSite }) {
  const { refresh } = useSite();
  async function handleRefresh() {
    await refresh();
    window.location.reload();
  }
  return (
    <div className="maintenance-page">
      <div className="maintenance-frame" aria-hidden="true" />
      <section className="maintenance-card" aria-labelledby="maint-title">
        <header className="maintenance-top">
          <img src="/icon.svg" alt="" width={40} height={40} className="maintenance-icon" />
          <div className="maintenance-top__labels">
            <span className="eyebrow">// MAINTENANCE</span>
            <strong>{site.siteName}{site.siteSubtitle ? ' · ' + site.siteSubtitle : ''}</strong>
          </div>
          <span className="maintenance-code">503 / SYSTEM UPDATE</span>
        </header>
        <div className="maintenance-main">
          <div className="eyebrow">// TEMPORARILY CLOSED</div>
          <h1 id="maint-title" className="maintenance-title">站点正在维护</h1>
          <p className="maintenance-lead">
            {site.siteName} 暂时对普通访客关闭，我们正在更新系统。请稍后刷新再试；管理员不受影响，可从下方入口登录后台。
          </p>
          {site.announcement && (
            <div className="maintenance-announcement" role="status">
              <span className="eyebrow">// 公告 · NOTICE</span>
              <p>{site.announcement}</p>
            </div>
          )}
          <div className="maintenance-actions">
            <button type="button" className="btn btn--primary btn--lg" onClick={() => void handleRefresh()}><Glyph name="refresh" size={18} /> 刷新页面</button>
            <Link to="/admin/login" className="btn btn--secondary btn--lg"><Glyph name="shield" size={18} /> 管理员登录</Link>
            <Link to="/login" className="btn btn--ghost">返回登录</Link>
          </div>
        </div>
        <footer className="maintenance-foot">
          <span>学 · 测 · 抗遗忘</span>
          <span>ADMIN CONSOLE /admin</span>
        </footer>
      </section>
    </div>
  );
}