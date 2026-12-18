import { Link, Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { Glyph } from '../components/Glyph';

/**
 * 管理后台守卫：未登录 → /admin/login；已登录但非管理员 → 403 无权限页（不进入后台）。
 */
export function RequireAdmin() {
  const { user, loading, bootError, refresh } = useAuth();
  const { site } = useSite();
  const location = useLocation();

  if (loading) {
    return <div className="admin-gate"><div className="eyebrow">// LOADING</div><p>正在确认管理员权限…</p></div>;
  }
  if (bootError) {
    return (
      <div className="admin-gate">
        <div className="eyebrow">// CONNECTION FAILED</div>
        <h1>无法连接服务</h1>
        <p role="alert">{bootError}</p>
        <div className="admin-gate__actions">
          <button type="button" className="btn btn--primary" onClick={() => void refresh()}>重试</button>
          <Link to="/admin/login" className="btn btn--secondary">管理员登录</Link>
        </div>
      </div>
    );
  }
  if (!user) {
    return <Navigate to="/admin/login" replace state={{ from: location.pathname }} />;
  }
  if (user.role !== 'admin') {
    return (
      <div className="admin-denied">
        <section className="admin-denied__card" role="alert">
          <div className="admin-denied__mark" aria-hidden="true"><Glyph name="shield" size={30} /></div>
          <div className="eyebrow">// 403 · ADMIN REQUIRED</div>
          <h1>需要管理员权限</h1>
          <p>当前登录账号「<strong>{user.username}</strong>」是普通用户，不能进入管理后台。请使用管理员账号登录；普通学习可以返回主站继续。</p>
          <div className="admin-denied__actions">
            <Link to="/admin/login" className="btn btn--primary"><Glyph name="shield" size={16} /> 用管理员账号登录</Link>
            <Link to="/learn" className="btn btn--secondary">返回主站</Link>
          </div>
          <div className="admin-denied__foot">
            <span>{site?.siteName ?? '易学英语'} · ADMIN CONSOLE</span>
            <span>403 / FORBIDDEN</span>
          </div>
        </section>
      </div>
    );
  }
  return <Outlet />;
}