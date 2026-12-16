import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { DictionaryResult, Word } from '../api/types';
import { useAuth } from '../auth/AuthContext';
import { Modal } from './Modal';
import { Glyph } from './Glyph';

const SOURCE_LABEL: Record<string, string> = { iciba: '爱词霸', baidu: '百度', youdao: '有道', local: '本地词库' };

export function WordDetailDialog({ word, open, onClose }: { word: Word | null; open: boolean; onClose: () => void }) {
  const { settings } = useAuth();
  const [result, setResult] = useState<DictionaryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!open || !word) return;
    let cancelled = false;
    setLoading(true); setError(null); setResult(null);
    api.lookup(word.headword, settings?.explainSource ?? 'auto', settings?.accent ?? 'us')
      .then((data) => { if (!cancelled) setResult(data); })
      .catch((e) => {
        if (cancelled) return;
        setError(e instanceof ApiError ? e.message : '释义加载失败，请稍后重试');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [open, word, settings?.explainSource, settings?.accent, tick]);

  if (!word) return null;

  return (
    <Modal
      open={open}
      title={word.headword}
      eyebrow="// DICTIONARY · 详细解释"
      onClose={onClose}
      size="md"
      footer={<button type="button" className="btn btn--primary" onClick={onClose}>知道了</button>}
    >
      <div className="dict">
        {(word.phoneticUs || word.phoneticUk) && (
          <div className="dict__phonetics">
            {word.phoneticUs && <span>美 /{word.phoneticUs}/</span>}
            {word.phoneticUk && <span>英 /{word.phoneticUk}/</span>}
          </div>
        )}
        {loading && (
          <div className="dict__loading" role="status">
            <span className="skeleton-line" /><span className="skeleton-line skeleton-line--short" />
            正在查询释义…
          </div>
        )}
        {error && !loading && (
          <div className="callout callout--warn" role="alert">
            <div>{error}</div>
            <button type="button" className="btn btn--sm btn--secondary" onClick={() => setTick((n) => n + 1)}>
              <Glyph name="refresh" size={15} /> 重试
            </button>
          </div>
        )}
        {result && !loading && (
          <>
            <div className="dict__source">
              <span className={`badge ${result.fallback ? 'badge--warn' : 'badge--quiet'}`}>
                释义来源：{SOURCE_LABEL[result.source] ?? result.source}
                {result.fallback ? '（回退）' : ''}
              </span>
              {result.fallback && <span className="dict__source-note">所选「{SOURCE_LABEL[result.requestedSource] ?? (result.requestedSource === 'auto' ? '自动' : result.requestedSource)}」未返回结果，已自动回退。</span>}
            </div>
            {result.definitions.length > 0 ? (
              <ol className="dict__defs">
                {result.definitions.map((d, i) => (
                  <li key={i}>
                    {d.pos && <span className="dict__pos">{d.pos}</span>}
                    <div>
                      <div className="dict__zh">{d.zh}</div>
                      {d.en && <div className="dict__en">{d.en}</div>}
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <div className="empty-inline">
                <div className="dict__zh">{word.pos ? `${word.pos}. ` : ''}{word.meaningZh}</div>
                <p>在线释义暂不可用，以上为本地词库内容。</p>
              </div>
            )}
            {result.examples.length > 0 && (
              <section className="dict__examples" aria-label="例句">
                <div className="eyebrow">// EXAMPLES · 例句</div>
                <ul>
                  {result.examples.slice(0, 6).map((ex, i) => (
                    <li key={i}>
                      <div className="dict__example-en">{ex.en}</div>
                      {ex.zh && <div className="dict__example-zh">{ex.zh}</div>}
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
