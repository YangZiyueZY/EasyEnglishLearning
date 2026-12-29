import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { api, ApiError } from '../api/client';
import type { Accent, PrintData, PrintWord } from '../api/types';
import { useToast } from '../components/Toast';
import { Glyph } from '../components/Glyph';
import { DatePicker } from '../components/DatePicker';

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const SHEET_WIDTH = 793.7;   // 210mm @ 96dpi
const SHEET_HEIGHT = 1122.52; // 297mm @ 96dpi
const WORDS_PER_GROUP = 5;
const GROUPS_PER_ROW = 2;
const GROUP_ROWS_PER_PAGE = 8;
const GROUPS_PER_PAGE = GROUPS_PER_ROW * GROUP_ROWS_PER_PAGE; // 16 groups per page
const WORDS_PER_PAGE = WORDS_PER_GROUP * GROUPS_PER_PAGE; // 80 words per page

/** Accent options in display order; UK is the default and listed first. */
const ACCENT_OPTIONS: Array<{ value: Accent; label: string; en: string }> = [
  { value: 'uk', label: '英音', en: 'UK' },
  { value: 'us', label: '美音', en: 'US' },
];

function normalizeAccent(value: string | null): Accent {
  return value === 'us' ? 'us' : 'uk';
}

/**
 * Same IPA text as the backend PDF: only the chosen accent (UK by default),
 * falling back to the other one and labelling the accent actually shown.
 */
function formatIpa(w: PrintWord, includeIpa: boolean, accent: Accent): string {
  if (!includeIpa) return '';
  const wrap = (v: string) => (v.startsWith('/') && v.endsWith('/') && v.length > 1 ? v : '/' + v + '/');
  const clean = (v: string | null) => (v ?? '').replace(/\s+/g, ' ').trim();
  const us = clean(w.phoneticUs);
  const uk = clean(w.phoneticUk);
  if (accent === 'us') {
    if (us) return 'US ' + wrap(us);
    if (uk) return 'UK ' + wrap(uk);
    return '';
  }
  if (uk) return 'UK ' + wrap(uk);
  if (us) return 'US ' + wrap(us);
  return '';
}

function PrintSheet({ bankTitle, date, includeIpa, accent, groups, page, pageCount }: {
  bankTitle: string; date: string; includeIpa: boolean; accent: Accent; groups: PrintWord[][]; page: number; pageCount: number;
}) {
  return (
    <article className="print-sheet" aria-label={'打印预览：第 ' + (page + 1) + ' 页'}>
      <header className="print-sheet__head">
        <div>
          <div className="print-sheet__eyebrow">EASILY ENGLISH / WORD LIST</div>
          <h2>{bankTitle}</h2>
        </div>
        <div className="print-sheet__meta">
          <span>{date}</span>
          <span>{includeIpa ? '含音标 · ' + (accent === 'us' ? '美音' : '英音') : '不含音标'}</span>
          <span>第 {page + 1} / {pageCount} 页</span>
        </div>
      </header>
      <div className="print-groups">
        {groups.map((group, gi) => {
          return (
            <section key={gi} className="print-group" aria-label={'第 ' + (page * GROUPS_PER_PAGE + gi + 1) + ' 组'}>
              {Array.from({ length: WORDS_PER_GROUP }, (_, ri) => {
                const w = group[ri];
                const ipa = w ? formatIpa(w, includeIpa, accent) : '';
                return (
                  <div key={ri} className={'print-row' + (w ? '' : ' print-row--blank')}>
                    <div className="print-row__en">
                      {w ? (
                        <>
                          <span className="print-headword">{w.headword}</span>
                          {ipa && <span className="print-ipa">{ipa}</span>}
                        </>
                      ) : <span>&nbsp;</span>}
                    </div>
                    <div className="print-row__zh">{w ? ((w.pos ? w.pos + '. ' : '') + w.meaningZh) : ''}</div>
                  </div>
                );
              })}
            </section>
          );
        })}
      </div>
      <footer className="print-sheet__foot">
        <span>EASILY ENGLISH · 易学英语</span>
        <span>{page + 1} / {pageCount}</span>
      </footer>
    </article>
  );
}

export function PrintPage() {
  const { settings, banks } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const bankId = settings?.currentBankId ?? banks[0]?.id ?? null;
  const [today, setToday] = useState<string | null>(null);
  const [bankTitle, setBankTitle] = useState('');
  const [date, setDate] = useState(params.get('date') ?? '');
  const [includeIpa, setIncludeIpa] = useState(params.get('ipa') !== '0');
  const [accent, setAccent] = useState<Accent>(() => normalizeAccent(params.get('accent')));
  const [data, setData] = useState<PrintData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<{ done: number; total: number } | null>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const [previewScale, setPreviewScale] = useState(1);
  const pdfUrlTimersRef = useRef<Map<number, string>>(new Map());
  const printTimerRef = useRef<number | null>(null);

  // 卸载时清理未触发的打印定时器、延迟回收定时器及尚未回收的 Blob URL。
  useEffect(() => () => {
    for (const [timer, url] of pdfUrlTimersRef.current) {
      window.clearTimeout(timer);
      URL.revokeObjectURL(url);
    }
    pdfUrlTimersRef.current.clear();
    if (printTimerRef.current !== null) {
      window.clearTimeout(printTimerRef.current);
      printTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (bankId === null) return;
    let cancelled = false;
    api.getHome(bankId).then((h) => {
      if (cancelled) return;
      setToday(h.today);
      setBankTitle(h.bank.title);
      setDate((prev) => prev || h.today);
    }).catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : '加载词库信息失败'); });
    return () => { cancelled = true; };
  }, [bankId]);

  useEffect(() => {
    if (bankId === null || !date) return;
    let cancelled = false;
    setLoading(true); setError(null);
    api.getDailyWords(bankId, date)
      .then((res) => { if (!cancelled) { setData(res); setBankTitle(res.bank.title); } })
      .catch((e) => { if (!cancelled) { setError(e instanceof Error ? e.message : '加载当天单词失败'); setData(null); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [bankId, date]);

  useEffect(() => {
    const next = new URLSearchParams();
    if (date) next.set('date', date);
    next.set('ipa', includeIpa ? '1' : '0');
    next.set('accent', accent);
    setParams(next, { replace: true });
  }, [date, includeIpa, accent, setParams]);

  const words = data?.words ?? [];
  const groups = useMemo(() => chunk(words, WORDS_PER_GROUP), [words]);
  const pages = useMemo(() => chunk(groups, GROUPS_PER_PAGE), [groups]);

  useEffect(() => {
    const el = previewRef.current;
    if (!el) return;
    const measure = () => {
      const available = el.clientWidth;
      if (available > 0) setPreviewScale(Math.min(1, Math.max(0.3, available / SHEET_WIDTH)));
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [words.length, pages.length]);

  async function exportPdf() {
    if (!bankId || !date || words.length === 0 || exporting) return;
    setExporting(true);
    setExportProgress(null);
    try {
      // Primary path: render PDF locally in the user's browser (zero server CPU/RAM, no Chromium).
      const root = previewRef.current;
      const sheetNodes = root ? Array.from(root.querySelectorAll<HTMLElement>('.print-sheet')) : [];
      if (sheetNodes.length === 0) throw new Error('NO_PREVIEW_SHEETS');
      const { generatePdfFromSheets, downloadPdfBlob } = await import('../lib/browserPdf');
      const blob = await generatePdfFromSheets(sheetNodes, {
        onPageProgress: (done, total) => setExportProgress({ done, total }),
      });
      downloadPdfBlob(blob, 'words-' + date + '.pdf');
      toast('PDF 已在本地生成并开始下载', 'ok');
    } catch (localError) {
      // Fallback: if browser canvas/export fails, try legacy server PDF before offering browser print.
      try {
        const blob = await api.downloadPdf(bankId, date, includeIpa, accent);
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'words-' + date + '.pdf';
        document.body.appendChild(a); a.click(); a.remove();
        const timer = window.setTimeout(() => {
          pdfUrlTimersRef.current.delete(timer);
          URL.revokeObjectURL(url);
        }, 2000);
        pdfUrlTimersRef.current.set(timer, url);
        toast('PDF 已生成并开始下载', 'ok');
      } catch (serverErr) {
        if (serverErr instanceof ApiError && (serverErr.code === 'PDF_BUSY' || serverErr.status === 429)) {
          toast('PDF 正在排队生成，请稍后重试', 'warn');
        } else {
          toast('直接导出 PDF 暂不可用，已打开浏览器打印，可在对话框中选择“另存为 PDF”', 'info');
          if (printTimerRef.current !== null) window.clearTimeout(printTimerRef.current);
          printTimerRef.current = window.setTimeout(() => {
            printTimerRef.current = null;
            window.print();
          }, 300);
        }
        void localError;
      }
    } finally {
      setExporting(false);
      setExportProgress(null);
    }
  }

  if (bankId === null) return <div className="page"><div className="panel empty-panel"><h2>还没有可用词库</h2></div></div>;

  return (
    <div className="page page--print">
      <header className="page-heading no-print">
        <div>
          <div className="eyebrow">// PRINT & EXPORT</div>
          <h1 className="page-heading__title">打印单词</h1>
          <p className="page-heading__desc">按首次听音日归档的正在学习词。A4 纵向，每行 {GROUPS_PER_ROW} 组 × 每组 {WORDS_PER_GROUP} 词，左英文右中文；每页最多 {GROUPS_PER_PAGE} 组 / {WORDS_PER_PAGE} 词。可直接下载 PDF，也可用浏览器打印。</p>
        </div>
        <button type="button" className="btn btn--ghost" onClick={() => navigate('/profile')}><Glyph name="arrow-left" size={16} /> 返回个人主页</button>
      </header>

      <section className="panel print-controls no-print" aria-label="打印设置">
        <div className="print-controls__fields">
          <div className="field">
            <span id="print-date-label" className="field__label">日期 <em>DATE</em></span>
            <DatePicker
              id="print-date"
              ariaLabelledBy="print-date-label"
              value={date}
              max={today ?? undefined}
              onChange={setDate}
            />
          </div>
          <label className="checkbox">
            <input type="checkbox" checked={includeIpa} onChange={(e) => setIncludeIpa(e.target.checked)} />
            <span>在英文旁显示音标 <em>IPA</em></span>
          </label>
          <div className="field print-accent">
            <span id="print-accent-label" className="field__label">音标口音 <em>ACCENT</em></span>
            <div className="print-accent__options" role="radiogroup" aria-labelledby="print-accent-label">
              {ACCENT_OPTIONS.map((option) => (
                <label key={option.value} className="print-accent__option">
                  <input
                    type="radio"
                    name="print-accent"
                    value={option.value}
                    checked={accent === option.value}
                    disabled={!includeIpa}
                    onChange={() => setAccent(option.value)}
                  />
                  <span>{option.label} <em>{option.en}</em></span>
                </label>
              ))}
            </div>
          </div>
        </div>
        <div className="print-controls__summary">
          <div><span className="eyebrow">WORDS</span><strong>{loading ? '…' : words.length}</strong></div>
          <div><span className="eyebrow">PAGES</span><strong>{loading ? '…' : pages.length}</strong></div>
          <div><span className="eyebrow">BANK</span><strong className="print-controls__bank">{bankTitle}</strong></div>
        </div>
        <div className="print-controls__actions">
          <button type="button" className="btn btn--secondary" onClick={() => window.print()} disabled={loading || words.length === 0}><Glyph name="printer" size={17} /> 浏览器打印</button>
          <button type="button" className="btn btn--primary btn--lg" onClick={() => void exportPdf()} disabled={loading || words.length === 0 || exporting}>
            {exporting ? (exportProgress ? `本地生成中 ${exportProgress.done}/${exportProgress.total} 页…` : '本地生成中…') : '导出 PDF（本地生成）'} <Glyph name="download" size={18} />
          </button>
        </div>
      </section>

      {error && <div className="callout callout--warn no-print" role="alert"><strong>加载失败：</strong>{error}</div>}

      {loading && !data ? (
        <div className="page-loading no-print" role="status"><span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" /><p>正在准备打印预览…</p></div>
      ) : words.length === 0 ? (
        <div className="panel empty-panel no-print">
          <div className="eyebrow">// NOTHING TO PRINT</div>
          <h2>{date || '这一天'} 没有学习记录</h2>
          <p>请选择另一个日期；首次听音并进入“正在学习”的单词会按日期出现在这里。</p>
        </div>
      ) : (
        <div className="print-preview" ref={previewRef}>
          <div className="print-preview__hint no-print"><Glyph name="printer" size={15} /> 下面就是 A4 打印版式预览：{pages.length} 页，共 {words.length} 个单词。</div>
          {pages.map((pageGroups, p) => (
            <div
              key={p}
              className="print-sheet-frame"
              style={{ width: Math.round(SHEET_WIDTH * previewScale), height: Math.round(SHEET_HEIGHT * previewScale) }}
            >
              <div className="print-sheet-scale" style={{ transform: 'scale(' + previewScale + ')', width: SHEET_WIDTH, height: SHEET_HEIGHT }}>
                <PrintSheet
                  bankTitle={bankTitle}
                  date={date}
                  includeIpa={includeIpa}
                  accent={accent}
                  groups={pageGroups}
                  page={p}
                  pageCount={pages.length}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
