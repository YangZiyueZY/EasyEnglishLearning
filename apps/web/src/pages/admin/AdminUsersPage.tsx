import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import type { AdminRoleFilter, AdminStatusFilter, AdminUser, AdminUserListResponse, AdminUserPatch, UserRole } from '../../api/types';
import { useAuth } from '../../auth/AuthContext';
import { COMMON_TIMEZONES } from '../../admin/timezones';
import { timezoneOptions } from '../../admin/timezones';
import { Glyph } from '../../components/Glyph';
import { Modal } from '../../components/Modal';
import { SelectMenu } from '../../components/SelectMenu';
import { useToast } from '../../components/Toast';
import { errorMessage, formatDateTime } from '../../components/wordbooks/utils';

const ROLE_OPTIONS = [
  { value: '', label: '全部角色' },
  { value: 'user', label: '普通用户' },
  { value: 'admin', label: '管理员' },
];
const ROLE_EDIT_OPTIONS = [
  { value: 'user', label: '普通用户' },
  { value: 'admin', label: '管理员' },
];
const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 'enabled', label: '启用' },
  { value: 'disabled', label: '禁用' },
];
const LIMIT_OPTIONS = [
  { value: '10', label: '10 条 / 页' },
  { value: '20', label: '20 条 / 页' },
  { value: '50', label: '50 条 / 页' },
];
const USERNAME_PATTERN = /^[A-Za-z0-9_\u4e00-\u9fff]+$/;

function passwordError(value: string): string | null {
  if (value.length < 8) return '密码至少 8 位';
  if (value.length > 200) return '密码过长';
  return null;
}

function PasswordInput({ value, onChange, show, onToggle, placeholder, autoComplete }: {
  value: string; onChange: (value: string) => void; show: boolean; onToggle: () => void; placeholder: string; autoComplete: string;
}) {
  return (
    <span className="admin-pass">
      <input className="input" type={show ? 'text' : 'password'} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} autoComplete={autoComplete} maxLength={200} required />
      <button type="button" className="icon-btn admin-pass__toggle" onClick={onToggle} aria-label={show ? '隐藏密码' : '显示密码'} title={show ? '隐藏密码' : '显示密码'}>
        <Glyph name={show ? 'eye-off' : 'eye'} size={17} />
      </button>
    </span>
  );
}

type ConfirmKind = 'disable' | 'logout' | 'delete';
interface ConfirmAction { kind: ConfirmKind; user: AdminUser; }

export function AdminUsersPage() {
  const { user: me } = useAuth();
  const toast = useToast();

  const [data, setData] = useState<AdminUserListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [listLoading, setListLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  const [qInput, setQInput] = useState('');
  const [q, setQ] = useState('');
  const [role, setRole] = useState<AdminRoleFilter>('');
  const [status, setStatus] = useState<AdminStatusFilter>('');
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);

  const [actionBusy, setActionBusy] = useState<string | null>(null);

  // 创建账号
  const [createOpen, setCreateOpen] = useState(false);
  const [cUser, setCUser] = useState('');
  const [cPass, setCPass] = useState('');
  const [cShow, setCShow] = useState(false);
  const [cRole, setCRole] = useState<UserRole>('user');
  const [cTz, setCTz] = useState('Asia/Shanghai');
  const [cError, setCError] = useState<string | null>(null);
  const [cBusy, setCBusy] = useState(false);

  // 编辑账号
  const [editing, setEditing] = useState<AdminUser | null>(null);
  const [eUsername, setEUsername] = useState('');
  const [eTz, setETz] = useState('Asia/Shanghai');
  const [eRole, setERole] = useState<UserRole>('user');
  const [eError, setEError] = useState<string | null>(null);
  const [eBusy, setEBusy] = useState(false);

  // 重置密码
  const [pwTarget, setPwTarget] = useState<AdminUser | null>(null);
  const [pwPass, setPwPass] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwShow, setPwShow] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);
  const [pwBusy, setPwBusy] = useState(false);

  // 禁用 / 强制下线 / 删除确认
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [confirmInput, setConfirmInput] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setListLoading(true);
    api.adminListUsers({ q: q || undefined, role: role || undefined, status: status || undefined, page, limit })
      .then((res) => {
        if (cancelled) return;
        setData(res);
        setError(null);
        if (res.page > res.totalPages) setPage(res.totalPages);
      })
      .catch((e) => {
        if (cancelled) return;
        setError(errorMessage(e, '加载账号列表失败'));
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
        setListLoading(false);
      });
    return () => { cancelled = true; };
  }, [q, role, status, page, limit, tick]);

  function submitSearch(e: FormEvent) {
    e.preventDefault();
    setQ(qInput.trim());
    setPage(1);
  }

  function clearSearch() {
    setQInput('');
    if (q) setQ('');
    setPage(1);
  }

  function resetFilters() {
    setQInput(''); setQ(''); setRole(''); setStatus(''); setPage(1);
  }

  function openCreate() {
    setCUser(''); setCPass(''); setCShow(false); setCRole('user'); setCTz('Asia/Shanghai'); setCError(null);
    setCreateOpen(true);
  }

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (cBusy) return;
    const username = cUser.trim();
    if (username.length < 3 || username.length > 32) { setCError('用户名长度需为 3–32 个字符'); return; }
    if (!USERNAME_PATTERN.test(username)) { setCError('用户名只能包含字母、数字、下划线或中文'); return; }
    const pwErr = passwordError(cPass);
    if (pwErr) { setCError(pwErr); return; }
    setCBusy(true); setCError(null);
    try {
      const res = await api.adminCreateUser({ username, password: cPass, role: cRole, timezone: cTz });
      toast(`已创建账号「${res.user.username}」`, 'ok');
      setCreateOpen(false);
      setPage(1);
      reload();
    } catch (err) {
      const msg = errorMessage(err, '创建账号失败');
      setCError(msg); toast(msg, 'warn');
    } finally { setCBusy(false); }
  }

  function openEdit(u: AdminUser) {
    setEditing(u); setEUsername(u.username); setETz(u.timezone); setERole(u.role); setEError(null);
  }

  async function handleSaveEdit(e: FormEvent) {
    e.preventDefault();
    if (!editing || eBusy) return;
    const username = eUsername.trim();
    if (username.length < 3 || username.length > 32) { setEError('用户名长度需为 3–32 个字符'); return; }
    if (!USERNAME_PATTERN.test(username)) { setEError('用户名只能包含字母、数字、下划线或中文'); return; }
    const patch: AdminUserPatch = {};
    if (username !== editing.username) patch.username = username;
    if (eTz !== editing.timezone) patch.timezone = eTz;
    if (editing.id !== me?.id && eRole !== editing.role) patch.role = eRole;
    if (Object.keys(patch).length === 0) { setEditing(null); toast('没有需要保存的修改'); return; }
    setEBusy(true); setEError(null);
    try {
      await api.adminUpdateUser(editing.id, patch);
      toast(`账号「${username}」已更新`, 'ok');
      setEditing(null);
      reload();
    } catch (err) {
      const msg = errorMessage(err, '保存账号失败');
      setEError(msg); toast(msg, 'warn');
    } finally { setEBusy(false); }
  }

  function openResetPassword(u: AdminUser) {
    setPwTarget(u); setPwPass(''); setPwConfirm(''); setPwShow(false); setPwError(null);
  }

  async function handleResetPassword(e: FormEvent) {
    e.preventDefault();
    if (!pwTarget || pwBusy) return;
    const pwErr = passwordError(pwPass);
    if (pwErr) { setPwError(pwErr); return; }
    if (pwPass !== pwConfirm) { setPwError('两次输入的密码不一致'); return; }
    setPwBusy(true); setPwError(null);
    try {
      const res = await api.adminResetPassword(pwTarget.id, pwPass);
      const self = pwTarget.id === me?.id;
      toast(self
        ? '已重置自己的密码（保留当前登录会话）'
        : `已重置「${pwTarget.username}」的密码${res.revokedSessions > 0 ? `，撤销 ${res.revokedSessions} 个会话` : ''}`,
        'ok');
      setPwTarget(null);
      reload();
    } catch (err) {
      const msg = errorMessage(err, '重置密码失败');
      setPwError(msg); toast(msg, 'warn');
    } finally { setPwBusy(false); }
  }

  async function handleEnable(u: AdminUser) {
    if (actionBusy) return;
    setActionBusy(`enable-${u.id}`);
    try {
      await api.adminUpdateUser(u.id, { disabled: false });
      toast(`已启用账号「${u.username}」`, 'ok');
      reload();
    } catch (err) {
      toast(errorMessage(err, '启用账号失败'), 'warn');
    } finally { setActionBusy(null); }
  }

  function openConfirm(kind: ConfirmKind, u: AdminUser) {
    setConfirmAction({ kind, user: u }); setConfirmInput(''); setConfirmError(null);
  }

  async function handleConfirm() {
    const action = confirmAction;
    if (!action || confirmBusy) return;
    if (action.user.id === me?.id) { setConfirmError('不能对自己执行此操作'); return; }
    if (action.kind === 'delete' && confirmInput.trim() !== action.user.username) return;
    setConfirmBusy(true); setConfirmError(null);
    try {
      if (action.kind === 'disable') {
        await api.adminUpdateUser(action.user.id, { disabled: true });
        toast(`已禁用账号「${action.user.username}」，其登录会话已撤销`, 'ok');
      } else if (action.kind === 'logout') {
        const res = await api.adminLogoutUser(action.user.id);
        toast(`已强制「${action.user.username}」下线，撤销 ${res.revokedSessions} 个会话`, 'ok');
      } else {
        await api.adminDeleteUser(action.user.id);
        toast(`已删除账号「${action.user.username}」`, 'ok');
      }
      setConfirmAction(null);
      reload();
    } catch (err) {
      const msg = errorMessage(err, '操作失败，请稍后重试');
      setConfirmError(msg); toast(msg, 'warn');
    } finally { setConfirmBusy(false); }
  }

  const totalPages = data?.totalPages ?? 1;
  const deleteReady = confirmAction?.kind !== 'delete' || confirmInput.trim() === confirmAction?.user.username;
  const confirmTitle = confirmAction?.kind === 'disable' ? '禁用账号' : confirmAction?.kind === 'logout' ? '强制下线' : '删除账号';
  const confirmEyebrow = confirmAction?.kind === 'disable' ? '// DISABLE ACCOUNT' : confirmAction?.kind === 'logout' ? '// REVOKE SESSIONS' : '// DELETE ACCOUNT';

  return (
    <div className="admin-page">
      <header className="admin-heading">
        <div>
          <div className="eyebrow">// ACCOUNTS</div>
          <h1 className="admin-heading__title">账号管理</h1>
          <p className="admin-heading__desc">查看、创建、编辑、禁用或删除账号，并重置密码与强制下线。管理员账号受自我保护与“至少保留一个启用的管理员”保护。</p>
        </div>
        <div className="admin-heading__actions">
          <button type="button" className="btn btn--primary btn--sm" onClick={openCreate}><Glyph name="plus" size={15} /> 创建账号</button>
        </div>
      </header>

      {loading && !data && (
        <div className="page-loading" role="status">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <p>正在读取账号列表…</p>
        </div>
      )}

      {error && !data && (
        <div className="admin-empty" role="alert">
          <Glyph name="x" size={22} />
          <strong>账号列表加载失败</strong>
          <p>{error}</p>
          <button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 重试</button>
        </div>
      )}

      {data && (
        <>
          {error && <div className="callout callout--warn admin-inline-error" role="alert"><div><div className="eyebrow">// LOAD ERROR</div><p>{error}</p></div></div>}

          <section className="admin-summary" aria-label="账号统计">
            <div><span className="eyebrow">// TOTAL USERS</span><strong>{data.summary.totalUsers}</strong><span>全部账号</span></div>
            <div><span className="eyebrow">// ADMINS</span><strong>{data.summary.admins}</strong><span>管理员</span></div>
            <div><span className="eyebrow">// DISABLED</span><strong>{data.summary.disabledUsers}</strong><span>已禁用</span></div>
            <div className="admin-summary__filter"><span className="eyebrow">// FILTERED</span><strong>{data.total}</strong><span>当前筛选结果</span></div>
          </section>

          <form className="admin-toolbar" onSubmit={submitSearch}>
            <label className="admin-search">
              <Glyph name="search" size={17} />
              <span className="sr-only">搜索用户名</span>
              <input className="input" type="search" value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="搜索用户名（支持中文 / 字母 / 数字）" maxLength={80} />
            </label>
            <button type="submit" className="btn btn--primary btn--sm"><Glyph name="search" size={15} /> 搜索</button>
            {q && <button type="button" className="btn btn--ghost btn--sm" onClick={clearSearch}>清除搜索</button>}
          </form>

          <div className="admin-filters">
            <div className="admin-filter">
              <span id="admin-filter-role" className="eyebrow">// 角色</span>
              <SelectMenu value={role} options={ROLE_OPTIONS} onChange={(v) => { setRole(v as AdminRoleFilter); setPage(1); }} ariaLabelledBy="admin-filter-role" />
            </div>
            <div className="admin-filter">
              <span id="admin-filter-status" className="eyebrow">// 状态</span>
              <SelectMenu value={status} options={STATUS_OPTIONS} onChange={(v) => { setStatus(v as AdminStatusFilter); setPage(1); }} ariaLabelledBy="admin-filter-status" />
            </div>
            <div className="admin-filter admin-filter--limit">
              <span id="admin-filter-limit" className="eyebrow">// 每页</span>
              <SelectMenu value={String(limit)} options={LIMIT_OPTIONS} onChange={(v) => { setLimit(Number(v)); setPage(1); }} ariaLabelledBy="admin-filter-limit" />
            </div>
            <button type="button" className="btn btn--secondary btn--sm" disabled={listLoading} aria-busy={listLoading || undefined} onClick={reload}><Glyph name="refresh" size={15} /> {listLoading ? '刷新中…' : '刷新'}</button>
            {(q || role || status) && <button type="button" className="btn btn--ghost btn--sm" onClick={resetFilters}>重置筛选</button>}
          </div>

          {data.users.length === 0 ? (
            <div className="admin-empty">
              <Glyph name="users" size={22} />
              <strong>没有符合条件的账号</strong>
              <p>换一个搜索关键词，或调整角色 / 状态筛选。</p>
              <button type="button" className="btn btn--secondary btn--sm" onClick={resetFilters}>重置筛选</button>
            </div>
          ) : (
            <ul className="admin-users" aria-busy={listLoading || undefined}>
              {data.users.map((u) => {
                const isSelf = u.id === me?.id;
                const enabling = actionBusy === `enable-${u.id}`;
                return (
                  <li key={u.id} className={`admin-user${u.disabled ? ' is-disabled' : ''}${isSelf ? ' is-self' : ''}`}>
                    <div className="admin-user__main">
                      <div className="admin-user__head">
                        <strong className="admin-user__name">{u.username}</strong>
                        <span className="admin-user__id">#{u.id}</span>
                        <span className={`badge ${u.role === 'admin' ? 'badge--ok' : 'badge--quiet'}`}>{u.role === 'admin' ? '管理员' : '普通用户'}</span>
                        {u.disabled && <span className="badge badge--warn">已禁用</span>}
                        {isSelf && <span className="badge admin-badge-self">当前登录</span>}
                      </div>
                      <dl className="admin-user__facts">
                        <div><dt>时区</dt><dd>{u.timezone}</dd></div>
                        <div><dt>注册</dt><dd>{formatDateTime(u.createdAt)}</dd></div>
                        <div><dt>最后登录</dt><dd>{u.lastLoginAt ? formatDateTime(u.lastLoginAt) : '从未登录'}</dd></div>
                        {u.disabled && u.disabledAt && <div><dt>禁用时间</dt><dd>{formatDateTime(u.disabledAt)}</dd></div>}
                      </dl>
                      <div className="admin-user__learn" aria-label="学习概览">
                        <span>已背 <strong>{u.learnedCount}</strong></span>
                        <span>已认识 <strong>{u.knownCount}</strong></span>
                        <span>在学 <strong>{u.learningCount}</strong></span>
                        <span>学习会话 <strong>{u.studySessionCount}</strong></span>
                        <span>自建词库 <strong>{u.customBankCount}</strong></span>
                        <span>活跃会话 <strong>{u.activeSessionCount}</strong></span>
                      </div>
                    </div>
                    <div className="admin-user__actions">
                      <Link to={`/admin/users/${u.id}/progress`} className="btn btn--secondary btn--sm"><Glyph name="book" size={14} /> 进度管理</Link>
                      <button type="button" className="btn btn--secondary btn--sm" onClick={() => openEdit(u)}>编辑</button>
                      <button type="button" className="btn btn--secondary btn--sm" onClick={() => openResetPassword(u)}>重置密码</button>
                      {u.disabled ? (
                        <button type="button" className="btn btn--primary btn--sm" disabled={actionBusy !== null} aria-busy={enabling || undefined} onClick={() => void handleEnable(u)}>{enabling ? '启用中…' : '启用'}</button>
                      ) : (
                        <button type="button" className="btn btn--secondary btn--sm admin-btn-warn" disabled={isSelf || actionBusy !== null} title={isSelf ? '不能禁用当前登录的自己' : undefined} onClick={() => openConfirm('disable', u)}>禁用</button>
                      )}
                      <button type="button" className="btn btn--ghost btn--sm" disabled={isSelf} title={isSelf ? '不能强制自己下线' : undefined} onClick={() => openConfirm('logout', u)}>强制下线</button>
                      <button type="button" className="btn btn--ghost btn--sm admin-btn-danger" disabled={isSelf} title={isSelf ? '不能删除当前登录的自己' : undefined} onClick={() => openConfirm('delete', u)}><Glyph name="trash" size={14} /> 删除</button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="admin-pager">
            <span className="admin-pager__info">第 {data.page} / {totalPages} 页 · 共 {data.total} 个账号{listLoading ? ' · 刷新中…' : ''}</span>
            <div className="admin-pager__actions">
              <button type="button" className="btn btn--secondary btn--sm" disabled={data.page <= 1 || listLoading} onClick={() => setPage((p) => Math.max(1, p - 1))}><Glyph name="chevron-left" size={15} /> 上一页</button>
              <button type="button" className="btn btn--secondary btn--sm" disabled={data.page >= totalPages || listLoading} onClick={() => setPage((p) => Math.min(totalPages, p + 1))}>下一页 <Glyph name="chevron-right" size={15} /></button>
            </div>
          </div>
        </>
      )}

      {/* ---------- 创建账号 ---------- */}
      <Modal
        open={createOpen}
        title="创建账号"
        eyebrow="// CREATE USER"
        size="md"
        onClose={() => { if (!cBusy) setCreateOpen(false); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={cBusy} onClick={() => setCreateOpen(false)}>取消</button>
            <button type="submit" form="admin-create-user-form" className="btn btn--primary" disabled={cBusy} aria-busy={cBusy || undefined}>{cBusy ? '创建中…' : '创建账号'}</button>
          </>
        )}
      >
        <form id="admin-create-user-form" className="form" onSubmit={(e) => void handleCreate(e)}>
          <label className="field">
            <span className="field__label">用户名 <em>USERNAME</em></span>
            <input className="input" value={cUser} onChange={(e) => setCUser(e.target.value)} maxLength={32} placeholder="3–32 个字符；字母、数字、下划线或中文" autoComplete="off" required />
          </label>
          <label className="field">
            <span className="field__label">初始密码 <em>PASSWORD</em></span>
            <PasswordInput value={cPass} onChange={setCPass} show={cShow} onToggle={() => setCShow((v) => !v)} placeholder="至少 8 位" autoComplete="new-password" />
          </label>
          <div className="admin-form-grid">
            <div className="field">
              <span id="admin-create-role-label" className="field__label">角色 <em>ROLE</em></span>
              <SelectMenu value={cRole} options={ROLE_EDIT_OPTIONS} onChange={(v) => setCRole(v as UserRole)} ariaLabelledBy="admin-create-role-label" />
            </div>
            <div className="field">
              <span id="admin-create-tz-label" className="field__label">时区 <em>TIMEZONE</em></span>
              <SelectMenu value={cTz} options={timezoneOptions(cTz)} onChange={setCTz} ariaLabelledBy="admin-create-tz-label" />
            </div>
          </div>
          {cError && <p className="form__error" role="alert">{cError}</p>}
          <p className="field__hint">新账号会使用站点的默认主题；时区默认 {COMMON_TIMEZONES[0]}，可在创建后继续修改。</p>
        </form>
      </Modal>

      {/* ---------- 编辑账号 ---------- */}
      <Modal
        open={editing !== null}
        title="编辑账号"
        eyebrow="// EDIT USER"
        size="md"
        onClose={() => { if (!eBusy) setEditing(null); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={eBusy} onClick={() => setEditing(null)}>取消</button>
            <button type="submit" form="admin-edit-user-form" className="btn btn--primary" disabled={eBusy} aria-busy={eBusy || undefined}>{eBusy ? '保存中…' : '保存修改'}</button>
          </>
        )}
      >
        {editing && (
          <form id="admin-edit-user-form" className="form" onSubmit={(e) => void handleSaveEdit(e)}>
            <div className="admin-edit-who">
              <span className="eyebrow">// 正在编辑</span>
              <strong>{editing.username}</strong>
              <span className="admin-user__id">#{editing.id}</span>
              {editing.id === me?.id && <span className="badge admin-badge-self">当前登录</span>}
            </div>
            <label className="field">
              <span className="field__label">用户名 <em>USERNAME</em></span>
              <input className="input" value={eUsername} onChange={(e) => setEUsername(e.target.value)} maxLength={32} autoComplete="off" required />
              <span className="field__hint">3–32 个字符；只能包含字母、数字、下划线或中文。</span>
            </label>
            <div className="admin-form-grid">
              <div className="field">
                <span id="admin-edit-role-label" className="field__label">角色 <em>ROLE</em></span>
                <SelectMenu value={eRole} options={ROLE_EDIT_OPTIONS} onChange={(v) => setERole(v as UserRole)} disabled={editing.id === me?.id} ariaLabelledBy="admin-edit-role-label" />
                <span className="field__hint">{editing.id === me?.id ? '不能修改当前登录管理员自己的角色。' : '改为普通用户后，该账号将立即失去管理后台权限。'}</span>
              </div>
              <div className="field">
                <span id="admin-edit-tz-label" className="field__label">时区 <em>TIMEZONE</em></span>
                <SelectMenu value={eTz} options={timezoneOptions(editing.timezone)} onChange={setETz} ariaLabelledBy="admin-edit-tz-label" />
                <span className="field__hint">影响该账号的“今天”与抗遗忘排期。</span>
              </div>
            </div>
            {eError && <p className="form__error" role="alert">{eError}</p>}
          </form>
        )}
      </Modal>

      {/* ---------- 重置密码 ---------- */}
      <Modal
        open={pwTarget !== null}
        title="重置密码"
        eyebrow="// RESET PASSWORD"
        size="sm"
        onClose={() => { if (!pwBusy) setPwTarget(null); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={pwBusy} onClick={() => setPwTarget(null)}>取消</button>
            <button type="submit" form="admin-reset-password-form" className="btn btn--primary" disabled={pwBusy} aria-busy={pwBusy || undefined}>{pwBusy ? '重置中…' : '重置密码'}</button>
          </>
        )}
      >
        {pwTarget && (
          <form id="admin-reset-password-form" className="form" onSubmit={(e) => void handleResetPassword(e)}>
            <p>为账号「<strong>{pwTarget.username}</strong>」设置新密码。</p>
            <label className="field">
              <span className="field__label">新密码 <em>NEW PASSWORD</em></span>
              <PasswordInput value={pwPass} onChange={setPwPass} show={pwShow} onToggle={() => setPwShow((v) => !v)} placeholder="至少 8 位" autoComplete="new-password" />
            </label>
            <label className="field">
              <span className="field__label">确认新密码 <em>CONFIRM</em></span>
              <input className="input" type={pwShow ? 'text' : 'password'} value={pwConfirm} onChange={(e) => setPwConfirm(e.target.value)} placeholder="再输入一次" autoComplete="new-password" maxLength={200} required />
            </label>
            <p className="field__hint">{pwTarget.id === me?.id ? '重置自己的密码时会保留当前登录会话，其他设备上的会话会被撤销。' : '重置后该用户的所有登录会话都会被撤销，需要使用新密码重新登录。'}</p>
            {pwError && <p className="form__error" role="alert">{pwError}</p>}
          </form>
        )}
      </Modal>

      {/* ---------- 禁用 / 强制下线 / 删除确认 ---------- */}
      <Modal
        open={confirmAction !== null}
        title={confirmTitle}
        eyebrow={confirmEyebrow}
        size="sm"
        onClose={() => { if (!confirmBusy) setConfirmAction(null); }}
        footer={(
          <>
            <button type="button" className="btn btn--ghost" disabled={confirmBusy} onClick={() => setConfirmAction(null)}>取消</button>
            <button type="button" className={`btn btn--primary${confirmAction?.kind === 'delete' ? ' wb-btn-danger' : ''}`} disabled={confirmBusy || !deleteReady} aria-busy={confirmBusy || undefined} onClick={() => void handleConfirm()}>
              {confirmBusy ? '处理中…' : confirmAction?.kind === 'disable' ? '确认禁用' : confirmAction?.kind === 'logout' ? '确认强制下线' : '确认删除'}
            </button>
          </>
        )}
      >
        {confirmAction && (
          <div className="form">
            {confirmAction.kind === 'disable' && (
              <>
                <p>确定禁用账号「<strong>{confirmAction.user.username}</strong>」吗？</p>
                <p className="field__hint">禁用后该账号的全部登录会话会立即失效，且无法再登录；可以稍后重新启用。当前有 {confirmAction.user.activeSessionCount} 个活跃会话。</p>
              </>
            )}
            {confirmAction.kind === 'logout' && (
              <>
                <p>确定强制「<strong>{confirmAction.user.username}</strong>」下线吗？</p>
                <p className="field__hint">将撤销该账号的全部登录会话（当前 {confirmAction.user.activeSessionCount} 个活跃会话），用户需要重新登录。</p>
              </>
            )}
            {confirmAction.kind === 'delete' && (
              <>
                <p>确定删除账号「<strong>{confirmAction.user.username}</strong>」吗？</p>
                <div className="callout callout--warn admin-callout" role="note">
                  <div><div className="eyebrow">// IRREVERSIBLE</div><p>该账号的学习记录、词库、设置与登录会话会一并删除，且无法恢复。</p></div>
                </div>
                <label className="field">
                  <span className="field__label">输入用户名以确认 <em>TYPE TO CONFIRM</em></span>
                  <input className="input" value={confirmInput} onChange={(e) => setConfirmInput(e.target.value)} placeholder={confirmAction.user.username} autoComplete="off" spellCheck={false} aria-label="输入要删除的用户名以确认" />
                </label>
              </>
            )}
            {confirmError && <p className="form__error" role="alert">{confirmError}</p>}
          </div>
        )}
      </Modal>
    </div>
  );
}