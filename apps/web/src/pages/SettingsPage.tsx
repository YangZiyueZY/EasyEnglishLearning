import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { useToast } from '../components/Toast';
import { Glyph } from '../components/Glyph';
import { SelectMenu } from '../components/SelectMenu';
import type { Accent, AudioSourceChoice, Settings, SourceChoice, Theme } from '../api/types';

const AUDIO_SOURCES: Array<{ value: AudioSourceChoice; label: string; note: string }> = [
  { value: 'auto', label: '自动（推荐）', note: '优先使用词书朗读，失败时回退有道、百度、爱词霸' },
  { value: 'lxznjy', label: '词书朗读', note: '按单词拼接词书配套的 OSS 英文朗读音频（美音）' },
  { value: 'youdao', label: '有道', note: '有道发音' },
  { value: 'baidu', label: '百度', note: '百度发音' },
  { value: 'iciba', label: '爱词霸', note: '从爱词霸词条页解析音频' },
];

const EXPLAIN_SOURCES: Array<{ value: SourceChoice; label: string; note: string }> = [
  { value: 'auto', label: '自动（推荐）', note: '爱词霸 → 百度 → 有道，最后回退本地词库' },
  { value: 'iciba', label: '爱词霸', note: '从爱词霸词条页解析内容' },
  { value: 'baidu', label: '百度', note: '百度翻译' },
  { value: 'youdao', label: '有道', note: '有道词典' },
];

export function SettingsPage() {
  const { user, settings, updateSettings, logout } = useAuth();
  const { site } = useSite();
  const toast = useToast();
  const navigate = useNavigate();
  if (!user || !settings) return null;
  const aiImageEnabled = site?.features.aiImageRecognition !== false;

  async function save(patch: Partial<Settings>, okMessage = '设置已保存') {
    try { await updateSettings(patch); toast(okMessage, 'ok'); }
    catch (e) { toast(e instanceof Error ? e.message : '保存设置失败', 'warn'); }
  }

  async function handleLogout() {
    try { await logout(); navigate('/login', { replace: true }); }
    catch (e) { toast(e instanceof Error ? e.message : '退出失败', 'warn'); }
  }

  return (
    <div className="page page--settings">
      <header className="page-heading">
        <div>
          <div className="eyebrow">// SETTINGS</div>
          <h1 className="page-heading__title">设置</h1>
          <p className="page-heading__desc">发音、释义、口音与账号。修改后立即生效，并随账号同步。</p>
        </div>
      </header>

      <div className="settings-grid">
        <section className="panel settings-panel" aria-labelledby="set-sources">
          <header className="panel__head">
            <div><div className="eyebrow">// DATA SOURCES</div><h2 id="set-sources" className="panel__title">发音与释义数据源</h2></div>
          </header>
          <div className="form">
            <div className="field">
              <span id="settings-audio-source-label" className="field__label">发音数据源 <em>PRONUNCIATION</em></span>
              <SelectMenu
                id="settings-audio-source"
                ariaLabelledBy="settings-audio-source-label"
                value={settings.audioSource}
                options={AUDIO_SOURCES.map((s) => ({ value: s.value, label: s.label }))}
                onChange={(value) => void save({ audioSource: value as AudioSourceChoice })}
              />
              <span className="field__hint">{AUDIO_SOURCES.find((s) => s.value === settings.audioSource)?.note}</span>
            </div>
            <div className="field">
              <span id="settings-explain-source-label" className="field__label">释义数据源 <em>DEFINITION</em></span>
              <SelectMenu
                id="settings-explain-source"
                ariaLabelledBy="settings-explain-source-label"
                value={settings.explainSource}
                options={EXPLAIN_SOURCES.map((s) => ({ value: s.value, label: s.label }))}
                onChange={(value) => void save({ explainSource: value as SourceChoice })}
              />
              <span className="field__hint">{EXPLAIN_SOURCES.find((s) => s.value === settings.explainSource)?.note}</span>
            </div>
            <div className="field">
              <span id="settings-accent-label" className="field__label">发音口音 <em>ACCENT</em></span>
              <SelectMenu
                id="settings-accent"
                ariaLabelledBy="settings-accent-label"
                value={settings.accent}
                options={[{ value: 'us', label: '美音 / US' }, { value: 'uk', label: '英音 / UK' }]}
                onChange={(value) => void save({ accent: value as Accent })}
              />
              <span className="field__hint">部分站点不支持所选口音时，会使用它可用的口音或回退。</span>
            </div>
          </div>
          <div className="callout callout--info">
            <div className="eyebrow">// ABOUT THE SOURCES</div>
            <p>发音可使用词书配套英文音频，或回退到有道、百度、爱词霸；释义来自爱词霸、百度、有道。抓取在后端完成并缓存；站点不可用时自动回退，最终使用本地词库释义和浏览器 TTS。词书朗读仅提供英文单词音频，不包含中文释义朗读。AI 释义本期不接入。</p>
          </div>
          {aiImageEnabled ? (
            <>
              <div className="settings-panel__actions">
                <Link to="/wordbooks/ai" className="btn btn--secondary"><Glyph name="image" size={16} /> AI 识图设置</Link>
              </div>
              <p className="field__hint">AI 识图支持两条路径：填写完整的本地 AI 配置时优先由浏览器直连提供商，本地 Key 只保存在当前浏览器；未配置本地完整配置时，可使用管理员在后台配置的站点默认 AI，由本站服务端代理调用，管理员 Key 不会下发到浏览器。</p>
            </>
          ) : (
            <p className="field__hint">AI 识图功能已被站点管理员关闭，相关入口暂时不可用。</p>
          )}
        </section>

        <section className="panel settings-panel" aria-labelledby="set-appearance">
          <header className="panel__head">
            <div><div className="eyebrow">// APPEARANCE</div><h2 id="set-appearance" className="panel__title">外观</h2></div>
          </header>
          <div className="form">
            <div className="field">
              <span id="settings-theme-label" className="field__label">主题 <em>THEME</em></span>
              <SelectMenu
                id="settings-theme"
                ariaLabelledBy="settings-theme-label"
                value={settings.theme}
                options={[{ value: 'light', label: '浅色 · 纸面' }, { value: 'dark', label: '深色 · 夜读' }]}
                onChange={(value) => void save({ theme: value as Theme })}
              />
              <span className="field__hint">深色是同样完整的主题，不是简单反色；黄色只用于主要操作与当前位置。</span>
            </div>
          </div>
        </section>

        <section className="panel settings-panel" aria-labelledby="set-account">
          <header className="panel__head">
            <div><div className="eyebrow">// ACCOUNT</div><h2 id="set-account" className="panel__title">账号</h2></div>
          </header>
          <dl className="kv">
            <div><dt>用户名</dt><dd>{user.username}</dd></div>
            <div><dt>时区</dt><dd>{user.timezone}</dd></div>
            <div><dt>同步</dt><dd>已登录 · 多端共享学习记录</dd></div>
          </dl>
          <div className="settings-panel__actions">
            {user.role === 'admin' && (
              <Link to="/admin" className="btn btn--secondary"><Glyph name="shield" size={16} /> 管理后台</Link>
            )}
            <button type="button" className="btn btn--secondary" onClick={() => void handleLogout()}><Glyph name="arrow-right" size={16} /> 退出登录</button>
          </div>
        </section>
      </div>
    </div>
  );
}
