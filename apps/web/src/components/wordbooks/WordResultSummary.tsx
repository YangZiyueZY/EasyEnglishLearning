import type { AddCustomWordsResult } from '../../api/types';

/** 文本添加 / 导入 / 图片识图加词后的统一结果摘要。 */
export function WordResultSummary({ title, result }: { title: string; result: AddCustomWordsResult & { total?: number } }) {
  return (
    <div className="wb-result" role="status">
      <div className="eyebrow">// {title}</div>
      <div className="wb-result__stats">
        {result.total !== undefined && <span>解析 <strong>{result.total}</strong></span>}
        <span>新增 <strong>{result.added}</strong></span>
        <span>跳过重复 <strong>{result.skipped}</strong></span>
        <span>无效 <strong>{result.invalid.length}</strong></span>
        <span>待补全 <strong>{result.pendingEnrichment}</strong></span>
      </div>
      {result.invalid.length > 0 && (
        <div className="wb-invalid">
          <span className="field__hint">未加入的词（最多显示前 10 个）：</span>
          <ul>
            {result.invalid.slice(0, 10).map((item, i) => (
              <li key={i}><code>{item.value}</code> <span>{item.reason}</span></li>
            ))}
          </ul>
          {result.invalid.length > 10 && <span className="field__hint">…等 {result.invalid.length} 个</span>}
        </div>
      )}
    </div>
  );
}