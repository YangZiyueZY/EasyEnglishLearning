import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../../api/client';
import { useAuth } from '../../auth/AuthContext';
import { useSite } from '../../site/SiteContext';
import { Glyph } from '../../components/Glyph';

export function AdminLoginPage() {
  const { user, loading } = useAuth();
  const { site } = useSite();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const siteName = site?.siteName?.trim() || '易学英语';
  const alreadyAdmin = !loading && user?.role === 'admin';
  const nonAdmin = !loading && !!user && user.role !== 'admin';

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const name = username.trim();
    if (!name) { setError('请输入管理员用户名'); return; }
    if (!password) { setError('请输入密码'); return; }
    setBusy(true);
    try {
      await api.adminLogin(name, password);
      // 整页跳转，让 AuthContext 以新的管理员会话重新读取 /api/auth/me。
      window.location.assign('/admin');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '登录失败，请稍后重试');
      setBusy(false);
    }
  }

  return (
    <div className="admin-login-page">
      <section className="admin-login__poster" aria-label="管理后台介绍">
        <div className="admin-login__brand">
          <img src="/icon.svg" alt="" width={36} height={36} className="admin-login__icon" />
          <div>
            <span className="eyebrow">// {siteName}</span>
            <strong>ADMIN CONSOLE</strong>
          </div>
        </div>
        <div className="admin-login__poster-main">
          <div className="eyebrow">// OPERATIONS</div>
          <h1 className="admin-login__title">管理<span>控制台</span></h1>
          <p className="admin-login__lead">账号、权限与站点配置的统一入口。仅管理员账号可以从此处登录；普通学习账号请前往主站。</p>
          <ul className="admin-login__notes">
            <li><span className="eyebrow">01 / ACCOUNTS</span><p>创建、编辑、禁用、删除账号与重置密码。</p></li>
            <li><span className="eyebrow">02 / SITE</span><p>站点名称、公告、注册开关、维护模式与默认值。</p></li>
            <li><span className="eyebrow">03 / FEATURES</span><p>按需开启自建词库与 AI 识图功能。</p></li>
          </ul>
        </div>
        <div className="admin-login__poster-foot">
          <span>ADMIN ONLY</span>
          <span>/admin · /admin/users · /admin/settings</span>
        </div>
      </section>

      <section className="admin-login__panel">
        <div className="admin-login__card">
          {alreadyAdmin ? (
            <>
              <div className="admin-login__head">
                <div className="eyebrow">// ADMIN SESSION</div>
                <h2>已以管理员身份登录</h2>
                <p>当前账号「<strong>{user?.username}</strong>」已具备管理员权限，可以直接进入管理后台。</p>
              </div>
              <div className="admin-login__actions">
                <button type="button" className="btn btn--primary btn--lg btn--block" onClick={() => window.location.assign('/admin')}><Glyph name="shield" size={18} /> 进入管理后台</button>
                <Link to="/learn" className="btn btn--secondary btn--block">返回主站</Link>
              </div>
            </>
          ) : (
            <>
              <div className="admin-login__head">
                <div className="eyebrow">// ADMIN ACCESS</div>
                <h2>管理员登录</h2>
                <p>仅管理员账号可从此入口登录；普通用户请前往主站登录。</p>
              </div>

              {nonAdmin && (
                <div className="callout callout--warn admin-login__notice" role="status">
                  <div>
                    <div className="eyebrow">// NOT AN ADMIN</div>
                    <p>当前登录的是普通账号「{user?.username}」，不是管理员。使用管理员账号登录后会切换当前浏览器的会话。</p>
                  </div>
                </div>
              )}
              {site?.maintenanceMode && (
                <div className="callout callout--info admin-login__notice" role="status">
                  <div>
                    <div className="eyebrow">// MAINTENANCE</div>
                    <p>站点当前处于维护模式；管理后台不受影响，可正常登录并调整设置。</p>
                  </div>
                </div>
              )}

              <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
                <label className="field">
                  <span className="field__label">管理员用户名 <em>USERNAME</em></span>
                  <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" placeholder="请输入管理员用户名" maxLength={64} required />
                </label>
                <label className="field">
                  <span className="field__label">密码 <em>PASSWORD</em></span>
                  <span className="admin-pass">
                    <input className="input" type={show ? 'text' : 'password'} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" placeholder="请输入密码" maxLength={200} required />
                    <button type="button" className="icon-btn admin-pass__toggle" onClick={() => setShow((v) => !v)} aria-label={show ? '隐藏密码' : '显示密码'} title={show ? '隐藏密码' : '显示密码'}>
                      <Glyph name={show ? 'eye-off' : 'eye'} size={17} />
                    </button>
                  </span>
                </label>
                {error && <div className="form__error" role="alert"><Glyph name="x" size={16} /> {error}</div>}
                <button type="submit" className="btn btn--primary btn--lg btn--block" disabled={busy} aria-busy={busy || undefined}>
                  {busy ? '正在登录…' : '登录管理后台'} <Glyph name="arrow-right" size={18} />
                </button>
              </form>

              <div className="admin-login__links">
                <Link to="/learn" className="btn btn--ghost btn--sm"><Glyph name="arrow-left" size={15} /> 返回主站</Link>
                <Link to="/login" className="btn btn--ghost btn--sm">普通用户登录</Link>
              </div>
            </>
          )}

          <div className="admin-login__foot">
            <span>登录状态与主站共用同一会话 · 有效期 30 天</span>
            <span className="eyebrow">// NO THIRD-PARTY LOGIN</span>
          </div>
        </div>
      </section>
    </div>
  );
}