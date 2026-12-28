import { Suspense } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { useToast } from './Toast';
import { Glyph } from './Glyph';
import { SelectMenu } from './SelectMenu';

const NAV = [
  { to: '/learn', eyebrow: 'LEARN', label: '学习', glyph: 'book' as const },
  { to: '/anti', eyebrow: 'ANTI-FORGET', label: '抗遗忘', glyph: 'clock' as const },
  { to: '/wordbooks', eyebrow: 'LIBRARY', label: '词库', glyph: 'library' as const },
  { to: '/ai-study', eyebrow: 'AI STUDY', label: 'AI 助学', glyph: 'sparkles' as const },
  { to: '/profile', eyebrow: 'PROFILE', label: '个人主页', glyph: 'user' as const },
];

export function MainLayout() {
  const { user, settings, banks, updateSettings, logout } = useAuth();
  const { site } = useSite();
  const toast = useToast();
  const navigate = useNavigate();
  const siteName = site?.siteName?.trim() || '易学英语';
  const announcement = site?.announcement?.trim() || '';
  // 只列可访问词库（已下载官方词库 + 当前用户自建词库）；当前词库不在列表时回退到第一本。
  const currentBankId = banks.some((b) => b.id === settings?.currentBankId)
    ? settings!.currentBankId
    : banks[0]?.id ?? null;

  async function changeBank(value: string) {
    const next = Number(value);
    if (!next || next === currentBankId) return;
    try { await updateSettings({ currentBankId: next }); }
    catch (err) { toast(err instanceof Error ? err.message : '切换词库失败', 'warn'); }
  }

  async function toggleTheme() {
    try { await updateSettings({ theme: settings?.theme === 'dark' ? 'light' : 'dark' }); }
    catch (err) { toast(err instanceof Error ? err.message : '切换主题失败', 'warn'); }
  }

  async function handleLogout() {
    try { await logout(); }
    catch (err) { toast(err instanceof Error ? err.message : '退出登录失败，请重试', 'warn'); }
    finally { navigate('/login', { replace: true }); }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar__inner">
          <button type="button" className="brand" onClick={() => navigate('/learn')} aria-label={`返回${siteName}学习首页`}>
            <img className="brand__icon" src="/icon.svg" alt="" width={38} height={38} />
            <span className="brand__text">
              <span className="brand__en">EASILY ENGLISH</span>
              <span className="brand__zh">{siteName}</span>
            </span>
          </button>

          <nav className="topnav" aria-label="主导航">
            {NAV.map((item) => (
              <NavLink key={item.to} to={item.to} className={({ isActive }) => `topnav__item ${isActive ? 'is-active' : ''}`}>
                <span className="topnav__en">{item.eyebrow}</span>
                <span className="topnav__zh">{item.label}</span>
              </NavLink>
            ))}
          </nav>

          <div className="topbar__tools">
            {banks.length > 0 && (
              <div className="bank-switch">
                <span className="eyebrow bank-switch__label">// 词库</span>
                <SelectMenu
                  className="bank-switch__select"
                  compact
                  tone="dark"
                  value={currentBankId !== null ? String(currentBankId) : ''}
                  options={banks.map((bank) => ({
                    value: String(bank.id),
                    label: bank.title + (bank.kind === 'custom' ? '（自建）' : ''),
                  }))}
                  onChange={(value) => void changeBank(value)}
                  ariaLabel="切换词库"
                />
              </div>
            )}
            {user?.role === 'admin' && (
              <NavLink to="/admin" className={({ isActive }) => `icon-btn topbar__icon hide-mobile ${isActive ? 'is-active' : ''}`} aria-label="管理后台" title="管理后台">
                <Glyph name="shield" size={19} />
              </NavLink>
            )}
            <NavLink to="/settings" className={({ isActive }) => `icon-btn topbar__icon ${isActive ? 'is-active' : ''}`} aria-label="设置" title="设置">
              <Glyph name="settings" size={19} />
            </NavLink>
            <button type="button" className="icon-btn topbar__icon" onClick={() => void toggleTheme()} aria-label={settings?.theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'} title="切换主题">
              <Glyph name={settings?.theme === 'dark' ? 'sun' : 'moon'} size={19} />
            </button>
            <button type="button" className="icon-btn topbar__icon topbar__logout" onClick={() => void handleLogout()} aria-label="退出登录" title="退出登录">
              <Glyph name="log-out" size={19} />
            </button>
          </div>
        </div>
      </header>

      {announcement && (
        <div className="site-announcement site-announcement--main" role="status">
          <div className="site-announcement__inner">
            <span className="eyebrow">// 公告 · NOTICE</span>
            <p>{announcement}</p>
          </div>
        </div>
      )}

      {banks.length === 0 && (
        <div className="setup-banner" role="status">
          还没有可用词库。请在后端运行 <code>pnpm db:seed</code> 导入词书，或前往 <Link to="/wordbooks">词库中心</Link> 下载官方词库。
        </div>
      )}

      <main className="app-main">
        <Suspense fallback={<div className="route-loading" role="status"><div className="eyebrow">// LOADING</div><p>正在加载页面…</p></div>}>
          <Outlet />
        </Suspense>
      </main>

      <nav className="mobile-tabs mobile-tabs--5" aria-label="移动端主导航">
        {NAV.map((item) => (
          <NavLink key={item.to} to={item.to} className={({ isActive }) => `mobile-tabs__item ${isActive ? 'is-active' : ''}`}>
            <Glyph name={item.glyph} size={18} />
            <span className="mobile-tabs__en">{item.eyebrow}</span>
            <span className="mobile-tabs__zh">{item.label}</span>
          </NavLink>
        ))}
      </nav>
    </div>
  );
}
