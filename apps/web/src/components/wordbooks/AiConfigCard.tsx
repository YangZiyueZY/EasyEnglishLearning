import { Link } from 'react-router-dom';
import { Glyph } from '../Glyph';
import { getActiveRuntime, readAiConfig } from '../../ai';

/** 词库中心的 AI 识图入口与本地配置摘要（不显示 API Key）。 */
export function AiConfigCard() {
  const runtime = getActiveRuntime(readAiConfig());
  const hasLocalKey = !!(runtime.profile?.apiKey ?? '').trim();
  return (
    <section className="panel wb-ai" aria-labelledby="wb-ai-title">
      <header className="panel__head">
        <div>
          <div className="eyebrow">// AI IMAGE EXTRACTION</div>
          <h2 id="wb-ai-title" className="panel__title">AI 识图</h2>
        </div>
            <Link to="/wordbooks/ai" className="btn btn--secondary btn--sm"><Glyph name="image" size={16} /> AI 设置</Link>
      </header>
      {runtime.ready ? (
        <dl className="kv wb-ai__kv">
          <div><dt>当前来源</dt><dd>本地配置 · 浏览器直连</dd></div>
          <div><dt>当前提供商</dt><dd>{runtime.def.name}</dd></div>
          <div><dt>模型</dt><dd>{runtime.model || '未选择'}</dd></div>
          <div><dt>API Key</dt><dd>{hasLocalKey ? '已保存 · 仅存于此浏览器' : '无需填写'}</dd></div>
        </dl>
      ) : (
        <p className="wb-ai__empty">尚未保存完整的本地 AI 配置。可在本地设置中填写自己的 Key，或直接尝试识图：若管理员已配置站点默认 AI，图片会经本站服务端代理识别（管理员 Key 不会下发）。</p>
      )}
      <p className="field__hint">本地配置完整时优先由浏览器直连提供商；否则可能使用管理员配置的站点默认 AI，由本站服务端代理调用且不下发管理员 Key。</p>
    </section>
  );
}
