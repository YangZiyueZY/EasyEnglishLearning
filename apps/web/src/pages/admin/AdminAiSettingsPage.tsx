import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client';
import type { AdminAiSettings, AdminAiSettingsPatch } from '../../api/types';
import { PROVIDER_IDS, baseUrlProblem, getProviderDef, normalizeBaseUrl, type ProviderId } from '../../ai';
import { Glyph } from '../../components/Glyph';
import { SelectMenu } from '../../components/SelectMenu';
import { useToast } from '../../components/Toast';
import { errorMessage, formatDateTime } from '../../components/wordbooks/utils';
import '../../styles/admin-ai.css';

interface FormState { enabled: boolean; providerId: ProviderId; baseUrl: string; model: string; apiKey: string; }

function toForm(saved: AdminAiSettings): FormState {
  return { enabled: saved.enabled, providerId: saved.providerId, baseUrl: saved.baseUrl, model: saved.model, apiKey: '' };
}

export function AdminAiSettingsPage() {
  const toast = useToast();
  const [saved, setSaved] = useState<AdminAiSettings | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.adminGetAiSettings().then((res) => {
      if (cancelled) return;
      setSaved(res.settings); setForm(toForm(res.settings)); setClearKey(false); setShowKey(false); setError(null); setSaveError(null);
    }).catch((e) => { if (!cancelled) setError(errorMessage(e, '加载默认 AI 配置失败')); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [tick]);

  const providerOptions = useMemo(() => PROVIDER_IDS.map((id) => ({ value: id, label: getProviderDef(id).name + ' · ' + id })), []);
  const def = form ? getProviderDef(form.providerId) : null;
  const normalizedBase = normalizeBaseUrl(form?.baseUrl) ?? '';
  const keyTyped = !!form?.apiKey.trim();
  const endpointChanged = !!saved && !!form && (form.providerId !== saved.providerId || normalizedBase !== (normalizeBaseUrl(saved.baseUrl) ?? ''));
  const dirty = !!saved && !!form && (form.enabled !== saved.enabled || form.providerId !== saved.providerId || normalizedBase !== (normalizeBaseUrl(saved.baseUrl) ?? '') || form.model.trim() !== saved.model || keyTyped || clearKey);

  function update<K extends keyof FormState>(key: K, value: FormState[K]): void {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    if (saveError) setSaveError(null);
  }

  function resetForm(): void {
    if (!saved) return;
    setForm(toForm(saved)); setClearKey(false); setShowKey(false); setSaveError(null);
  }

  function changeProvider(value: string): void {
    const next = value as ProviderId;
    const nextDef = getProviderDef(next);
    setForm((prev) => prev ? { ...prev, providerId: next, baseUrl: '', model: nextDef.defaultModel || '', apiKey: '', enabled: saved?.enabled ?? prev.enabled } : prev);
    setShowKey(false); setSaveError(null);
  }

  function requestClearKey(): void {
    setForm((prev) => prev ? { ...prev, apiKey: '', enabled: false } : prev);
    setClearKey(true); setShowKey(false); setSaveError(null);
  }

  async function handleSave(): Promise<void> {
    if (!form || !saved || saving) return;
    const model = form.model.trim();
    const baseUrl = normalizeBaseUrl(form.baseUrl) ?? '';
    if (form.providerId === 'custom' && !baseUrl) { setSaveError('自定义兼容接口必须填写 Base URL'); return; }
    if (baseUrl) { const issue = baseUrlProblem(baseUrl); if (issue) { setSaveError(issue); return; } }
    if (form.enabled && !model) { setSaveError('启用默认 AI 前必须填写模型名称'); return; }
    const apiKey = form.apiKey.trim();
    if (apiKey.length > 512) { setSaveError('API Key 最多 512 个字符'); return; }
    if (model.length > 200) { setSaveError('模型名称最多 200 个字符'); return; }
    const patch: AdminAiSettingsPatch = {};
    if (form.enabled !== saved.enabled) patch.enabled = form.enabled;
    if (form.providerId !== saved.providerId) patch.providerId = form.providerId;
    if (baseUrl !== (normalizeBaseUrl(saved.baseUrl) ?? '')) patch.baseUrl = baseUrl;
    if (model !== saved.model) patch.model = model;
    if (apiKey) patch.apiKey = apiKey;
    else if (clearKey) patch.clearApiKey = true;
    if (Object.keys(patch).length === 0) { setSaveError(null); toast('没有需要保存的修改'); return; }
    setSaving(true); setSaveError(null);
    try {
      const res = await api.adminUpdateAiSettings(patch);
      setSaved(res.settings); setForm(toForm(res.settings)); setClearKey(false); setShowKey(false);
      toast('默认 AI 配置已保存', 'ok');
    } catch (e) {
      const msg = errorMessage(e, '保存默认 AI 配置失败，请稍后重试');
      setSaveError(msg); toast(msg, 'warn');
    } finally { setSaving(false); }
  }

  return (
    <div className="admin-page admin-ai-page">
      <header className="admin-heading">
        <div>
          <div className="eyebrow">// DEFAULT AI GATEWAY</div>
          <h1 className="admin-heading__title">默认 AI 配置</h1>
          <p className="admin-heading__desc">配置全站默认识图所用的 AI API。Key 只保存在服务端且不会回显；用户本地 AI 配置完整时仍优先使用本地直连，否则可经本站服务端代理使用这里的默认配置。</p>
        </div>
        <div className="admin-heading__actions">
          <Link to="/admin/settings" className="btn btn--secondary btn--sm"><Glyph name="sliders" size={15} /> 网站功能开关</Link>
        </div>
      </header>

      {loading && !form && <div className="page-loading" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在读取默认 AI 配置…</p></div>}
      {error && !form && <div className="admin-empty" role="alert"><Glyph name="x" size={22} /><strong>默认 AI 配置加载失败</strong><p>{error}</p><button type="button" className="btn btn--primary btn--sm" onClick={reload}><Glyph name="refresh" size={15} /> 重试</button></div>}

      {form && saved && def && (
        <>
          <section className="admin-ai-status" aria-label="当前默认 AI 状态">
            <div><span className="eyebrow">// STATUS</span><strong>{saved.enabled ? '已启用' : '未启用'}</strong><span>管理员默认配置</span></div>
            <div><span className="eyebrow">// PROVIDER</span><strong>{getProviderDef(saved.providerId).name}</strong><span>{saved.model || '未设置模型'}</span></div>
            <div><span className="eyebrow">// API KEY</span><strong>{saved.hasApiKey ? '已配置' : '未配置'}</strong><span>只写不读，绝不下发</span></div>
            <div><span className="eyebrow">// UPDATED</span><strong>{formatDateTime(saved.updatedAt)}</strong><span>最近保存时间</span></div>
          </section>

          {saveError && <div className="callout callout--warn admin-inline-error admin-ai-error" role="alert"><div><div className="eyebrow">// SAVE FAILED</div><p>{saveError}</p></div></div>}

          <div className="admin-ai-grid">
            <section className="panel admin-panel" aria-labelledby="admin-ai-gateway-title">
              <header className="panel__head admin-panel__head"><div><div className="eyebrow">// GATEWAY</div><h2 id="admin-ai-gateway-title" className="panel__title">默认 AI 网关</h2></div></header>
              <div className="form">
                <label className="admin-toggle admin-ai-toggle">
                  <input type="checkbox" checked={form.enabled} onChange={(e) => update('enabled', e.target.checked)} disabled={saving} />
                  <span className="admin-toggle__text"><strong>启用站点默认 AI</strong><span>启用后，没有完整本地 AI 配置的登录用户可在 AI 识图与 AI 助学时由本站服务端使用此配置。停用会保留已保存的字段与 Key，但两项功能的站点兜底均不可用。AI 识图还需要「网站设置 → 功能开关 → AI 识图」保持开启；AI 助学兜底不受该开关影响。</span></span>
                </label>
                <div className="field">
                  <span id="admin-ai-provider-label" className="field__label">提供商 <em>PROVIDER</em></span>
                  <SelectMenu id="admin-ai-provider" value={form.providerId} options={providerOptions} onChange={changeProvider} disabled={saving} ariaLabelledBy="admin-ai-provider-label" />
                  <span className="field__hint">{def.note}</span>
                </div>
                <label className="field">
                  <span className="field__label">Base URL <em>{form.providerId === 'custom' ? 'REQUIRED' : 'OPTIONAL OVERRIDE'}</em></span>
                  <input className="input" value={form.baseUrl} onChange={(e) => update('baseUrl', e.target.value)} placeholder={form.providerId === 'custom' ? '例如：http://127.0.0.1:3000/v1' : def.defaultBaseUrl} maxLength={500} disabled={saving} spellCheck={false} autoComplete="off" />
                  <span className="field__hint">{form.providerId === 'custom' ? '自定义 OpenAI 兼容接口必填；要求 http:// 或 https://，不能带查询参数或 #。' : '留空使用官方默认地址 ' + def.defaultBaseUrl + '；修改地址会使旧 Key 失效，需要重新填写。'}</span>
                </label>
                <label className="field">
                  <span className="field__label">模型 <em>MODEL</em></span>
                  <input className="input" value={form.model} onChange={(e) => update('model', e.target.value)} placeholder={def.defaultModel || '例如：gpt-4o-mini'} maxLength={200} disabled={saving} spellCheck={false} autoComplete="off" />
                  {def.candidates.length > 0 && <span className="admin-ai-candidates"><span className="field__hint">候选：</span>{def.candidates.slice(0, 6).map((candidate) => <button key={candidate} type="button" className="admin-ai-chip" disabled={saving} onClick={() => update('model', candidate)}>{candidate}</button>)}</span>}
                  <span className="field__hint">模型名必须与提供商接口兼容；图片识词需要模型支持视觉/图片输入。</span>
                </label>
              </div>
            </section>

            <section className="panel admin-panel" aria-labelledby="admin-ai-key-title">
              <header className="panel__head admin-panel__head"><div><div className="eyebrow">// CREDENTIAL</div><h2 id="admin-ai-key-title" className="panel__title">API Key 管理</h2></div></header>
              <div className="form">
                <div className="callout callout--warn admin-callout admin-ai-warning" role="note"><div><div className="eyebrow">// SHARED QUOTA</div><p>启用后，所有登录用户都可能消耗此 Key 的额度。请仅使用可共享、有限额的 Key，并按需关闭公开注册。Key 永不返回给浏览器或管理员页面，只能替换或清除。</p></div></div>
                <div className="admin-ai-key-state">
                  <span className={'badge ' + (saved.hasApiKey ? 'badge--ok' : 'badge--quiet')}>{saved.hasApiKey ? '已有保存的 Key' : '尚未保存 Key'}</span>
                  {clearKey && <span className="badge badge--warn">保存后将清除现有 Key</span>}
                  {keyTyped && <span className="badge badge--warn">将替换为新 Key</span>}
                </div>
                <label className="field">
                  <span className="field__label">API Key <em>{saved.hasApiKey ? '已配置 · 留空保持不变' : form.providerId === 'custom' ? 'OPTIONAL FOR LOCAL PROXY' : 'REQUIRED TO ENABLE'}</em></span>
                  <span className="admin-pass">
                    <input className="input" type={showKey ? 'text' : 'password'} value={form.apiKey} onChange={(e) => { update('apiKey', e.target.value); if (clearKey) setClearKey(false); }} placeholder={saved.hasApiKey ? '已保存，留空保持不变；输入新值表示替换' : '请输入 API Key'} maxLength={512} disabled={saving} autoComplete="new-password" spellCheck={false} />
                    <button type="button" className="icon-btn admin-pass__toggle" onClick={() => setShowKey((v) => !v)} aria-label={showKey ? '隐藏 API Key' : '显示 API Key'} title={showKey ? '隐藏 API Key' : '显示 API Key'}><Glyph name={showKey ? 'eye-off' : 'eye'} size={17} /></button>
                  </span>
                  <span className="field__hint">保存后输入框立即清空；已保存的 Key 不会回填，也不会提供查看。{form.providerId === 'custom' ? ' 自定义本机代理可留空。' : ' 非自定义提供商必须配置 Key 才能启用。'}</span>
                </label>
                {saved.hasApiKey && !clearKey && <div><button type="button" className="btn btn--ghost btn--sm admin-btn-danger" disabled={saving} onClick={requestClearKey}><Glyph name="trash" size={14} /> 清除已保存的 Key</button></div>}
                {clearKey && <div><button type="button" className="btn btn--ghost btn--sm" disabled={saving} onClick={() => { setClearKey(false); if (saved.enabled) update('enabled', true); }}>撤销清除</button></div>}
                {(endpointChanged && saved.hasApiKey && !keyTyped && !clearKey) && <div className="callout callout--warn admin-callout" role="alert"><div><div className="eyebrow">// KEY WILL BE INVALIDATED</div><p>你修改了提供商或 Base URL，但没有填写新 Key。为避免把旧 Key 发往新地址，保存后旧 Key 会自动失效，需要重新填写 Key 才能再次启用。</p></div></div>}
                <p className="field__hint">配置只保存在服务端数据库，普通用户只能得到“是否可用、提供商名称、模型名”的摘要，不会收到 Key 或管理员自定义 Base URL。</p>
              </div>
            </section>
          </div>

          <div className="admin-savebar">
            <span className="admin-savebar__meta">
              {dirty ? <span className="badge badge--warn">有未保存的修改</span> : <span className="badge badge--quiet">当前配置已保存</span>}
              <span>上次保存：{formatDateTime(saved.updatedAt)}</span>
            </span>
            <div className="admin-savebar__actions">
              <button type="button" className="btn btn--ghost" disabled={!dirty || saving} onClick={resetForm}>重置为已保存值</button>
              <button type="button" className="btn btn--primary" disabled={!dirty || saving} aria-busy={saving || undefined} onClick={() => void handleSave()}>{saving ? '保存中…' : '保存修改'}</button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
