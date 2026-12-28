import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Glyph } from '../components/Glyph';
import { SelectMenu } from '../components/SelectMenu';
import { useToast } from '../components/Toast';
import { useSite } from '../site/SiteContext';
import {
  AI_CONFIG_STORAGE_KEY,
  PROVIDER_IDS,
  baseUrlProblem,
  blankProfile,
  clearAiConfig,
  createDefaultAiConfig,
  errorMessage,
  fetchModels,
  getActiveRuntime,
  getProviderDef,
  isAbortError,
  isProfileConfigured,
  loadSiteAiDefaults,
  normalizeBaseUrl,
  profileProblems,
  readAiConfig,
  resolveProfileModel,
  type SiteAiDefaults,
  writeAiConfig,
  type AiConfig,
  type AiProfile,
  type ProviderId,
} from '../ai';
import '../styles/ai.css';

interface FetchState {
  providerId: ProviderId | null;
  status: 'idle' | 'loading' | 'success' | 'error';
  error?: string;
  message?: string;
}

type SaveCheck = { ok: true; config: AiConfig } | { ok: false; message: string };

function buildWorking(saved: AiConfig): AiConfig {
  const profiles: Partial<Record<ProviderId, AiProfile>> = {};
  for (const id of PROVIDER_IDS) {
    const p = saved.profiles[id];
    if (!p) continue;
    const def = getProviderDef(id);
    const copy: AiProfile = {
      apiKey: p.apiKey ?? '',
      model: (p.model ?? '').trim() || def.defaultModel || '',
      models: p.models ? [...p.models] : [],
    };
    if (p.baseUrl) copy.baseUrl = p.baseUrl;
    if (p.modelsFetchedAt) copy.modelsFetchedAt = p.modelsFetchedAt;
    profiles[id] = copy;
  }
  const active = saved.activeProvider;
  const existingActive = profiles[active];
  if (!existingActive) {
    profiles[active] = blankProfile(active);
  } else if (!existingActive.model) {
    profiles[active] = { ...existingActive, model: getProviderDef(active).defaultModel || '' };
  }
  return { activeProvider: active, profiles };
}

function canonicalConfig(config: AiConfig): string {
  const profiles: Record<string, unknown> = {};
  for (const id of PROVIDER_IDS) {
    const isActive = id === config.activeProvider;
    const raw = config.profiles[id];
    if (!raw && !isActive) continue;
    const p = raw ?? blankProfile(id);
    const apiKey = (p.apiKey ?? '').trim();
    const baseUrl = normalizeBaseUrl(p.baseUrl) ?? '';
    const models = p.models ?? [];
    const modelsFetchedAt = p.modelsFetchedAt ?? '';
    const meaningful = isActive || !!apiKey || !!baseUrl || models.length > 0 || !!modelsFetchedAt;
    if (!meaningful) continue;
    profiles[id] = { apiKey, baseUrl, model: resolveProfileModel(id, p), models, modelsFetchedAt };
  }
  return JSON.stringify({ activeProvider: config.activeProvider, profiles });
}

function buildSaveConfig(working: AiConfig): SaveCheck {
  const profiles: Partial<Record<ProviderId, AiProfile>> = {};
  for (const id of PROVIDER_IDS) {
    const p = working.profiles[id];
    if (!p) continue;
    const def = getProviderDef(id);
    const isActive = id === working.activeProvider;
    const apiKey = (p.apiKey ?? '').trim();
    const baseUrl = normalizeBaseUrl(p.baseUrl);
    const model = resolveProfileModel(id, p);
    const models = p.models && p.models.length > 0 ? [...p.models] : undefined;
    const modelsFetchedAt = p.modelsFetchedAt && Number.isFinite(Date.parse(p.modelsFetchedAt)) ? p.modelsFetchedAt : undefined;
    const meaningful = isActive || !!apiKey || !!baseUrl || !!models || !!modelsFetchedAt;
    if (!meaningful) continue;
    if (baseUrl) {
      const issue = baseUrlProblem(baseUrl);
      if (issue) return { ok: false, message: def.name + '：' + issue + '。' };
    }
    const cleaned: AiProfile = { apiKey, model };
    if (baseUrl) cleaned.baseUrl = baseUrl;
    if (models) cleaned.models = models;
    if (modelsFetchedAt) cleaned.modelsFetchedAt = modelsFetchedAt;
    profiles[id] = cleaned;
  }

  const active = working.activeProvider;
  const def = getProviderDef(active);
  const activeProfile = profiles[active] ?? blankProfile(active);
  const problems = profileProblems(active, activeProfile);
  if (problems.length > 0) {
    return { ok: false, message: def.name + ' 配置不完整：' + problems.join('；') + '。' };
  }
  profiles[active] = activeProfile;
  return { ok: true, config: { activeProvider: active, profiles } };
}

function credentialSignature(providerId: ProviderId, profile: AiProfile): string {
  return providerId + '|' + (profile.apiKey ?? '').trim() + '|' + (normalizeBaseUrl(profile.baseUrl) ?? '');
}

function formatSavedAt(iso: string | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
}

export function AiSettingsPage() {
  const toast = useToast();
  const { site } = useSite();
  const aiImageEnabled = site?.features.aiImageRecognition !== false;
  const [saved, setSaved] = useState<AiConfig>(() => readAiConfig());
  const [working, setWorking] = useState<AiConfig>(() => buildWorking(readAiConfig()));
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [fetchState, setFetchState] = useState<FetchState>({ providerId: null, status: 'idle' });
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [siteDefaults, setSiteDefaults] = useState<SiteAiDefaults | null>(null);

  const workingRef = useRef(working);
  workingRef.current = working;
  const fetchAbortRef = useRef<AbortController | null>(null);
  const requestSeqRef = useRef(0);
  const attemptedRef = useRef<Set<string>>(new Set());

  const providerId = working.activeProvider;
  const def = getProviderDef(providerId);
  const profile = working.profiles[providerId] ?? blankProfile(providerId);
  const savedRuntime = useMemo(() => getActiveRuntime(saved), [saved]);
  const dirty = useMemo(() => canonicalConfig(working) !== canonicalConfig(saved), [working, saved]);

  const isFetching = fetchState.providerId === providerId && fetchState.status === 'loading';
  const fetchError = fetchState.providerId === providerId && fetchState.status === 'error'
    ? (fetchState.error ?? '拉取模型列表失败，请重试。')
    : null;
  const fetchMessage = fetchState.providerId === providerId && fetchState.status === 'success' ? fetchState.message : undefined;
  const profileModels = profile.models ?? [];
  const showCandidatesNote = providerId === 'qwen' || providerId === 'zhipu';

  function abortModelFetch(resetLoading: boolean): void {
    const controller = fetchAbortRef.current;
    if (controller) {
      controller.abort();
      fetchAbortRef.current = null;
    }
    requestSeqRef.current += 1;
    if (resetLoading) {
      setFetchState((prev) => (prev.status === 'loading' ? { providerId: null, status: 'idle' } : prev));
    }
  }

  async function runModelFetch(id: ProviderId, p: AiProfile): Promise<void> {
    const target = getProviderDef(id);
    const key = (p.apiKey ?? '').trim();
    const base = normalizeBaseUrl(p.baseUrl);
    if (!target.keyOptional && !key) {
      setFetchState({ providerId: id, status: 'error', error: '请先填写 ' + target.name + ' 的 API Key，再拉取模型列表。' });
      return;
    }
    if (target.requiresBaseUrl && !base) {
      setFetchState({ providerId: id, status: 'error', error: '请先填写 Base URL，再拉取模型列表。' });
      return;
    }
    if (base) {
      const issue = baseUrlProblem(base);
      if (issue) {
        setFetchState({ providerId: id, status: 'error', error: issue + '。' });
        return;
      }
    }

    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setFetchState({ providerId: id, status: 'loading' });

    try {
      const result = await fetchModels({ providerId: id, apiKey: key, baseUrl: base, signal: controller.signal });
      if (seq !== requestSeqRef.current) return;
      setWorking((prev) => {
        const current = prev.profiles[id] ?? blankProfile(id);
        return {
          ...prev,
          profiles: {
            ...prev.profiles,
            [id]: { ...current, models: result.models, modelsFetchedAt: result.fetchedAt },
          },
        };
      });
      setFetchState({
        providerId: id,
        status: 'success',
        message: result.models.length === 0 ? '接口返回了空模型列表，请手动输入模型名或选择内置候选。' : undefined,
      });
      setFormError(null);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      if (seq !== requestSeqRef.current) return;
      setFetchState({ providerId: id, status: 'error', error: errorMessage(err, '拉取模型列表失败，请重试。') });
    } finally {
      if (fetchAbortRef.current === controller) fetchAbortRef.current = null;
    }
  }

  function maybeAutoFetch(id: ProviderId, p: AiProfile): void {
    const target = getProviderDef(id);
    const key = (p.apiKey ?? '').trim();
    const base = normalizeBaseUrl(p.baseUrl) ?? '';
    if (!target.keyOptional && !key) return;
    if (target.requiresBaseUrl && !base) return;
    if ((p.models ?? []).length > 0) return;
    if (fetchAbortRef.current) return;
    const sig = credentialSignature(id, p);
    if (attemptedRef.current.has(sig)) return;
    attemptedRef.current.add(sig);
    void runModelFetch(id, p);
  }

  function updateProfile(id: ProviderId, patch: Partial<AiProfile>): void {
    setWorking((prev) => {
      const current = prev.profiles[id] ?? blankProfile(id);
      return { ...prev, profiles: { ...prev.profiles, [id]: { ...current, ...patch } } };
    });
    setFormError(null);
  }

  function resetFetchStatusForCurrent(): void {
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
      fetchAbortRef.current = null;
      requestSeqRef.current += 1;
    }
    setFetchState((prev) => (prev.providerId === providerId ? { providerId, status: 'idle' } : prev));
  }

  function handleApiKeyChange(value: string): void {
    resetFetchStatusForCurrent();
    updateProfile(providerId, { apiKey: value });
  }

  function handleBaseUrlChange(value: string): void {
    const previous = normalizeBaseUrl(profile.baseUrl) ?? '';
    const next = normalizeBaseUrl(value) ?? '';
    resetFetchStatusForCurrent();
    if (previous !== next) updateProfile(providerId, { baseUrl: value, models: [], modelsFetchedAt: undefined });
    else updateProfile(providerId, { baseUrl: value });
  }

  function handleCredentialBlur(): void {
    maybeAutoFetch(providerId, profile);
  }

  function handleSelectProvider(nextId: ProviderId): void {
    const current = workingRef.current;
    if (nextId === current.activeProvider) return;
    abortModelFetch(true);
    setShowKey(false);
    setFormError(null);
    setConfirmClear(false);
    const existing = current.profiles[nextId];
    const nextProfile: AiProfile = existing
      ? { ...existing, model: (existing.model ?? '').trim() || getProviderDef(nextId).defaultModel || '' }
      : blankProfile(nextId);
    setWorking({ activeProvider: nextId, profiles: { ...current.profiles, [nextId]: nextProfile } });
    setAdvancedOpen(!!normalizeBaseUrl(nextProfile.baseUrl));
    maybeAutoFetch(nextId, nextProfile);
  }

  function handleRefreshModels(): void {
    const latest = workingRef.current;
    const id = latest.activeProvider;
    const p = latest.profiles[id] ?? blankProfile(id);
    void runModelFetch(id, p);
  }

  function handleSave(): void {
    const result = buildSaveConfig(workingRef.current);
    if (!result.ok) {
      setFormError(result.message);
      return;
    }
    try {
      const savedConfig = writeAiConfig(result.config);
      setSaved(savedConfig);
      setWorking(buildWorking(savedConfig));
      setFormError(null);
      setConfirmClear(false);
      toast('AI 配置已保存到此浏览器', 'ok');
    } catch (err) {
      setFormError(errorMessage(err, '保存失败，请重试。'));
    }
  }

  function handleClear(): void {
    try {
      clearAiConfig();
    } catch (err) {
      setFormError(errorMessage(err, '清除失败，请重试。'));
      setConfirmClear(false);
      return;
    }
    abortModelFetch(true);
    attemptedRef.current.clear();
    const empty = createDefaultAiConfig();
    setSaved(empty);
    setWorking(buildWorking(empty));
    setFetchState({ providerId: null, status: 'idle' });
    setShowKey(false);
    setAdvancedOpen(false);
    setConfirmClear(false);
    setFormError(null);
    toast('已清除本地 AI 配置与 API Key', 'ok');
  }

  useEffect(() => {
    const initial = buildWorking(readAiConfig());
    const id = initial.activeProvider;
    const p = initial.profiles[id] ?? blankProfile(id);
    const sig = credentialSignature(id, p);
    maybeAutoFetch(id, p);
    return () => {
      const controller = fetchAbortRef.current;
      if (controller) {
        controller.abort();
        fetchAbortRef.current = null;
      }
      requestSeqRef.current += 1;
      attemptedRef.current.delete(sig);
    };
    // 页面首次挂载时尝试自动拉取一次模型列表；后续由切换 provider / 失焦 / 刷新按钮触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let active = true;
    void loadSiteAiDefaults().then((defaults) => { if (active) setSiteDefaults(defaults); });
    return () => { active = false; };
  }, []);

  const endpointMode = def.kind === 'openai'
    ? 'OpenAI 兼容（/models、/chat/completions）'
    : def.kind === 'anthropic'
      ? 'Anthropic Messages（/v1/models、/v1/messages）'
      : 'Gemini REST（/v1beta/models、:generateContent）';

  return (
    <div className="page ai-settings-page">
      <header className="page-heading">
        <div>
          <div className="eyebrow">// WORD LIBRARY / AI SETTINGS</div>
          <h1 className="page-heading__title">AI 设置</h1>
          <p className="page-heading__desc">这里保存你自己的本地 AI 配置，同一份配置同时用于 AI 识图与 AI 助学：完整时优先使用并由浏览器直接请求提供商；如果本地配置不完整或调用失败，两项功能都可使用管理员配置的站点默认 AI 兜底（由本站服务端代理，Key 不会下发到浏览器）。</p>
        </div>
        <div className="page-heading__actions">
          <Link to="/wordbooks" className="btn btn--ghost btn--sm">
            <Glyph name="arrow-left" size={16} /> 返回词库中心
          </Link>
        </div>
      </header>

      {!aiImageEnabled && (
        <div className="callout callout--warn admin-feature-notice" role="status">
          <div>
            <div className="eyebrow">// FEATURE DISABLED</div>
            <p>站点管理员已在后台关闭 AI 识图功能。你仍可查看、修改或清除保存在此浏览器的 AI 配置，AI 助学仍会使用这份本地配置；“图片识词”入口在主站中不可用，重新开启后即可继续使用。</p>
          </div>
        </div>
      )}

      {siteDefaults && (
        <div className={'callout ' + (siteDefaults.available ? 'callout--info' : 'callout--warn')} role="status">
          <div>
            <div className="eyebrow">// SITE DEFAULT AI</div>
            {siteDefaults.available && siteDefaults.providerId && siteDefaults.model ? (
              <>
                <p><strong>管理员已启用站点默认 AI：{getProviderDef(siteDefaults.providerId).name} · {siteDefaults.model}</strong>。本地配置完整时优先使用本地直连；本地配置不完整或调用失败时，AI 识图与 AI 助学会自动经本站服务端代理使用该默认配置，API Key 永不下发。</p>
                <p className="field__hint">下方保存你自己的完整本地配置即可覆盖站点默认；清除本地配置后会回退到管理员默认。</p>
              </>
            ) : (
              <p><strong>管理员默认 AI 当前不可用。</strong>AI 识图与 AI 助学都需要使用下方完整的本地配置；如果尚未配置，可填写并保存本地 AI 配置。</p>
            )}
          </div>
        </div>
      )}

      <div className="ai-settings-grid">
        <section className="panel ai-panel ai-form-panel" aria-labelledby="ai-provider-title">
          <header className="panel__head">
            <div>
              <div className="eyebrow">// PROVIDER &amp; KEY</div>
              <h2 id="ai-provider-title" className="panel__title">提供商与模型</h2>
            </div>
            {dirty && <span className="badge badge--warn">有未保存修改</span>}
          </header>

          <form className="form ai-form" onSubmit={(e) => { e.preventDefault(); handleSave(); }} noValidate>
            <div className="field" role="radiogroup" aria-labelledby="ai-provider-label">
              <span id="ai-provider-label" className="field__label">提供商 <em>PROVIDER</em></span>
              <div className="ai-provider-grid">
                {PROVIDER_IDS.map((id, index) => {
                  const item = getProviderDef(id);
                  const active = id === providerId;
                  const isCurrentSaved = id === saved.activeProvider;
                  const savedOk = isCurrentSaved ? savedRuntime.ready : isProfileConfigured(id, saved.profiles[id]);
                  const badgeText = isCurrentSaved
                    ? (savedOk ? '当前生效' : '当前 · 待配置')
                    : (savedOk ? '已保存' : '');
                  return (
                    <label key={id} className={'ai-provider' + (active ? ' is-active' : '')}>
                      <input
                        type="radio"
                        name="ai-provider"
                        value={id}
                        checked={active}
                        onChange={() => handleSelectProvider(id)}
                        className="sr-only"
                      />
                      <span className="ai-provider__index">{String(index + 1).padStart(2, '0')}</span>
                      <span className="ai-provider__body">
                        <span className="ai-provider__name">{item.name}</span>
                        <span className="ai-provider__latin">{item.latin}</span>
                      </span>
                      {badgeText && <span className="ai-provider__badge">{badgeText}</span>}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="ai-provider-note">
              <p>{def.note}</p>
              <p className="ai-provider-note__endpoint">
                默认接口：<code>{def.requiresBaseUrl ? '由填写的 Base URL 决定' : def.defaultBaseUrl}</code>
                {' · '}
                {endpointMode}
              </p>
            </div>

            <div className="field">
              <label className="field__label" htmlFor="ai-api-key">
                API Key <em>{def.keyOptional ? '可选 / OPTIONAL' : '必填 / REQUIRED'}</em>
              </label>
              <div className="ai-key-row">
                <input
                  id="ai-api-key"
                  className="input ai-key-input"
                  type={showKey ? 'text' : 'password'}
                  value={profile.apiKey}
                  placeholder={def.keyOptional ? '本机代理无需鉴权时可留空' : '粘贴 API Key（仅保存在此浏览器）'}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => handleApiKeyChange(e.target.value)}
                  onBlur={handleCredentialBlur}
                />
                <button
                  type="button"
                  className="ai-key-toggle"
                  onClick={() => setShowKey((value) => !value)}
                  aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                  aria-pressed={showKey}
                >
                  {showKey ? '隐藏' : '显示'}
                </button>
              </div>
              <span className="field__hint">
                {def.keyOptional
                  ? '自定义本机代理（如 Ollama）通常无需 Key；如 One-API 等代理启用了令牌鉴权则填写。'
                  : 'Key 只写入此浏览器 localStorage，不发送到易学英语服务端；请求时只放在请求头中。'}
              </span>
            </div>

            {def.requiresBaseUrl ? (
              <div className="field">
                <label className="field__label" htmlFor="ai-base-url">
                  Base URL <em>必填 / REQUIRED</em>
                </label>
                <input
                  id="ai-base-url"
                  className="input"
                  type="url"
                  inputMode="url"
                  value={profile.baseUrl ?? ''}
                  placeholder="http://localhost:3000/v1"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => handleBaseUrlChange(e.target.value)}
                  onBlur={handleCredentialBlur}
                />
                <span className="field__hint">
                  填写 OpenAI 兼容接口根地址，需允许浏览器跨域（CORS）。本机代理示例：One-API <code>http://localhost:3000/v1</code>、Ollama <code>http://localhost:11434/v1</code>。将请求 <code>{'<Base URL>'}/models</code> 与 <code>{'<Base URL>'}/chat/completions</code>。
                </span>
              </div>
            ) : (
              <details
                className="ai-advanced"
                open={advancedOpen}
                onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
              >
                <summary>高级：Base URL 覆盖（可选）</summary>
                <div className="ai-advanced__body">
                  <div className="field">
                    <label className="field__label" htmlFor="ai-base-url">
                      Base URL 覆盖 <em>OPTIONAL</em>
                    </label>
                    <input
                      id="ai-base-url"
                      className="input"
                      type="url"
                      inputMode="url"
                      value={profile.baseUrl ?? ''}
                      placeholder={def.defaultBaseUrl}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => handleBaseUrlChange(e.target.value)}
                      onBlur={handleCredentialBlur}
                    />
                    <span className="field__hint">
                      留空使用官方直连 <code>{def.defaultBaseUrl}</code>。若官方直连被浏览器 CORS 拦截，可改为本机代理 Base URL（如 One-API / Ollama）。
                    </span>
                  </div>
                </div>
              </details>
            )}

            <div className="field">
              <label className="field__label" htmlFor="ai-model">
                模型 <em>MODEL</em>
              </label>
              <div className="ai-model-row">
                <input
                  id="ai-model"
                  className="input"
                  type="text"
                  value={profile.model ?? ''}
                  placeholder={def.defaultModel || '手动输入模型名，例如 qwen2.5vl:7b'}
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => updateProfile(providerId, { model: e.target.value })}
                />
                <button
                  type="button"
                  className="btn btn--secondary ai-model-refresh"
                  onClick={handleRefreshModels}
                  disabled={isFetching}
                  aria-busy={isFetching}
                  aria-label="刷新模型列表"
                >
                  <Glyph name="refresh" size={15} /> {isFetching ? '拉取中…' : '刷新模型'}
                </button>
              </div>
              <span className="field__hint">
                可直接手动输入模型名，或从下方列表 / 内置候选中选择。
                {def.requiresBaseUrl ? '自定义接口必须填写模型名。' : ''}
              </span>
            </div>

            {isFetching && (
              <div className="ai-status" role="status" aria-live="polite">
                <span className="ai-loading__bar ai-loading__bar--inline" aria-hidden="true" />
                <span>正在从接口拉取模型列表…</span>
              </div>
            )}

            {fetchError && (
              <div className="ai-alert" role="alert">
                <div className="eyebrow">// MODEL LIST ERROR</div>
                <p>{fetchError}</p>
                <p className="ai-alert__hint">
                  可直接手动输入模型名，或选择下方内置候选；若该提供商不提供模型列表接口，拉取失败是正常现象。也可以点击“刷新模型”重试。
                </p>
              </div>
            )}

            {fetchMessage && (
              <div className="ai-status" role="status">
                <span>{fetchMessage}</span>
              </div>
            )}

            {profileModels.length > 0 && (
              <div className="field">
                <label className="field__label" htmlFor="ai-model-select">
                  从拉取的模型中选择 <em>{profileModels.length} MODELS</em>
                </label>
                <SelectMenu
                  id="ai-model-select"
                  ariaLabel="从拉取的模型中选择"
                  value={profileModels.includes(profile.model ?? '') ? (profile.model ?? '') : ''}
                  options={[
                    {
                      value: '',
                      label: profile.model && !profileModels.includes(profile.model)
                        ? '当前手动模型：' + profile.model
                        : '选择模型…',
                    },
                    ...profileModels.map((model) => ({ value: model, label: model })),
                  ]}
                  onChange={(value) => {
                    if (value) updateProfile(providerId, { model: value });
                  }}
                />
                {profile.modelsFetchedAt && (
                  <span className="field__hint">上次拉取：{formatSavedAt(profile.modelsFetchedAt)}</span>
                )}
              </div>
            )}

            {def.candidates.length > 0 && (
              <div className="ai-candidates" role="group" aria-label="内置候选模型">
                <span className="ai-candidates__label">
                  <span className="eyebrow">// 内置候选</span>
                  {showCandidatesNote && <span className="ai-candidates__note">模型列表不可用时可直接点选</span>}
                </span>
                <div className="ai-candidates__list">
                  {def.candidates.map((model) => {
                    const active = profile.model === model;
                    return (
                      <button
                        key={model}
                        type="button"
                        className={'ai-chip' + (active ? ' is-active' : '')}
                        aria-pressed={active}
                        onClick={() => updateProfile(providerId, { model })}
                      >
                        {model}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {formError && (
              <div className="ai-alert" role="alert">
                <div className="eyebrow">// 无法保存</div>
                <p>{formError}</p>
              </div>
            )}

            <div className="ai-actions">
              <button type="submit" className="btn btn--primary">
                <Glyph name="check" size={16} /> 保存配置
              </button>
              <button
                type="button"
                className="btn btn--secondary"
                onClick={() => { setConfirmClear(true); setFormError(null); }}
              >
                清除本地配置
              </button>
            </div>

            {confirmClear && (
              <div className="ai-confirm" role="alertdialog" aria-label="确认清除本地 AI 配置">
                <div className="eyebrow">// CONFIRM CLEAR</div>
                <p>
                  将删除此浏览器中保存的所有本地 AI 配置与 API Key（键名 <code>{AI_CONFIG_STORAGE_KEY}</code>），且不可恢复。清除后，如果管理员已启用站点默认 AI，AI 识图与 AI 助学都会改用管理员默认（经本站服务端代理）；否则需要重新填写本地配置。
                </p>
                <div className="ai-confirm__actions">
                  <button type="button" className="btn btn--primary btn--sm" onClick={handleClear}>确认清除</button>
                  <button type="button" className="btn btn--secondary btn--sm" onClick={() => setConfirmClear(false)}>取消</button>
                </div>
              </div>
            )}
          </form>
        </section>

        <aside className="ai-side" aria-label="AI 配置说明">
          <section className="panel ai-panel ai-side-panel" aria-labelledby="ai-local-title">
            <div className="ai-local">
              <div className="eyebrow">// LOCAL FIRST</div>
              <h2 id="ai-local-title" className="panel__title">本地配置优先</h2>
              <p>
                你的 API Key 与 AI 配置写入浏览器 <code>localStorage</code>（键名 <code>{AI_CONFIG_STORAGE_KEY}</code>），不会发送到易学英语服务端，也不会随账号同步。同一份配置同时用于 AI 识图与 AI 助学：本地配置完整时，浏览器会把图片与助学生成请求直接发给所选提供商的接口；图片不保存、不上传本项目服务器。
              </p>
              <p>
                本地配置不完整或调用失败时，识图与 AI 助学可改用管理员默认 AI（兜底）：请求会经本站服务器转发给管理员配置的提供商并由管理员 Key 调用；站点不保存图片。管理员默认 Key 永远不会发送到你的浏览器。
              </p>
              <p className="ai-local__warn">
                清除浏览器数据、更换设备或使用隐私模式后需要重新填写；共用设备上请注意保管 Key，使用完可点击“清除本地配置”。
              </p>
            </div>
          </section>

          <section className="panel ai-panel ai-side-panel" aria-labelledby="ai-current-title">
            <header className="panel__head">
              <div>
                <div className="eyebrow">// SAVED CONFIG</div>
                <h2 id="ai-current-title" className="panel__title">本地已保存配置</h2>
              </div>
            </header>
            <dl className="kv">
              <div><dt>提供商</dt><dd>{savedRuntime.def.name}</dd></div>
              <div><dt>模型</dt><dd>{savedRuntime.model || '未设置'}</dd></div>
              <div>
                <dt>Base URL</dt>
                <dd>{savedRuntime.profile?.baseUrl || (savedRuntime.def.requiresBaseUrl ? '未填写' : savedRuntime.def.defaultBaseUrl)}</dd>
              </div>
              <div>
                <dt>API Key</dt>
                <dd>{savedRuntime.def.keyOptional ? (savedRuntime.profile?.apiKey ? '已填写' : '未填写（可选）') : (savedRuntime.profile?.apiKey ? '已填写' : '未填写')}</dd>
              </div>
            </dl>
            {savedRuntime.ready ? (
              <div className="ai-ready" role="status">
                <Glyph name="check" size={15} /> 已就绪，AI 识图与 AI 助学可直接使用。
              </div>
            ) : (
              <div className="ai-alert" role="status">
                <div className="eyebrow">// 待补全</div>
                <ul className="ai-problem-list">
                  {savedRuntime.problems.map((problem) => <li key={problem}>{problem}</li>)}
                </ul>
                <p className="ai-alert__hint">左侧修改后请点击“保存配置”才会生效；AI 识图与 AI 助学只读取已保存的配置。</p>
              </div>
            )}
          </section>

          <section className="panel ai-panel ai-side-panel" aria-labelledby="ai-cors-title">
            <header className="panel__head">
              <div>
                <div className="eyebrow">// DIRECT &amp; CORS</div>
                <h2 id="ai-cors-title" className="panel__title">官方直连与 CORS</h2>
              </div>
            </header>
            <div className="ai-guide">
              <p>请求由浏览器直接发往所选提供商（Key 放在请求头）；不经过易学英语后端，也不会回落到本项目服务端。</p>
              <ol className="ai-guide__list">
                <li>优先使用支持浏览器直连的官方接口。</li>
                <li>若提示无法连接或 CORS：换用支持官方直连的提供商，或选择“自定义兼容接口”，把 Base URL 填为本机代理（如 localhost 的 One-API / Ollama）。</li>
                <li>本机代理需要允许跨域（CORS）并保持运行；本页不会替你启动或探测代理。</li>
              </ol>
              <p className="ai-guide__examples">
                本机代理 Base URL 示例：<code>http://localhost:3000/v1</code>（One-API）、<code>http://localhost:11434/v1</code>（Ollama）。
              </p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
