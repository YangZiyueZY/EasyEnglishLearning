import { useEffect, useState, type FormEvent } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { ApiError } from '../api/client';
import { Glyph } from '../components/Glyph';

export function LoginPage() {
  const { user, loading, login, register } = useAuth();
  const { site } = useSite();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from || '/learn';
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const siteName = site?.siteName?.trim() || '易学英语';
  const siteSubtitle = site?.siteSubtitle?.trim() || '单词背诵系统';
  const registrationOpen = site?.registrationOpen !== false;
  const inviteRequired = site?.inviteRequired === true;
  const announcement = site?.announcement?.trim() || '';

  // 站点关闭公开注册时，绝不能停留在注册模式。
  useEffect(() => {
    if (!registrationOpen && mode === 'register') {
      setMode('login');
      setError(null);
    }
  }, [registrationOpen, mode]);

  if (loading) return <div className="boot-screen"><div className="eyebrow">// LOADING</div><p>正在载入…</p></div>;
  if (user) return <Navigate to="/learn" replace />;

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const name = username.trim();
    if (name.length < 3) { setError('用户名至少 3 个字符'); return; }
    if (password.length < 8) { setError('密码至少 8 位'); return; }
    if (mode === 'register') {
      if (!registrationOpen) { setMode('login'); setError('站点已关闭公开注册，请直接登录。'); return; }
      if (password !== confirm) { setError('两次输入的密码不一致'); return; }
      if (inviteRequired && !inviteCode.trim()) { setError('请输入邀请码'); return; }
    }
    setBusy(true);
    try {
      if (mode === 'login') await login(name, password);
      else await register(name, password, inviteRequired ? inviteCode.trim() : undefined);
      navigate(from, { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '请求失败，请稍后重试');
    } finally { setBusy(false); }
  }

  function switchMode(next: 'login' | 'register') {
    if (next === 'register' && !registrationOpen) return;
    setMode(next); setError(null);
  }

  return (
    <div className="login-page">
      <section className="login-poster" aria-label="产品介绍">
        <div className="login-poster__top">
          <div className="login-poster__brand">
            <img src="/icon.svg" alt={`${siteName}图标`} width={38} height={38} className="login-poster__icon" />
            <div>
              <span className="eyebrow">// EASILY ENGLISH</span>
              <strong>{siteName} · {siteSubtitle}</strong>
            </div>
          </div>
          <div className="login-poster__index">EST. 2026 / 高中词库</div>
        </div>
        <div className="login-poster__main">
          <h1 className="login-poster__title">
            <span>记住一个词，</span>
            <span className="login-poster__title-outline">多走一步。</span>
          </h1>
          <p className="login-poster__lead">
            筛词、识词、学习测试，再加上 21 天抗遗忘。把“背过”变成“记得”。
          </p>
          {announcement && (
            <div className="site-announcement site-announcement--login" role="status">
              <span className="eyebrow">// 公告 · NOTICE</span>
              <p>{announcement}</p>
            </div>
          )}
          <div className="login-poster__notes">
            <div><span className="eyebrow">01 / SCREEN</span><p>先筛掉认识的词，只留下真正要学的。</p></div>
            <div><span className="eyebrow">02 / LEARN</span><p>5 个词一组，先听、再看、再测。</p></div>
            <div><span className="eyebrow">03 / RETAIN</span><p>第 1、2、4、7、15、21 天，按节奏回来。</p></div>
          </div>
        </div>
        <div className="login-poster__foot">
          <span>学 · 测 · 抗遗忘</span>
          <span>LOCAL-FIRST / MULTI-DEVICE SYNC</span>
        </div>
      </section>

      <section className="login-panel">
        <div className="login-card">
          <div className="login-card__head">
            <div className="eyebrow">// ACCESS</div>
            <h2>{mode === 'login' ? '继续学习' : '建立学习档案'}</h2>
            <p>{mode === 'login' ? '登录后恢复你的词库、进度和抗遗忘排期。' : '账号用于多端同步。自用站点可以关闭公开注册。'}</p>
          </div>

          {registrationOpen ? (
            <div className="segmented" role="tablist" aria-label="登录或注册">
              <button type="button" role="tab" aria-selected={mode === 'login'} className={mode === 'login' ? 'is-active' : ''} onClick={() => switchMode('login')}>登录 / LOGIN</button>
              <button type="button" role="tab" aria-selected={mode === 'register'} className={mode === 'register' ? 'is-active' : ''} onClick={() => switchMode('register')}>注册 / REGISTER</button>
            </div>
          ) : (
            <div className="login-card__notice" role="status">
              <span className="eyebrow">// REGISTRATION CLOSED</span>
              <p>站点已关闭公开注册，请直接登录已有账号。如需账号，请联系站点管理员。</p>
            </div>
          )}

          <form className="form" onSubmit={(e) => void onSubmit(e)} noValidate>
            <label className="field">
              <span className="field__label">用户名 <em>USERNAME</em></span>
              <input className="input" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" placeholder="3–32 个字符" maxLength={32} required />
            </label>
            <label className="field">
              <span className="field__label">密码 <em>PASSWORD</em></span>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} placeholder="至少 8 位" required />
            </label>
            {mode === 'register' && (
              <>
                <label className="field">
                  <span className="field__label">确认密码 <em>CONFIRM</em></span>
                  <input className="input" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" placeholder="再输入一次" required />
                </label>
                {inviteRequired && (
                  <label className="field">
                    <span className="field__label">邀请码 <em>INVITE · 必填</em></span>
                    <input className="input" value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} autoComplete="off" placeholder="请输入管理员提供的邀请码" required />
                    <span className="field__hint">本站点开启了邀请制注册，需要填写正确的邀请码才能创建账号。</span>
                  </label>
                )}
              </>
            )}
            {error && <div className="form__error" role="alert"><Glyph name="x" size={16} /> {error}</div>}
            <button type="submit" className="btn btn--primary btn--lg btn--block" disabled={busy}>
              {busy ? '请稍候…' : mode === 'login' ? '进入学习' : '创建账号并开始'} <Glyph name="arrow-right" size={18} />
            </button>
          </form>

          <div className="login-card__admin">
            <Link to="/admin/login" className="login-card__admin-link"><Glyph name="shield" size={15} /> 管理员入口</Link>
            <span className="eyebrow">// ADMIN CONSOLE</span>
          </div>

          <div className="login-card__foot">
            <span>登录状态保存在本机浏览器 · 有效期 30 天</span>
            <span className="eyebrow">// NO THIRD-PARTY LOGIN</span>
          </div>
        </div>
      </section>
    </div>
  );
}
