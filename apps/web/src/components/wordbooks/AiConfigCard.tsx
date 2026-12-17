import { Link } from 'react-router-dom';
import { Glyph } from '../Glyph';
import { readAiConfigSummary } from './utils';

/** 词库中心的 AI 识图入口与本地配置摘要（不显示 API Key）。 */
export function AiConfigCard() {
  const summary = readAiConfigSummary();
  return (
    <section className="panel wb-ai" aria-labelledby="wb-ai-title">
      <header className="panel__head">
        <div>
          <div className="eyebrow">// AI IMAGE EXTRACTION</div>
          <h2 id="wb-ai-title" className="panel__title">AI 识图设置</h2>
        </div>
        <Link to="/wordbooks/ai" className="btn btn--secondary btn--sm"><Glyph name="image" size={16} /> AI 识图设置</Link>
      </header>
      {summary.configured ? (
        <dl className="kv wb-ai__kv">
          <div><dt>当前提供商</dt><dd>{summary.providerLabel}</dd></div>
          <div><dt>模型</dt><dd>{summary.model ?? '未选择'}</dd></div>
          <div><dt>API Key</dt><dd>已保存 · 仅存于此浏览器</dd></div>
        </dl>
      ) : (
        <p className="wb-ai__empty">尚未配置 AI 识图。前往 AI 识图设置填写提供商与 API Key 后，即可在自建词库中拍照或上传图片识别单词。</p>
      )}
      <p className="field__hint">AI 配置、API Key 与图片只保存在当前浏览器，不会上传到本站服务器。</p>
    </section>
  );
}