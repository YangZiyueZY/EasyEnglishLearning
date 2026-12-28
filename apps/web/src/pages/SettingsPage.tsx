import { useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { useSite } from '../site/SiteContext';
import { useToast } from '../components/Toast';
import { Glyph } from '../components/Glyph';
import { SelectMenu } from '../components/SelectMenu';
import type { Accent, AccentPalette, AudioSourceChoice, FontFormat, MotionLevel, Settings, SourceChoice, Theme, WordFontScale } from '../api/types';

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

const WORD_FONT_SCALE_OPTIONS: Array<{ value: WordFontScale; label: string; note: string }> = [
  { value: 'standard', label: '标准', note: '默认字号，适合多数屏幕' },
  { value: 'large', label: '大', note: '约放大 1.12 倍' },
  { value: 'xlarge', label: '特大', note: '约放大 1.25 倍' },
  { value: 'xxlarge', label: '超大', note: '约放大 1.4 倍，适合需要更大字体的场景' },
];

const FONT_EXTENSIONS: readonly FontFormat[] = ['ttf', 'otf', 'woff', 'woff2'];
const FONT_MAX_BYTES = 10 * 1024 * 1024;
const FONT_FORMAT_LABEL: Record<FontFormat, string> = { ttf: 'TTF', otf: 'OTF', woff: 'WOFF', woff2: 'WOFF2' };

/** Five accent palettes (reference colors); theme.css consumes the root data-palette attribute. */
const ACCENT_PALETTES: Array<{ value: AccentPalette; label: string; en: string; color: string; note: string }> = [
  { value: 'valley', label: '谷地黄', en: 'VALLEY', color: '#fff500', note: '默认配色 · 谷地黄' },
  { value: 'wuling', label: '武陵青', en: 'WULING', color: '#14d0d0', note: '武陵青' },
  { value: 'ember', label: '重燃赤', en: 'EMBER', color: '#ff3b2e', note: '重燃赤' },
  { value: 'abyss', label: '浸蓝', en: 'ABYSS', color: '#7d6fff', note: '浸蓝' },
  { value: 'foundation', label: '基石蓝', en: 'FOUNDATION', color: '#4b93ff', note: '基石蓝' },
];

const MOTION_OPTIONS: Array<{ value: MotionLevel; label: string; note: string }> = [
  { value: 'off', label: '关闭', note: '不使用非必要的过渡与动画' },
  { value: 'soft', label: '柔和', note: '更短、更轻的过渡' },
  { value: 'standard', label: '标准', note: '默认动效强度' },
  { value: 'lively', label: '轻快', note: '更明显、更有节奏的动效' },
];

interface PendingFont { file: File; fileName: string; format: FontFormat; sizeBytes: number; }

function fontExtensionOf(fileName: string): FontFormat | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  return (FONT_EXTENSIONS as readonly string[]).includes(ext) ? (ext as FontFormat) : null;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, '') + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function formatFontDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { hour12: false });
}

/** Read a picked font as raw base64 (the API stores the bytes; no data: URL prefix). */
function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取字体文件失败，请重试。'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const comma = raw.indexOf(',');
      resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
    };
    reader.readAsDataURL(file);
  });
}

export function SettingsPage() {
  const { user, settings, updateSettings, uploadFont, deleteFont, fontError, fontLoading, reloadFont, logout } = useAuth();
  const { site } = useSite();
  const toast = useToast();
  const navigate = useNavigate();
  const fontInputRef = useRef<HTMLInputElement>(null);
  const [fontBusy, setFontBusy] = useState(false);
  const [fontFieldError, setFontFieldError] = useState<string | null>(null);
  const [pendingFont, setPendingFont] = useState<PendingFont | null>(null);
  const [fontReading, setFontReading] = useState(false);
  const [fontConsent, setFontConsent] = useState(false);
  if (!user || !settings) return null;
  const aiImageEnabled = site?.features.aiImageRecognition !== false;
  const currentFont = settings.customFont;
  const selectedScale = WORD_FONT_SCALE_OPTIONS.find((s) => s.value === settings.wordFontScale) ?? WORD_FONT_SCALE_OPTIONS[0]!;
  const selectedMotion = MOTION_OPTIONS.find((m) => m.value === settings.motionLevel) ?? MOTION_OPTIONS[2]!;

  async function save(patch: Partial<Settings>, okMessage = '设置已保存') {
    try { await updateSettings(patch); toast(okMessage, 'ok'); }
    catch (e) { toast(e instanceof Error ? e.message : '保存设置失败', 'warn'); }
  }

  function handlePickFont(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = ''; // allow picking the same file again after cancelling
    if (!file) return;
    setFontFieldError(null);
    if (fontBusy) return;
    const format = fontExtensionOf(file.name);
    if (!format) {
      setPendingFont(null);
      setFontFieldError('仅支持 .ttf、.otf、.woff、.woff2 字体文件，请重新选择。');
      return;
    }
    if (file.size <= 0) {
      setPendingFont(null);
      setFontFieldError('字体文件为空，请重新选择。');
      return;
    }
    if (file.size > FONT_MAX_BYTES) {
      setPendingFont(null);
      setFontFieldError('字体文件超过 10 MB 上限（当前 ' + formatBytes(file.size) + '），请换用更小的字体文件。');
      return;
    }
    // 仅暂存 File 引用，选择阶段不生成长期常驻的 13MB Base64 字符串。
    setPendingFont({ file, fileName: file.name, format, sizeBytes: file.size });
  }

  async function handleUploadFont() {
    if (!pendingFont || !fontConsent || fontBusy) return;
    const replacing = !!currentFont;
    setFontBusy(true);
    setFontReading(true);
    setFontFieldError(null);
    try {
      const base64 = await readFileBase64(pendingFont.file);
      if (!base64) throw new Error('读取字体文件失败，请重试。');
      setFontReading(false);
      // 后端 PUT /api/settings/font 只接收 { fileName, dataBase64 } JSON；base64 仅在上传作用域内存活。
      await uploadFont(pendingFont.fileName, base64);
      setPendingFont(null);
      setFontConsent(false);
      toast(replacing ? '已替换账号字体并应用' : '账号字体已上传并应用', 'ok');
    } catch (e) {
      const message = e instanceof Error ? e.message : '字体上传失败，请重试。';
      setFontFieldError(message);
      toast(message, 'warn');
    } finally {
      setFontReading(false);
      setFontBusy(false);
    }
  }

  async function handleDeleteFont() {
    if (fontBusy) return;
    setFontBusy(true);
    setFontFieldError(null);
    try {
      await deleteFont();
      setPendingFont(null);
      setFontConsent(false);
      toast('已删除账号字体，恢复默认字体', 'ok');
    } catch (e) {
      const message = e instanceof Error ? e.message : '删除字体失败，请重试。';
      setFontFieldError(message);
      toast(message, 'warn');
    } finally {
      setFontBusy(false);
    }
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
          <p className="page-heading__desc">发音、释义、外观、字体与账号。修改后立即生效，并随账号同步。</p>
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
          <div className="settings-panel__actions">
            <Link to="/wordbooks/ai" className="btn btn--secondary"><Glyph name="image" size={16} /> AI 设置</Link>
          </div>
          <p className="field__hint">
            同一套本地 AI 配置同时用于 AI 识图与 AI 助学：填写完整时优先由浏览器直连提供商，本地 Key 只保存在当前浏览器；AI 助学在本地未配置或调用失败时，可使用管理员配置的站点默认 AI 兜底，由本站服务端代理调用，管理员 Key 不会下发到浏览器。
            {!aiImageEnabled ? ' AI 识图功能已关闭，但 AI 助学仍可使用本地配置与站点默认 AI。' : ''}
          </p>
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
              <span className="field__hint">深色是同样完整的主题，不是简单反色；强调色只用于主要操作与当前位置，可在下方切换配色。</span>
            </div>
            <div className="field">
              <span id="settings-palette-label" className="field__label">主题配色 <em>ACCENT PALETTE</em></span>
              <div className="settings-palette" role="group" aria-labelledby="settings-palette-label">
                {ACCENT_PALETTES.map((palette) => {
                  const active = settings.accentPalette === palette.value;
                  return (
                    <button
                      key={palette.value}
                      type="button"
                      className={'settings-palette__swatch' + (active ? ' is-active' : '')}
                      data-swatch={palette.value}
                      aria-pressed={active}
                      title={palette.note}
                      onClick={() => void save({ accentPalette: palette.value }, '主题配色已更新')}
                    >
                      <span className="settings-palette__chip" style={{ backgroundColor: palette.color }} aria-hidden="true" />
                      <span className="settings-palette__name">{palette.label}</span>
                      <span className="settings-palette__en" aria-hidden="true">{palette.en}</span>
                      {active && <span className="settings-palette__active" aria-hidden="true"><Glyph name="check" size={12} /></span>}
                    </button>
                  );
                })}
              </div>
              <span className="field__hint">谷地黄为默认配色；五种配色对应不同的强调色与选中态，深色主题下同样可用。</span>
            </div>
            <div className="field">
              <span id="settings-motion-label" className="field__label">动效强度 <em>MOTION</em></span>
              <SelectMenu
                id="settings-motion"
                ariaLabelledBy="settings-motion-label"
                value={settings.motionLevel}
                options={MOTION_OPTIONS.map((m) => ({ value: m.value, label: m.label }))}
                onChange={(value) => void save({ motionLevel: value as MotionLevel }, '动效强度已更新')}
              />
              <span className="field__hint">当前：{selectedMotion.label} · {selectedMotion.note}。关闭后不使用非必要的过渡与动画。</span>
            </div>
            <label className="checkbox settings-toggle">
              <input
                type="checkbox"
                checked={settings.contourEnabled}
                onChange={(event) => void save({ contourEnabled: event.target.checked }, event.target.checked ? '等高线背景已开启' : '等高线背景已关闭')}
              />
              <span className="settings-toggle__text">
                <span className="settings-toggle__label">等高线背景 <em>CONTOUR</em></span>
                <span className="settings-toggle__note">控制页面背景的等高线纹理；关闭后背景更安静，页面内容与配色不受影响。</span>
              </span>
            </label>
            <div className="field">
              <span id="settings-word-scale-label" className="field__label">单词字号 <em>WORD SIZE</em></span>
              <SelectMenu
                id="settings-word-scale"
                ariaLabelledBy="settings-word-scale-label"
                value={settings.wordFontScale}
                options={WORD_FONT_SCALE_OPTIONS.map((s) => ({ value: s.value, label: s.label }))}
                onChange={(value) => void save({ wordFontScale: value as WordFontScale }, '字号已更新')}
              />
              <span className="field__hint">当前：{selectedScale.label} · {selectedScale.note}。按档位放大单词卡、词典、速查与弹窗里的英文、音标和释义文字；不改变页面布局、导航与打印 PDF。</span>
            </div>
          </div>

          <div className="settings-font">
            <div className="settings-font__head">
              <div>
                <div className="eyebrow">// ACCOUNT FONT</div>
                <h3 className="settings-font__title">账号自定义字体</h3>
              </div>
              <span className={'badge ' + (fontError ? 'badge--warn' : 'badge--quiet')}>
                {fontError ? '加载失败 · 已回退默认' : currentFont ? '自定义字体' : '默认字体'}
              </span>
            </div>
            {currentFont ? (
              <dl className="kv kv--compact settings-font__meta">
                <div><dt>文件名</dt><dd>{currentFont.fileName}</dd></div>
                <div><dt>格式</dt><dd>{FONT_FORMAT_LABEL[currentFont.format] ?? String(currentFont.format).toUpperCase()}</dd></div>
                <div><dt>大小</dt><dd>{formatBytes(currentFont.sizeBytes)}</dd></div>
                <div><dt>更新时间</dt><dd>{formatFontDate(currentFont.updatedAt)}</dd></div>
              </dl>
            ) : (
              <p className="field__hint">尚未上传自定义字体，当前使用站点默认字体。上传后会保存到账号，登录任意设备都会自动加载。</p>
            )}
            {currentFont && fontLoading && <p className="field__hint settings-font__loading" role="status">正在加载自定义字体…</p>}
            {fontError && (
              <div className="callout callout--warn settings-font__error" role="alert">
                <div><strong>自定义字体未能应用，已回退到默认字体：</strong>{fontError}</div>
                <button type="button" className="btn btn--sm btn--secondary" onClick={() => reloadFont()}><Glyph name="refresh" size={15} /> 重试加载</button>
              </div>
            )}
            <div className="settings-font__actions">
              <input
                ref={fontInputRef}
                type="file"
                className="sr-only"
                tabIndex={-1}
                aria-label="选择自定义字体文件"
                accept=".ttf,.otf,.woff,.woff2,font/ttf,font/otf,font/woff,font/woff2"
                onChange={(event) => void handlePickFont(event)}
              />
              <button
                type="button"
                className="btn btn--secondary"
                disabled={fontBusy}
                onClick={() => { setFontFieldError(null); fontInputRef.current?.click(); }}
              >
                <Glyph name="upload" size={16} /> {currentFont ? '替换字体文件' : '选择字体文件'}
              </button>
              {currentFont && (
                <button type="button" className="btn btn--secondary settings-font__delete" disabled={fontBusy} onClick={() => void handleDeleteFont()}>
                  <Glyph name="trash" size={16} /> 删除字体并恢复默认
                </button>
              )}
            </div>
            <p className="field__hint">支持 .ttf / .otf / .woff / .woff2，单个文件不超过 10 MB；每个账号保存 1 个字体，上传新字体会替换旧字体。仅用于本账号的单词、音标、释义与速查显示，不影响界面其他文字和打印 PDF。</p>
            {pendingFont && (
              <div className="settings-font__pending">
                <div className="settings-font__pending-info">
                  <span className="eyebrow">// PENDING FONT</span>
                  <strong className="settings-font__pending-name">{pendingFont.fileName}</strong>
                  <span className="field__hint">{FONT_FORMAT_LABEL[pendingFont.format]} · {formatBytes(pendingFont.sizeBytes)} · 待上传</span>
                </div>
                <button type="button" className="btn btn--ghost btn--sm" disabled={fontBusy} onClick={() => { setPendingFont(null); setFontFieldError(null); }}>取消</button>
              </div>
            )}
            <label className="checkbox settings-font__consent">
              <input type="checkbox" checked={fontConsent} disabled={fontBusy} onChange={(event) => setFontConsent(event.target.checked)} />
              <span>我确认拥有该字体的使用授权，并同意将其保存到我的账号中，用于跨设备显示</span>
            </label>
            {pendingFont && (
              <div className="settings-font__actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={!fontConsent || fontBusy}
                  aria-busy={fontBusy || undefined}
                  onClick={() => void handleUploadFont()}
                >
                  {fontBusy ? (fontReading ? '正在读取字体…' : '正在上传并校验字体…') : currentFont ? '上传并替换' : '上传并启用'}
                </button>
              </div>
            )}
            {fontFieldError && <p className="form__error settings-font__field-error" role="alert">{fontFieldError}</p>}
          </div>

          <div className="settings-word-preview" aria-label="单词显示预览">
            <div className="eyebrow">// WORD PREVIEW</div>
            <div className="settings-word-preview__word">serendipity</div>
            <div className="settings-word-preview__phonetic">/ˌserənˈdɪpəti/</div>
            <div className="settings-word-preview__zh"><span className="word-card__pos">n.</span>意外发现珍奇事物的本领；机缘巧合</div>
            <p className="settings-word-preview__note">预览使用当前字号档位与账号字体；学习卡片、词典、速查与释义弹窗会同步生效，打印 PDF 不受影响。</p>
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
