import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Glyph } from './Glyph';
import { Modal } from './Modal';
import {
  MAX_EXTRACTED_WORDS,
  compressImageToJpeg,
  errorMessage,
  extractWordsWithConfig,
  extractWordsWithSiteAi,
  getActiveRuntime,
  getProviderDef,
  isAbortError,
  loadSiteAiDefaults,
  markExistingWords,
  readAiConfig,
  subscribeAiConfig,
  type ActiveRuntime,
  type ExtractedWords,
  type PreparedImage,
  type ProviderId,
  type SiteAiDefaults,
  type WordCandidate,
} from '../ai';
import '../styles/ai.css';

export interface ImageExtractDialogProps {
  open: boolean;
  onClose: () => void;
  onAddWords: (words: string[]) => Promise<void> | void;
  existingWords?: string[];
  /** 可选：当前词库 id，便于父页面透传；本组件不使用，也不直接调用任何项目 API。 */
  bankId?: string;
}

type Phase = 'idle' | 'compressing' | 'extracting' | 'done' | 'error';
/** local = 浏览器本地配置直连；site = 管理员默认配置（本站服务端代理，Key 永不下发）。 */
type ExtractSource = 'local' | 'site';

const EMPTY_EXISTING: readonly string[] = [];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 KB';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function ImagePreview({ image, previewUrl, onReplace, replaceDisabled, viaServer }: {
  image: PreparedImage;
  previewUrl?: string | null;
  onReplace?: () => void;
  replaceDisabled?: boolean;
  viaServer?: boolean;
}) {
  return (
    <div className="ai-preview">
      <img className="ai-preview__img" src={previewUrl ?? image.dataUrl} alt="待识别的图片预览" />
      <div className="ai-preview__meta">
        <div className="ai-preview__spec">
          <span>{image.width}×{image.height}</span>
          <span>JPEG</span>
          <span>{formatBytes(image.bytes)}</span>
          <span>原图 {formatBytes(image.originalBytes)}</span>
        </div>
        <p className="ai-preview__note">
          {viaServer
            ? '已在本机压缩；图片仅用于本次识别，会经本站服务端转发给管理员配置的 AI 提供商，不保存。'
            : '已在本机压缩；图片只存在于当前页面内存，关闭弹窗后即丢弃。'}
        </p>
        {onReplace && (
          <button type="button" className="btn btn--ghost btn--sm" onClick={onReplace} disabled={replaceDisabled}>
            <Glyph name="refresh" size={15} /> 换一张
          </button>
        )}
      </div>
    </div>
  );
}

function base64ToJpegBlob(base64: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: 'image/jpeg' });
}

export function ImageExtractDialog({ open, onClose, onAddWords, existingWords }: ImageExtractDialogProps) {
  const [runtime, setRuntime] = useState<ActiveRuntime | null>(() => (open ? getActiveRuntime(readAiConfig()) : null));
  /** null = 正在读取站点默认摘要；接口失败会得到 available=false 的摘要，不会影响本地路径。 */
  const [siteDefaults, setSiteDefaults] = useState<SiteAiDefaults | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [prepared, setPrepared] = useState<PreparedImage | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<ExtractedWords | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set<string>());
  const [dragging, setDragging] = useState(false);
  const [addBusy, setAddBusy] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [modelLabel, setModelLabel] = useState('');
  const [activeSource, setActiveSource] = useState<ExtractSource | null>(null);
  const [resultProviderId, setResultProviderId] = useState<ProviderId | null>(null);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const compressAbortRef = useRef<AbortController | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const requestSeqRef = useRef(0);
  const sessionRef = useRef(0);
  const busyAddRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const siteDefaultsRef = useRef<SiteAiDefaults | null>(siteDefaults);
  siteDefaultsRef.current = siteDefaults;

  const existingList = existingWords ?? EMPTY_EXISTING;
  const existingRef = useRef<readonly string[]>(existingList);
  existingRef.current = existingList;

  const clearPreview = useCallback(() => {
    const url = previewUrlRef.current;
    if (url) {
      previewUrlRef.current = null;
      try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    }
    setPreviewUrl(null);
  }, []);

  const showPrepared = useCallback((image: PreparedImage | null) => {
    clearPreview();
    setPrepared(image);
    if (!image) return;
    try {
      const url = URL.createObjectURL(base64ToJpegBlob(image.base64));
      previewUrlRef.current = url;
      setPreviewUrl(url);
    } catch {
      // 不支持 ObjectURL 时 ImagePreview 回退 dataUrl
      setPreviewUrl(null);
    }
  }, [clearPreview]);

  const resetState = useCallback(() => {
    sessionRef.current += 1;
    const compressController = compressAbortRef.current;
    if (compressController) {
      compressController.abort();
      compressAbortRef.current = null;
    }
    const controller = abortRef.current;
    if (controller) {
      controller.abort();
      abortRef.current = null;
    }
    requestSeqRef.current += 1;
    busyAddRef.current = false;
    setPhase('idle');
    showPrepared(null);
    setExtracted(null);
    setError(null);
    setSelected(new Set<string>());
    setDragging(false);
    setAddBusy(false);
    setAddError(null);
    setModelLabel('');
    setActiveSource(null);
    setResultProviderId(null);
  }, [showPrepared]);

  const handleClose = useCallback(() => {
    resetState();
    onCloseRef.current();
  }, [resetState]);

  // 打开时读取本地 AI 配置与管理员默认摘要，并订阅本地变化；关闭时清空图片与识别结果（图片不持久化）。
  useEffect(() => {
    if (!open) {
      resetState();
      setRuntime(null);
      setSiteDefaults(null);
      return;
    }
    resetState();
    setRuntime(getActiveRuntime(readAiConfig()));
    setSiteDefaults(null);
    let cancelled = false;
    void loadSiteAiDefaults().then((defaults) => {
      if (!cancelled) setSiteDefaults(defaults);
    });
    const unsubscribe = subscribeAiConfig(() => {
      setRuntime(getActiveRuntime(readAiConfig()));
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [open, resetState]);

  // 组件卸载时中止仍在进行的浏览器请求。
  useEffect(() => () => {
    compressAbortRef.current?.abort();
    compressAbortRef.current = null;
    if (previewUrlRef.current) {
      try { URL.revokeObjectURL(previewUrlRef.current); } catch { /* ignore */ }
      previewUrlRef.current = null;
    }
    const controller = abortRef.current;
    if (controller) {
      controller.abort();
      abortRef.current = null;
    }
    requestSeqRef.current += 1;
  }, []);

  const candidates = useMemo<WordCandidate[]>(
    () => (extracted ? markExistingWords(extracted.words, existingList) : []),
    [extracted, existingList],
  );

  const existsCount = candidates.filter((item) => item.exists).length;
  const selectableCount = candidates.length - existsCount;
  const siteAvailable = !!siteDefaults && siteDefaults.available && !!siteDefaults.providerId && !!siteDefaults.model;
  // 本地完整配置优先；否则才使用管理员默认（经本站服务端代理）。两者不静默互切。
  const decidedSource: ExtractSource | null = runtime?.ready ? 'local' : siteAvailable ? 'site' : null;
  const displaySource: ExtractSource | null = activeSource ?? decidedSource;
  const ready = decidedSource !== null;
  const hasMain = !!displaySource || prepared !== null;
  const readingSiteDefaults = !!runtime && !runtime.ready && siteDefaults === null;
  const providerName = displaySource === 'site'
    ? (resultProviderId
      ? getProviderDef(resultProviderId).name
      : siteDefaults?.providerId ? getProviderDef(siteDefaults.providerId).name : '管理员默认 AI')
    : runtime?.def.name ?? 'AI';
  const fallbackModel = displaySource === 'site' ? (siteDefaults?.model ?? '') : (runtime?.model ?? '');

  // 词库已有词变化时，把已变成“已存在”的词从勾选里移除。
  useEffect(() => {
    if (!extracted) return;
    const selectable = new Set(candidates.filter((item) => !item.exists).map((item) => item.word));
    setSelected((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const word of prev) {
        if (selectable.has(word)) next.add(word);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [candidates, extracted]);

  const runExtraction = useCallback(async (image: PreparedImage, source: ExtractSource, initialModel: string) => {
    const previous = abortRef.current;
    if (previous) previous.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    setActiveSource(source);
    setResultProviderId(null);
    setPhase('extracting');
    setError(null);
    setAddError(null);
    setExtracted(null);
    setSelected(new Set<string>());
    setModelLabel(initialModel);

    try {
      // 本地完整配置走浏览器直连；仅站点默认路径会请求 /api/ai/extract（Key 由服务端使用，不下发）。
      const result = source === 'site'
        ? await extractWordsWithSiteAi(image, controller.signal)
        : await extractWordsWithConfig(readAiConfig(), image, controller.signal);
      if (seq !== requestSeqRef.current) return;
      const nextExtracted: ExtractedWords = {
        words: result.words,
        rejected: result.rejected,
        truncated: result.truncated,
      };
      setExtracted(nextExtracted);
      setResultProviderId(result.providerId);
      setModelLabel(result.model);
      const initial = markExistingWords(result.words, existingRef.current);
      setSelected(new Set(initial.filter((item) => !item.exists).map((item) => item.word)));
      setPhase('done');
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      if (isAbortError(err) || controller.signal.aborted) return;
      setError(errorMessage(err, '识图失败，请重试。'));
      setPhase('error');
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }, []);

  const handleFile = useCallback(async (file: File | Blob) => {
    if (!open || busyAddRef.current) return;
    const currentRuntime = getActiveRuntime(readAiConfig());
    setRuntime(currentRuntime);
    const site = siteDefaultsRef.current;
    const siteReady = !!site && site.available && !!site.providerId && !!site.model;
    const source: ExtractSource | null = currentRuntime.ready ? 'local' : siteReady ? 'site' : null;
    if (!source) return;
    const initialModel = source === 'local' ? currentRuntime.model : (site?.model ?? '');

    const previous = abortRef.current;
    if (previous) previous.abort();
    abortRef.current = null;
    compressAbortRef.current?.abort();
    const compressController = new AbortController();
    compressAbortRef.current = compressController;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    setActiveSource(source);
    setResultProviderId(null);
    setPhase('compressing');
    showPrepared(null);
    setExtracted(null);
    setSelected(new Set<string>());
    setError(null);
    setAddError(null);
    setModelLabel(initialModel);

    try {
      const image = await compressImageToJpeg(file, { signal: compressController.signal });
      if (compressAbortRef.current === compressController) compressAbortRef.current = null;
      if (seq !== requestSeqRef.current || compressController.signal.aborted) return;
      showPrepared(image);
      await runExtraction(image, source, initialModel);
    } catch (err) {
      if (compressAbortRef.current === compressController) compressAbortRef.current = null;
      if (compressController.signal.aborted || isAbortError(err)) return;
      if (seq !== requestSeqRef.current) return;
      setError(errorMessage(err, '图片处理失败，请重试或换一张图片。'));
      setPhase('error');
    }
  }, [open, runExtraction, showPrepared]);

  function chooseAnother(): void {
    compressAbortRef.current?.abort();
    compressAbortRef.current = null;
    const controller = abortRef.current;
    if (controller) {
      controller.abort();
      abortRef.current = null;
    }
    requestSeqRef.current += 1;
    busyAddRef.current = false;
    const nextRuntime = getActiveRuntime(readAiConfig());
    const site = siteDefaultsRef.current;
    const siteReady = !!site && site.available && !!site.providerId && !!site.model;
    setPhase('idle');
    showPrepared(null);
    setExtracted(null);
    setError(null);
    setSelected(new Set<string>());
    setDragging(false);
    setAddBusy(false);
    setAddError(null);
    setActiveSource(null);
    setResultProviderId(null);
    setModelLabel(nextRuntime.ready ? nextRuntime.model : siteReady ? (site?.model ?? '') : '');
  }

  function handleRetry(): void {
    if (!prepared || busyAddRef.current) return;
    const currentRuntime = getActiveRuntime(readAiConfig());
    setRuntime(currentRuntime);
    const site = siteDefaultsRef.current;
    const siteReady = !!site && site.available && !!site.providerId && !!site.model;
    const source: ExtractSource | null = currentRuntime.ready ? 'local' : siteReady ? 'site' : null;
    if (!source) {
      const local = currentRuntime.problems.length > 0 ? '本地配置：' + currentRuntime.problems.join('；') + '。' : '本地配置尚未完整。';
      setError('AI 配置不完整：' + local + '站点默认 AI 也不可用。请前往 AI 配置补全本地配置，或联系管理员配置站点默认 AI。');
      setPhase('error');
      return;
    }
    const initialModel = source === 'local' ? currentRuntime.model : (site?.model ?? '');
    void runExtraction(prepared, source, initialModel);
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>): void {
    const input = event.currentTarget;
    const file = input.files && input.files[0];
    input.value = '';
    if (file) void handleFile(file);
  }

  function openCamera(): void {
    if (!ready || busyAddRef.current) return;
    cameraInputRef.current?.click();
  }

  function openFiles(): void {
    if (!ready || busyAddRef.current) return;
    fileInputRef.current?.click();
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    if (!ready || !event.dataTransfer) return;
    const types = event.dataTransfer.types;
    if (types && Array.from(types).indexOf('Files') === -1) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    setDragging(true);
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    const related = event.relatedTarget as Node | null;
    if (related && event.currentTarget.contains(related)) return;
    setDragging(false);
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setDragging(false);
    if (!ready || busyAddRef.current) return;
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const all = Array.from(files);
    const file = all.find((item) => !item.type || item.type.indexOf('image/') === 0) ?? all[0];
    if (file) void handleFile(file);
  }

  function toggleWord(word: string): void {
    if (busyAddRef.current) return;
    const item = candidates.find((candidate) => candidate.word === word);
    if (!item || item.exists) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(word)) next.delete(word);
      else next.add(word);
      return next;
    });
    setAddError(null);
  }

  function selectAllAvailable(): void {
    if (busyAddRef.current) return;
    setSelected(new Set(candidates.filter((item) => !item.exists).map((item) => item.word)));
    setAddError(null);
  }

  function clearSelection(): void {
    if (busyAddRef.current) return;
    setSelected(new Set<string>());
    setAddError(null);
  }

  async function handleConfirm(): Promise<void> {
    if (busyAddRef.current) return;
    const words = candidates.filter((item) => !item.exists && selected.has(item.word)).map((item) => item.word);
    if (words.length === 0) return;
    const session = sessionRef.current;
    busyAddRef.current = true;
    setAddBusy(true);
    setAddError(null);
    try {
      await onAddWords(words);
      busyAddRef.current = false;
      setAddBusy(false);
      if (session === sessionRef.current) handleClose();
    } catch (err) {
      busyAddRef.current = false;
      setAddBusy(false);
      setAddError(errorMessage(err, '加入词库失败，请重试。'));
    }
  }

  const viaSite = displaySource === 'site';
  let footer: ReactNode;
  if (hasMain) {
    if (phase === 'done') {
      footer = (
        <div className="ai-foot">
          <span className="ai-foot__hint">
            {addBusy ? '正在加入词库…' : '已选 ' + selected.size + ' 个' + (candidates.length > 0 ? ' / 可加入 ' + selectableCount + ' 个' : '')}
            {existsCount > 0 ? ' · 跳过已在词库 ' + existsCount + ' 个' : ''}
          </span>
          <div className="ai-foot__actions">
            <button type="button" className="btn btn--secondary" onClick={handleClose} disabled={addBusy}>取消</button>
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void handleConfirm()}
              disabled={addBusy || selected.size === 0}
              aria-busy={addBusy}
            >
              <Glyph name="check" size={16} /> {addBusy ? '正在加入…' : '加入词库（' + selected.size + '）'}
            </button>
          </div>
        </div>
      );
    } else {
      footer = (
        <div className="ai-foot">
          <span className="ai-foot__hint">
            {phase === 'idle'
              ? (viaSite ? '选择图片后才会经本站服务端请求 AI；图片与识别结果不保存。' : '选择图片后才会请求 AI；图片不保存。')
              : phase === 'compressing' || phase === 'extracting'
                ? (viaSite ? '正在经本站服务端代理请求管理员默认 AI；可随时取消。' : '正在使用所选提供商直接请求；可随时取消。')
                : '错误提示不会包含 API Key。'}
          </span>
          <div className="ai-foot__actions">
            <button type="button" className="btn btn--secondary" onClick={handleClose}>
              {phase === 'idle' ? '关闭' : '取消'}
            </button>
          </div>
        </div>
      );
    }
  }

  return (
    <Modal
      open={open}
      title="图片识词"
      eyebrow="// IMAGE EXTRACT"
      onClose={handleClose}
      footer={footer}
      size="lg"
    >
      <div className="ai-dialog">
        {!runtime && (
          <div className="ai-status" role="status">
            <span>正在读取本地 AI 配置…</span>
          </div>
        )}

        {readingSiteDefaults && !prepared && (
          <div className="ai-status" role="status">
            <span>正在读取站点默认 AI 配置…</span>
          </div>
        )}

        {runtime && !decidedSource && !prepared && siteDefaults !== null && (
          <div className="ai-config-missing">
            <div className="ai-alert" role="alert">
              <div className="eyebrow">// AI 配置未完成</div>
              <p>图片识词需要一份可用的 AI 配置：可在此浏览器填写本地 AI 配置（直接连接提供商），或联系管理员配置站点默认 AI（经本站服务端代理）。当前两者都不可用：</p>
              {runtime.problems.length > 0 && (
                <>
                  <p>本地配置还缺少：</p>
                  <ul className="ai-problem-list">
                    {runtime.problems.map((problem) => <li key={problem}>{problem}</li>)}
                  </ul>
                </>
              )}
              <p>站点默认 AI：未配置、未启用或读取失败。</p>
            </div>
            <div className="ai-config-missing__actions">
              <Link to="/wordbooks/ai" className="btn btn--primary" onClick={handleClose}>前往 AI 配置</Link>
              <button type="button" className="btn btn--secondary" onClick={handleClose}>关闭</button>
            </div>
            <p className="ai-dialog__footnote">本地配置只保存在此浏览器；站点默认 Key 由管理员在服务端保存，不会下发到浏览器。若已保存本地完整配置，将优先使用本地配置直连。</p>
          </div>
        )}

        {hasMain && displaySource && (
          <>
            <div className="ai-dialog__meta">
              <span className="eyebrow">// PROVIDER</span>
              <span className="ai-dialog__provider">{providerName} · {modelLabel || fallbackModel || '未设置模型'}</span>
              <span className={'ai-source-badge ai-source-badge--' + displaySource}>
                {viaSite ? '管理员默认配置 · 经本站服务端代理' : '本地配置 · 浏览器直连'}
              </span>
              <span className="ai-dialog__local">
                {viaSite
                  ? '图片会经本站服务端转发给管理员配置的 AI 提供商，仅用于本次识别，不保存。'
                  : '图片只在内存中处理，不保存、不上传本项目服务器。'}
              </span>
            </div>

            {phase === 'idle' && (
              <>
                <div
                  className={'ai-dropzone' + (dragging ? ' is-dragover' : '')}
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                >
                  <div className="eyebrow">// STEP 01 · 选择图片</div>
                  <strong className="ai-dropzone__title">拍一张单词页，或把图片拖到这里</strong>
                  <p className="ai-dropzone__hint">
                    {viaSite
                      ? `支持 JPG / PNG / WebP 等图片；会在本机压缩为长边不超过 1600px 的 JPEG，再经本站服务端转发给管理员配置的 ${providerName} 识别英文单词。`
                      : `支持 JPG / PNG / WebP 等图片；会在本机压缩为长边不超过 1600px 的 JPEG，再直接发给 ${providerName} 识别英文单词。`}
                  </p>
                  <div className="ai-dropzone__actions">
                    <button type="button" className="btn btn--primary" onClick={openCamera}>拍照</button>
                    <button type="button" className="btn btn--secondary" onClick={openFiles}>选择图片</button>
                  </div>
                  <p className="ai-dropzone__hint ai-dropzone__hint--small">
                    {viaSite ? '每次只处理一张图片；图片仅用于本次识别，经本站转发给 AI 提供商，不保存。' : '每次只处理一张图片；不会保存图片，也不会发给本项目后端。'}
                  </p>
                </div>
                <input
                  ref={cameraInputRef}
                  className="sr-only"
                  type="file"
                  accept="image/*"
                  capture="environment"
                  aria-label="拍照选择图片"
                  tabIndex={-1}
                  onChange={handleInputChange}
                  data-testid="ai-camera-input"
                />
                <input
                  ref={fileInputRef}
                  className="sr-only"
                  type="file"
                  accept="image/*"
                  aria-label="从文件或相册选择图片"
                  tabIndex={-1}
                  onChange={handleInputChange}
                  data-testid="ai-file-input"
                />
              </>
            )}

            {phase === 'compressing' && (
              <div className="ai-loading" role="status" aria-live="polite">
                <div className="ai-loading__bar" aria-hidden="true" />
                <div>
                  <strong>正在压缩图片…</strong>
                  <p>
                    {viaSite
                      ? '在本机调整为 JPEG 并控制体积（长边不超过 1600px）；压缩完成后会经本站服务端转发给管理员配置的 AI 提供商识别。'
                      : '在本机调整为 JPEG 并控制体积（长边不超过 1600px），图片不会离开浏览器内存。'}
                  </p>
                </div>
              </div>
            )}

            {phase === 'extracting' && prepared && (
              <>
                <ImagePreview image={prepared} previewUrl={previewUrl} viaServer={viaSite} />
                <div className="ai-loading" role="status" aria-live="polite">
                  <div className="ai-loading__bar" aria-hidden="true" />
                  <div>
                    <strong>正在识别图片中的英文单词…</strong>
                    <p>
                      {viaSite
                        ? `正在经本站服务端使用管理员默认 AI（${providerName} · 模型 ${modelLabel || fallbackModel || '未设置'}）识别图片并等待结果；图片仅用于本次识别，不保存。可点击“取消”中止等待。`
                        : `浏览器正在直接请求 ${providerName}（模型 ${modelLabel || fallbackModel}）并等待 JSON 结果；可点击“取消”中止。`}
                    </p>
                  </div>
                </div>
              </>
            )}

            {phase === 'error' && (
              <>
                {prepared && <ImagePreview image={prepared} previewUrl={previewUrl} viaServer={viaSite} />}
                <div className="ai-alert" role="alert">
                  <div className="eyebrow">// 识别出错</div>
                  <p>{error ?? '识图失败，请重试。'}</p>
                  <p className="ai-alert__hint">
                    {viaSite
                      ? '本次使用管理员默认配置（经本站服务端代理），失败时不会自动切换到本地配置。可重试或换一张图片；若持续失败，请联系管理员检查站点默认 AI 配置，或前往 AI 配置填写本地完整配置。'
                      : '本次使用浏览器本地配置直连，失败时不会自动切换到站点默认配置。如果多次出现无法连接或 CORS 错误：可换用支持官方直连的提供商，或到 AI 配置把 Base URL 改为本机代理（如 localhost 的 One-API / Ollama）。'}
                  </p>
                </div>
                <div className="ai-error-actions">
                  {prepared && (
                    <button type="button" className="btn btn--primary" onClick={handleRetry}>
                      <Glyph name="refresh" size={16} /> 重试识别
                    </button>
                  )}
                  <button type="button" className="btn btn--secondary" onClick={chooseAnother}>
                    {prepared ? '换一张图片' : '重新选择图片'}
                  </button>
                </div>
              </>
            )}

            {phase === 'done' && extracted && (
              <>
                {prepared && <ImagePreview image={prepared} previewUrl={previewUrl} onReplace={chooseAnother} replaceDisabled={addBusy} viaServer={viaSite} />}

                {candidates.length === 0 ? (
                  <div className="ai-empty" role="status">
                    <div className="eyebrow">// 没有可加入的单词</div>
                    <p>
                      没有从这张图片里识别到有效的英文单词。
                      {extracted.rejected.length > 0 ? '已过滤 ' + extracted.rejected.length + ' 个非单词内容（短语、中文、数字或标点）。' : ''}
                      可以换一张更清晰的图片，或重试识别。
                    </p>
                    <div className="ai-error-actions">
                      <button type="button" className="btn btn--primary" onClick={handleRetry}>
                        <Glyph name="refresh" size={16} /> 重新识别
                      </button>
                      <button type="button" className="btn btn--secondary" onClick={chooseAnother}>换一张图片</button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="ai-word-toolbar">
                      <div className="ai-word-toolbar__stats">
                        <strong>识别到 {candidates.length} 个英文单词</strong>
                        <span>
                          {existsCount > 0 ? '已在词库 ' + existsCount + ' 个（自动跳过）；' : ''}
                          {extracted.rejected.length > 0 ? '已过滤 ' + extracted.rejected.length + ' 个非单词内容；' : ''}
                          {extracted.truncated ? '超过 ' + MAX_EXTRACTED_WORDS + ' 个，仅保留前 ' + MAX_EXTRACTED_WORDS + ' 个；' : ''}
                          勾选要加入词库的单词。
                        </span>
                      </div>
                      <div className="ai-word-toolbar__actions">
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={selectAllAvailable}
                          disabled={addBusy || selectableCount === 0 || selected.size === selectableCount}
                        >
                          全选可加入
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          onClick={clearSelection}
                          disabled={addBusy || selected.size === 0}
                        >
                          取消全选
                        </button>
                      </div>
                    </div>

                    <ul className="ai-word-list" aria-label="识别到的英文单词">
                      {candidates.map((item) => {
                        const checked = !item.exists && selected.has(item.word);
                        return (
                          <li key={item.word}>
                            <label className={'ai-word-item' + (item.exists ? ' is-existing' : '') + (checked ? ' is-selected' : '')}>
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={item.exists || addBusy}
                                onChange={() => toggleWord(item.word)}
                                aria-label={item.word + (item.exists ? '（已在词库）' : '')}
                              />
                              <span className="ai-word-item__word">{item.word}</span>
                              {item.exists && <span className="ai-word-item__badge">已在词库</span>}
                            </label>
                          </li>
                        );
                      })}
                    </ul>

                    {addError && (
                      <div className="ai-alert" role="alert">
                        <div className="eyebrow">// 加入词库失败</div>
                        <p>{addError}</p>
                        <p className="ai-alert__hint">
                          {viaSite
                            ? '勾选仍保留，可修正后再次点击“加入词库”；图片已由本站服务端转发用于识别，不保存；识别结果不会上传到本项目服务器。'
                            : '勾选仍保留，可修正后再次点击“加入词库”；图片与识别结果不会上传到本项目服务器。'}
                        </p>
                      </div>
                    )}

                    <p className="ai-dialog__footnote">
                      确认后只把勾选的单词交给词库页面写入；已存在词库的单词不会重复提交。模型返回的候选共 {extracted.words.length} 个。
                    </p>
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
