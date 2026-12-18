import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import type { AdminSiteSettings, AdminSiteSettingsPatch, Theme } from '../../api/types';
import { useSite } from '../../site/SiteContext';
import { Glyph } from '../../components/Glyph';
import { SelectMenu } from '../../components/SelectMenu';
import { useToast } from '../../components/Toast';
import { errorMessage, formatDateTime } from '../../components/wordbooks/utils';
import { isValidTimezone, timezoneOptions } from '../../admin/timezones';

type SettingsForm = Omit<AdminSiteSettings, 'updatedAt'>;

function toForm(settings: AdminSiteSettings): SettingsForm {
  return {
    siteName: settings.siteName,
    siteSubtitle: settings.siteSubtitle,
    announcement: settings.announcement,
    registrationEnabled: settings.registrationEnabled,
    inviteCode: settings.inviteCode,
    maintenanceMode: settings.maintenanceMode,
    defaultTheme: settings.defaultTheme,
    defaultTimezone: settings.defaultTimezone,
    customBanksEnabled: settings.customBanksEnabled,
    aiImageEnabled: settings.aiImageEnabled,
  };
}

const THEME_OPTIONS = [
  { value: 'light', label: '浅色 · 纸面' },
  { value: 'dark', label: '深色 · 夜读' },
];

export function AdminSettingsPage() {
  const toast = useToast();
  const { refresh: refreshSite } = useSite();
  const [saved, setSaved] = useState<AdminSiteSettings | null>(null);
  const [form, setForm] = useState<SettingsForm | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.adminGetSettings()
      .then((res) => {
        if (cancelled) return;
        setSaved(res.settings);
        setForm(toForm(res.settings));
        setError(null);
      })
      .catch((e) => { if (!cancelled) setError(errorMessage(e, '加载站点设置失败')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [tick]);

  function update<K extends keyof SettingsForm>(key: K, value: SettingsForm[K]) {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    if (saveError) setSaveError(null);
  }

  const keys: Array<keyof SettingsForm> = form ? (Object.keys(form) as Array<keyof SettingsForm>) : [];
  const dirty = !!form && !!saved && keys.some((key) => form[key] !== saved[key]);

  function resetForm() {
    if (!saved) return;
    setForm(toForm(saved));
    setSaveError(null);
  }

  async function handleSave() {
    if (!form || !saved || saving) return;
    const siteName = form.siteName.trim();
    if (siteName.length < 1 || siteName.length > 40) { setSaveError('站点名称需为 1–40 个字符'); return; }
    if (form.siteSubtitle.trim().length > 80) { setSaveError('站点副标题最多 80 个字符'); return; }
    if (form.announcement.trim().length > 1000) { setSaveError('公告最多 1000 个字符'); return; }
    if (form.inviteCode.trim().length > 64) { setSaveError('邀请码最多 64 个字符'); return; }
    if (!isValidTimezone(form.defaultTimezone)) { setSaveError('默认时区无效，请选择有效的 IANA 时区'); return; }
    const normalized: SettingsForm = {
      ...form,
      siteName,
      siteSubtitle: form.siteSubtitle.trim(),
      announcement: form.announcement.trim(),
      inviteCode: form.inviteCode.trim(),
    };
    const patch: AdminSiteSettingsPatch = {};
    for (const key of keys) {
      if (normalized[key] !== saved[key]) (patch as Record<string, unknown>)[key] = normalized[key];
    }
    if (Object.keys(patch).length === 0) { setSaveError(null); return; }
    setSaving(true);
    setSaveError(null);
    try {
      const res = await api.adminUpdateSettings(patch);
      setSaved(res.settings);
      setForm(toForm(res.settings));
      await refreshSite();
      toast('站点设置已保存', 'ok');
    } catch (e) {
      const msg = errorMessage(e, '保存站点设置失败，请稍后重试');
      setSaveError(msg);
      toast(msg, 'warn');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="admin-page">
      <header className="admin-heading">
        <div>
          <div className="eyebrow">// SITE SETTINGS</div>
          <h1 className="admin-heading__title">网站设置</h1>
          <p className="admin-heading__desc">站点名称与公告、注册与访问、默认值与功能开关。保存后立即生效；维护模式与关闭注册会影响所有访客，请谨慎操作。</p>
        </div>
        <div className="admin-heading__actions">
          <Link to="/learn" className="btn btn--secondary btn--sm"><Glyph name="arrow-right" size={15} /> 查看主站</Link>
        </div>
      </header>

      {loading && !form && (
        <div className="page-loading" role="status">
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
          <p>正在读取站点设置…</p>
        </div>
      )}

      {error && !form && (
        <div className="admin-empty" role="alert">
          <Glyph name="x" size={22} />
          <strong>站点设置加载失败</strong>
          <p>{error}</p>
          <button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 重试</button>
        </div>
      )}

      {form && saved && (
        <>
          {saveError && <div className="form__error admin-inline-error" role="alert"><Glyph name="x" size={16} /> {saveError}</div>}

          <div className="admin-settings-grid">
            <section className="panel admin-panel" aria-labelledby="site-info-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// SITE INFO</div><h2 id="site-info-title" className="panel__title">站点信息</h2></div>
              </header>
              <div className="form">
                <label className="field">
                  <span className="field__label">站点名称 <em>SITE NAME</em></span>
                  <input className="input" value={form.siteName} onChange={(e) => update('siteName', e.target.value)} maxLength={40} disabled={saving} placeholder="例如：易学英语" required />
                  <span className="field__hint">{form.siteName.trim().length} / 40 个字符 · 显示在登录页、主站顶栏与维护页。</span>
                </label>
                <label className="field">
                  <span className="field__label">副标题 <em>SUBTITLE</em></span>
                  <input className="input" value={form.siteSubtitle} onChange={(e) => update('siteSubtitle', e.target.value)} maxLength={80} disabled={saving} placeholder="例如：单词背诵系统" />
                  <span className="field__hint">{form.siteSubtitle.trim().length} / 80 个字符 · 出现在浏览器标题与登录页品牌区。</span>
                </label>
                <label className="field">
                  <span className="field__label">站点公告 <em>ANNOUNCEMENT</em></span>
                  <textarea className="input admin-textarea" value={form.announcement} onChange={(e) => update('announcement', e.target.value)} maxLength={1000} disabled={saving} placeholder="留空则不显示公告。支持换行。" />
                  <span className="field__hint">{form.announcement.length} / 1000 个字符 · 非空时显示在登录页与主站顶部；维护模式下也会显示在维护页。</span>
                </label>
              </div>
            </section>

            <section className="panel admin-panel" aria-labelledby="site-access-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// REGISTRATION &amp; ACCESS</div><h2 id="site-access-title" className="panel__title">注册与访问</h2></div>
              </header>
              <div className="form">
                <label className="admin-toggle">
                  <input type="checkbox" checked={form.registrationEnabled} onChange={(e) => update('registrationEnabled', e.target.checked)} disabled={saving} />
                  <span className="admin-toggle__text">
                    <strong>开放注册</strong>
                    <span>关闭后，新访客在登录页看不到注册入口，注册接口也会被拒绝；已有账号仍可正常登录。</span>
                  </span>
                </label>
                <label className="field">
                  <span className="field__label">邀请码 <em>INVITE CODE · 可选</em></span>
                  <input className="input" value={form.inviteCode} onChange={(e) => update('inviteCode', e.target.value)} maxLength={64} disabled={saving} placeholder="留空表示注册不需要邀请码" autoComplete="off" />
                  <span className="field__hint">填写后，登录页注册表单会显示“邀请码（必填）”，注册时必须与这里完全一致。</span>
                </label>
                <label className="admin-toggle admin-toggle--danger">
                  <input type="checkbox" checked={form.maintenanceMode} onChange={(e) => update('maintenanceMode', e.target.checked)} disabled={saving} />
                  <span className="admin-toggle__text">
                    <strong>维护模式</strong>
                    <span>开启后，普通用户与未登录访客访问主站只会看到维护页，相关接口返回 503；管理员仍可正常使用主站与管理后台。</span>
                  </span>
                </label>
                <div className="callout callout--warn admin-callout" role="note">
                  <div>
                    <div className="eyebrow">// CAUTION</div>
                    <p>维护模式与关闭注册属于高风险操作：保存后立即对全站生效。维护期间 /admin 与 /admin/login 仍可访问；维护结束后请及时关闭维护模式。</p>
                  </div>
                </div>
              </div>
            </section>

            <section className="panel admin-panel" aria-labelledby="site-defaults-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// DEFAULTS</div><h2 id="site-defaults-title" className="panel__title">默认设置</h2></div>
              </header>
              <div className="form">
                <div className="field">
                  <span id="admin-default-theme-label" className="field__label">新用户默认主题 <em>DEFAULT THEME</em></span>
                  <SelectMenu value={form.defaultTheme} options={THEME_OPTIONS} onChange={(v) => update('defaultTheme', v as Theme)} disabled={saving} ariaLabelledBy="admin-default-theme-label" />
                  <span className="field__hint">只影响之后新注册用户的初始主题；已有用户的主题不会被修改。</span>
                </div>
                <div className="field">
                  <span id="admin-default-tz-label" className="field__label">新用户默认时区 <em>DEFAULT TIMEZONE</em></span>
                  <SelectMenu value={form.defaultTimezone} options={timezoneOptions(form.defaultTimezone)} onChange={(v) => update('defaultTimezone', v)} disabled={saving} ariaLabelledBy="admin-default-tz-label" />
                  <span className="field__hint">新注册用户与后台新建账号默认使用该时区；需为有效的 IANA 时区名（如 Asia/Shanghai）。</span>
                </div>
              </div>
            </section>

            <section className="panel admin-panel" aria-labelledby="site-features-title">
              <header className="panel__head admin-panel__head">
                <div><div className="eyebrow">// FEATURES</div><h2 id="site-features-title" className="panel__title">功能开关</h2></div>
              </header>
              <div className="form">
                <label className="admin-toggle">
                  <input type="checkbox" checked={form.customBanksEnabled} onChange={(e) => update('customBanksEnabled', e.target.checked)} disabled={saving} />
                  <span className="admin-toggle__text">
                    <strong>自建词库</strong>
                    <span>关闭后，词库中心隐藏新建词库与自建词库操作并显示关闭说明；自建词库页面显示“功能已关闭”；后端同时拒绝对应接口。已有数据保留。</span>
                  </span>
                </label>
                <label className="admin-toggle">
                  <input type="checkbox" checked={form.aiImageEnabled} onChange={(e) => update('aiImageEnabled', e.target.checked)} disabled={saving} />
                  <span className="admin-toggle__text">
                    <strong>AI 识图</strong>
                    <span>关闭后，主站隐藏 AI 识图入口并提示功能关闭；浏览器本地已有的 AI 配置不会被删除，重新开启后即可继续使用。</span>
                  </span>
                </label>
              </div>
            </section>
          </div>

          <div className="admin-savebar">
            <span className="admin-savebar__meta">
              {dirty ? <span className="badge badge--warn">有未保存的修改</span> : <span className="badge badge--quiet">当前设置已保存</span>}
              <span>上次保存：{formatDateTime(saved.updatedAt)}</span>
            </span>
            <div className="admin-savebar__actions">
              <button type="button" className="btn btn--ghost" disabled={!dirty || saving} onClick={resetForm}>重置为已保存值</button>
              <button type="button" className="btn btn--primary" disabled={!dirty || saving} aria-busy={saving || undefined} onClick={() => void handleSave()}>
                {saving ? '保存中…' : '保存修改'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}