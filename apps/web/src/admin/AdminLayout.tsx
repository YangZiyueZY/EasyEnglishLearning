import { useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { Glyph } from '../components/Glyph';

const ADMIN_NAV = [
  { to: '/admin', end: true, eyebrow: 'OVERVIEW', label: '总览', glyph: 'grid' as const },
  { to: '/admin/users', end: false, eyebrow: 'ACCOUNTS', label: '账号管理', glyph: 'users' as const },
  { to: '/admin/ai', end: false, eyebrow: 'DEFAULT AI', label: '默认 AI', glyph: 'sparkles' as const },
  { to: '/admin/settings', end: false, eyebrow: 'SITE', label: '网站设置', glyph: 'sliders' as const },
];

export function AdminLayout() {
  const { user, logout } = useAuth();
  const { site } = useSite();
  const navigate = useNavigate();
  const [leaving, setLeaving] = useState(false);
  const siteName = site?.siteName?.trim() || '易学英语';

  async function handleLogout() {
    if (leaving) return;
    setLeaving(true);
    try {
      await logout();
      navigate('/admin/login', { replace: true });
    } catch {
      window.location.assign('/admin/login');
    } finally {
      setLeaving(false);
    }
  }

  return (
    <div className="admin-shell">
      <aside className="admin-side">
        <Link to="/admin" className="admin-brand" aria-label={`${siteName} 管理后台首页`}>
          <img className="admin-brand__icon" src="/icon.svg" alt="" width={36} height={36} />
          <span className="admin-brand__text">
            <span className="admin-brand__name">{siteName}</span>
            <span className="admin-brand__sub">ADMIN CONSOLE</span>
          </span>
        </Link>

        <div className="admin-side__who">
          <span className="eyebrow">// 当前管理员</span>
          <strong>{user?.username ?? '—'}</strong>
        </div>

        <nav className="admin-nav" aria-label="管理后台导航">
          {ADMIN_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              className={({ isActive }) => `admin-nav__item${isActive ? ' is-active' : ''}`}
            >
              <Glyph name={item.glyph} size={18} />
              <span className="admin-nav__text">
                <span className="admin-nav__en">{item.eyebrow}</span>
                <span className="admin-nav__zh">{item.label}</span>
              </span>
            </NavLink>
          ))}
        </nav>

        <div className="admin-side__foot">
          <Link to="/learn" className="admin-side__link"><Glyph name="arrow-left" size={15} /> 返回主站</Link>
          <button type="button" className="admin-side__link admin-side__logout" disabled={leaving} onClick={() => void handleLogout()}>
            <Glyph name="log-out" size={15} /> {leaving ? '退出中…' : '退出后台'}
          </button>
        </div>
      </aside>

      <div className="admin-main">
        <main className="admin-content">
          <Outlet />
        </main>
        <footer className="admin-foot">
          <span>{siteName} · 管理后台</span>
          <span>ADMIN CONSOLE / {new Date().getFullYear()}</span>
        </footer>
      </div>
    </div>
  );
}
