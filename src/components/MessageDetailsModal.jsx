import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscClaim } from '../lib/escClaimRegistry.js';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import './MessageDetailsModal.css';

/** 消息文本：assistant 用 content 字符串；user content 可能是多模态数组（取 text 部分 + 标注图片数）。 */
function extractDisplayText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    let imageCount = 0;
    for (const p of content) {
      if (!p || typeof p !== 'object') continue;
      if (p.type === 'text' && typeof p.text === 'string') parts.push(p.text);
      else if (p.type === 'image' || p.type === 'image_url') imageCount += 1;
    }
    let out = parts.join('\n');
    if (imageCount > 0) out += `${out ? '\n' : ''}[含 ${imageCount} 张图片]`;
    return out;
  }
  return '';
}

const fmtInt = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString('en-US') : '—';
};

/** cache_hit_rate 存的是 0~1 小数；没有该字段时用 cached/prompt 兜底算。 */
function cacheHitPct(call) {
  let rate = null;
  if (typeof call.cache_hit_rate === 'number') rate = call.cache_hit_rate;
  else if (Number(call.prompt_tokens) > 0)
    rate = Number(call.cached_tokens || 0) / Number(call.prompt_tokens);
  if (rate == null || !Number.isFinite(rate)) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function aggregate(calls) {
  const sum = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0 };
  for (const c of calls) {
    sum.prompt_tokens += Number(c.prompt_tokens || 0);
    sum.completion_tokens += Number(c.completion_tokens || 0);
    sum.total_tokens += Number(c.total_tokens || 0);
    sum.cached_tokens += Number(c.cached_tokens || 0);
  }
  return sum;
}

function CallCard({ call, index, total, reasoningSeconds }) {
  const hasRequestParams = call.api_base || call.temperature != null || call.max_tokens != null || call.thinking || call.tools_count != null || call.extra_headers != null;
  return (
    <div className="message-details-call">
      <div className="message-details-call-head">
        <span className="message-details-call-title">
          {total > 1 ? `第 ${call.step ?? index + 1} 次调用` : 'LLM 调用'}
        </span>
        {call.model ? <span className="message-details-model">{call.model}</span> : null}
      </div>
      <dl className="message-details-kv">
        <div><dt>输入 tokens</dt><dd>{fmtInt(call.prompt_tokens)}</dd></div>
        <div><dt>输出 tokens</dt><dd>{fmtInt(call.completion_tokens)}</dd></div>
        <div><dt>合计 tokens</dt><dd>{fmtInt(call.total_tokens)}</dd></div>
        <div><dt>缓存命中 tokens</dt><dd>{fmtInt(call.cached_tokens)}</dd></div>
        <div><dt>cache 命中率</dt><dd>{cacheHitPct(call)}</dd></div>
        {Number(call.cache_creation_input_tokens) > 0 ? (
          <div><dt>缓存写入 tokens</dt><dd>{fmtInt(call.cache_creation_input_tokens)}</dd></div>
        ) : null}
        {call.finish_reason ? (
          <div><dt>结束原因</dt><dd className="message-details-mono">{call.finish_reason}</dd></div>
        ) : null}
        {typeof call.time_to_first_token_ms === 'number' ? (
          <div><dt>首 token 延迟</dt><dd>{call.time_to_first_token_ms} ms</dd></div>
        ) : null}
        {(() => {
          const thinkMs = typeof call.thinking_time_ms === 'number' ? call.thinking_time_ms
            : (reasoningSeconds != null ? Math.round(reasoningSeconds * 1000) : null);
          return thinkMs != null ? (
            <div><dt>思考耗时</dt><dd>{thinkMs} ms</dd></div>
          ) : null;
        })()}
        {typeof call.text_generation_ms === 'number' ? (
          <div><dt>正文耗时</dt><dd>{call.text_generation_ms} ms</dd></div>
        ) : null}
        {hasRequestParams ? (
          <div>
            <dt>请求参数</dt>
            <dd>
              <dl className="message-details-kv message-details-kv--nested">
                {call.api_base ? (
                  <div><dt>api_base</dt><dd className="message-details-mono">{call.api_base}</dd></div>
                ) : null}
                {call.temperature != null ? (
                  <div><dt>temperature</dt><dd className="message-details-mono">{call.temperature}</dd></div>
                ) : null}
                {call.max_tokens != null ? (
                  <div><dt>max_tokens</dt><dd className="message-details-mono">{call.max_tokens}</dd></div>
                ) : null}
                {call.thinking ? (
                  <div>
                    <dt>thinking</dt>
                    <dd>
                      {typeof call.thinking === 'object' && call.thinking !== null ? (
                        <dl className="message-details-kv message-details-kv--nested">
                          {Object.entries(call.thinking).map(([k, v]) => (
                            <div key={k}>
                              <dt>{k}</dt>
                              <dd className="message-details-mono">
                                {typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      ) : (
                        <span className="message-details-mono">{JSON.stringify(call.thinking)}</span>
                      )}
                    </dd>
                  </div>
                ) : null}
                {call.tools_count != null ? (
                  <div><dt>tools</dt><dd>{call.tools_count} 个</dd></div>
                ) : null}
                {call.extra_headers != null ? (
                  <div><dt>extra_headers</dt><dd>{call.extra_headers ? '有' : '无'}</dd></div>
                ) : null}
              </dl>
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}

/**
 * @param {object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {object | null} props.message — 本地合并后的消息 { role, content, blocks?, llmCalls?, metadata? }
 */
export default function MessageDetailsModal({ open, onClose, message }) {
  const [viewMode, setViewMode] = useState('single'); // 'single' | 'all'

  useEscClaim(open);
  useEffect(() => {
    if (!open) return undefined;
    function onKey(e) {
      if (e.key === 'Escape') onClose();
    }
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open || !message) return null;

  const role = message.role === 'assistant' ? '助手' : message.role === 'user' ? '用户' : message.role;
  const text = extractDisplayText(message.content);
  const allCalls = Array.isArray(message.llmCalls) ? message.llmCalls : [];
  const llmIndex = message._llmIndex != null ? message._llmIndex : null;
  const hasLlmData = allCalls.length > 0;

  // 单次调用视图：只显示该次调用的数据；整轮视图：显示全部调用
  const calls = viewMode === 'single' && llmIndex != null && allCalls[llmIndex]
    ? [allCalls[llmIndex]]
    : allCalls;
  const agg = viewMode === 'all' && calls.length > 1 ? aggregate(calls) : null;
  const meta = message.metadata && typeof message.metadata === 'object' ? message.metadata : null;

  const modal = (
    <div className="message-details-modal-backdrop" role="presentation" {...backdropDismiss(onClose)}>
      <div
        className="message-details-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="message-details-modal-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="message-details-modal-header">
          {hasLlmData && (
            <button
              type="button"
              className="message-details-view-toggle"
              onClick={() => setViewMode(viewMode === 'single' ? 'all' : 'single')}
              title={viewMode === 'single' ? '查看整轮回复' : '查看单次调用'}
            >
              {viewMode === 'single' ? '← 整轮' : '单次'}
            </button>
          )}
          <h2 id="message-details-modal-title">
            消息详情 <span className="message-details-role-badge">{role}</span>
          </h2>
          <button
            type="button"
            className="message-details-modal-close"
            onClick={onClose}
            aria-label="关闭"
          >
            ×
          </button>
        </div>

        <div className="message-details-modal-body">
          <section className="message-details-section">
            <h3 className="message-details-section-title">消息文本</h3>
            <pre className="message-details-text">{text || '（无文本内容）'}</pre>
          </section>

          <section className="message-details-section">
            <h3 className="message-details-section-title">
              思考内容
              {message.reasoning_seconds != null && (
                <span className="message-details-think-time">（{message.reasoning_seconds.toFixed(1)}s）</span>
              )}
            </h3>
            {message.reasoning_content ? (
              <pre className="message-details-text">{message.reasoning_content}</pre>
            ) : (
              <p className="message-details-empty">无</p>
            )}
          </section>

          {calls.length > 0 ? (
            <section className="message-details-section">
              <h3 className="message-details-section-title">
                LLM 调用{calls.length > 1 ? `（本条共 ${calls.length} 次调用）` : ''}
              </h3>
              {agg ? (
                <div className="message-details-call message-details-call--agg">
                  <div className="message-details-call-head">
                    <span className="message-details-call-title">合计</span>
                  </div>
                  <dl className="message-details-kv">
                    <dt>输入 tokens</dt>
                    <dd>{fmtInt(agg.prompt_tokens)}</dd>
                    <dt>输出 tokens</dt>
                    <dd>{fmtInt(agg.completion_tokens)}</dd>
                    <dt>合计 tokens</dt>
                    <dd>{fmtInt(agg.total_tokens)}</dd>
                    <dt>缓存命中 tokens</dt>
                    <dd>{fmtInt(agg.cached_tokens)}</dd>
                  </dl>
                </div>
              ) : null}
              {calls.map((call, i) => (
                <CallCard key={i} call={call} index={i} total={calls.length} reasoningSeconds={message.reasoning_seconds} />
              ))}
            </section>
          ) : (
            <section className="message-details-section">
              <p className="message-details-empty">此消息没有 LLM 调用信息（用户消息或历史遗留消息）。</p>
            </section>
          )}

          {meta && (meta.timestamp || meta.device_id) ? (
            <section className="message-details-section">
              <h3 className="message-details-section-title">元信息</h3>
              <dl className="message-details-kv">
                {meta.timestamp ? (
                  <>
                    <dt>发送时间</dt>
                    <dd>{new Date(meta.timestamp).toLocaleString('zh-CN')}</dd>
                  </>
                ) : null}
                {meta.device_id ? (
                  <>
                    <dt>设备</dt>
                    <dd className="message-details-mono">{meta.device_id}</dd>
                  </>
                ) : null}
              </dl>
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
