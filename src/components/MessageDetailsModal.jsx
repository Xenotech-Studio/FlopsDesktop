import { selectedCallDetails, callBlocks } from "../utils/llmCallGroups.js";
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscClaim } from '../lib/escClaimRegistry.js';
import { backdropDismiss } from '../utils/backdropDismiss.js';
import { formatUserDateTime } from '../utils/userTime.js';
import { readReplyRecommendationHistory } from '../lib/replyRecommendationHistory.js';
import { isProgrammaticLlmCall, programmaticLlmCallLabel } from '../flops-chat-ui/refAutoOpenPackages.js';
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

const isTokenCount = (n) => typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && n >= 0;
const fmtInt = (n) => isTokenCount(n) ? n.toLocaleString('en-US') : '未知';

/** Per-call exact input/cache counts are authoritative; legacy rounded rates are not. */
function cacheHitPct(call) {
  if (isProgrammaticLlmCall(call)) return '—';
  if (!isTokenCount(call.cached_tokens) || !isTokenCount(call.prompt_tokens) || call.prompt_tokens <= 0) return '未知';
  const percent = (call.cached_tokens / call.prompt_tokens) * 100;
  if (!Number.isFinite(percent)) return '未知';
  return percent > 0 && percent < 0.1 ? '<0.1%' : `${percent.toFixed(1)}%`;
}

function aggregate(calls) {
  const sum = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cached_tokens: 0 };
  for (const c of calls) {
    for (const key of Object.keys(sum)) {
      sum[key] = isTokenCount(sum[key]) && isTokenCount(c[key]) ? sum[key] + c[key] : null;
    }
  }
  return sum;
}

export function formatReportedCost(usage) {
  const ticks = usage?.cost_in_usd_ticks;
  const cost = Number.isSafeInteger(ticks) && ticks >= 0 ? ticks / 1e10 : typeof usage?.cost_usd === 'number' && Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0 ? usage.cost_usd : null;
  if (cost === null || !['final', 'partial'].includes(usage?.cost_status)) return '费用未知';
  return `${usage.cost_status === 'final' ? '实际费用' : '已知部分费用'} $${cost.toFixed(6)}${usage.cost_status === 'partial' ? '（最终费用未确认）' : ''}`;
}

export function CallCard({ call, index, total, reasoningSeconds, title, summary }) {
  if (!call) return (
    <div className="message-details-call">
      <div className="message-details-call-head"><span className="message-details-call-title">{title}</span></div>
      <p className="message-details-empty">{summary}</p>
    </div>
  );
  const programmatic = isProgrammaticLlmCall(call);
  const fmtMetric = (n) => (programmatic ? '—' : fmtInt(n));
  const hasRequestParams = !programmatic && (call.api_base || call.temperature != null || call.max_tokens != null || call.thinking || call.tools_count != null || call.extra_headers != null);
  return (
    <div className="message-details-call">
      <div className="message-details-call-head">
        <span className="message-details-call-title">
          {title || call.usage_scope || (programmatic
            ? (total > 1 ? `第 ${call.step ?? index + 1} 步 · ${programmaticLlmCallLabel(call)}` : programmaticLlmCallLabel(call))
            : (total > 1 ? `第 ${call.step ?? index + 1} 次调用` : 'LLM 调用'))}
        </span>
        {!programmatic && call.model ? <span className="message-details-model">{call.model}</span> : null}
      </div>
      <dl className="message-details-kv">
        {summary ? <div><dt>结果</dt><dd>{summary}</dd></div> : null}
        {call.usage_scope && <>
          <div><dt>费用</dt><dd>{formatReportedCost(call)}</dd></div>
          {[['x_search_calls','搜索调用'],['x_posts_fetched','帖子'],['x_users_fetched','用户资料']].map(([key,label]) => <div key={key}><dt>{label}</dt><dd>{fmtInt(call[key])}</dd></div>)}
        </>}
        <div><dt>输入 tokens</dt><dd>{fmtMetric(call.prompt_tokens)}</dd></div>
        <div><dt>输出 tokens</dt><dd>{fmtMetric(call.completion_tokens)}</dd></div>
        <div><dt>合计 tokens</dt><dd>{fmtMetric(call.total_tokens)}</dd></div>
        <div><dt>缓存命中 tokens</dt><dd>{fmtMetric(call.cached_tokens)}</dd></div>
        <div><dt>cache 命中率</dt><dd>{programmatic ? '—' : cacheHitPct(call)}</dd></div>
        <div><dt>缓存写入 tokens</dt><dd>{fmtMetric(call.cache_creation_input_tokens)}</dd></div>
        {!programmatic && call.finish_reason ? (
          <div><dt>结束原因</dt><dd className="message-details-mono">{call.finish_reason}</dd></div>
        ) : null}
        {!programmatic && typeof call.time_to_first_token_ms === 'number' ? (
          <div><dt>首 token 延迟</dt><dd>{call.time_to_first_token_ms} ms</dd></div>
        ) : null}
        {(title || programmatic) && typeof call.duration_ms === 'number' ? (
          <div><dt>{programmatic ? '执行耗时' : '调用耗时'}</dt><dd>{call.duration_ms} ms</dd></div>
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
const RECOMMENDATION_OUTCOMES = {
  obsolete: '结果已失效', timeout: '超时', invalid_output: '输出未通过校验',
  cancelled: '已取消', request_failed: '请求失败', key_unavailable: '密钥不可用',
  source_unavailable: '缺少可用的请求上下文',
};

export default function MessageDetailsModal({ open, onClose, message, conversationId, loading }) {
  const [viewMode, setViewMode] = useState('single'); // 'single' | 'all'
  const [recommendation, setRecommendation] = useState(null);
  const hasSelection = message?._llmCallId != null || message?._llmIndex != null;
  const single = viewMode === 'single' && hasSelection;
  const sources = callBlocks(message);
  const selectedSource = sources.find(block => message?._llmCallId != null
    ? block.llm_call?.id === message._llmCallId
    : message?._llmIndex != null && block.llm_index === message._llmIndex);
  const selectedRun = selectedSource?.llm_call?.run_id ?? selectedSource?.llm_meta?.run_id;
  const runId = message?.role === 'assistant'
    ? message.run_id ?? selectedRun ?? sources.find(block => block.llm_meta?.run_id)?.llm_meta.run_id
    : null;

  useEffect(() => { setViewMode('single'); }, [open, message]);
  useEffect(() => {
    if (!open || single || !conversationId || !runId) return undefined;
    let controller;
    const load = async () => {
      controller?.abort();
      if (document.visibilityState === 'hidden') return;
      const current = new AbortController();
      controller = current;
      try {
        const page = await readReplyRecommendationHistory(conversationId, { run_id: runId }, current.signal);
        if (current.signal.aborted) return;
        const record = page.records.find(item => item.run_id === runId);
        setRecommendation({ conversationId, runId, record });
      } catch {
        if (!current.signal.aborted) setRecommendation({ conversationId, runId, unavailable: true });
      }
    };
    const onUpdate = event => {
      if (event.detail?.conversationId === conversationId) load();
    };
    const onAuthorization = event => {
      if (!event.detail?.conversationId || event.detail.conversationId === conversationId) {
        setRecommendation(null);
        load();
      }
    };
    window.addEventListener('flopsReplyUpdate', onUpdate);
    window.addEventListener('flopsInboxConversationHistoryChanged', onUpdate);
    window.addEventListener('flopsReplyAuthorizationChanged', onAuthorization);
    window.addEventListener('flopsInboxReconnected', onAuthorization);
    document.addEventListener('visibilitychange', onAuthorization);
    load();
    return () => {
      controller?.abort();
      window.removeEventListener('flopsReplyUpdate', onUpdate);
      window.removeEventListener('flopsInboxConversationHistoryChanged', onUpdate);
      window.removeEventListener('flopsReplyAuthorizationChanged', onAuthorization);
      window.removeEventListener('flopsInboxReconnected', onAuthorization);
      document.removeEventListener('visibilitychange', onAuthorization);
      setRecommendation(null);
    };
  }, [open, single, conversationId, runId, message, loading]);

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
  const details = selectedCallDetails(single ? message : { ...message, _llmCallId: null, _llmIndex: null });
  const text = callBlocks(message).length ? details.text : single ? '' : extractDisplayText(message.content);
  const reasoning = callBlocks(message).length ? details.reasoning : single ? '' : message.reasoning_content;
  const reasoningSeconds = callBlocks(message).length ? details.seconds : single ? null : message.reasoning_seconds;
  const calls = callBlocks(message).length ? details.calls : single ? [] : (message.llmCalls || []);
  const llmOnlyCalls = calls.filter((c) => !isProgrammaticLlmCall(c));
  const agg = !single && llmOnlyCalls.length > 1 ? aggregate(llmOnlyCalls) : null;
  const meta = message.metadata && typeof message.metadata === 'object' ? message.metadata : null;
  const history = !single && recommendation?.conversationId === conversationId && recommendation?.runId === runId
    ? recommendation : null;
  const record = history?.record;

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
          {hasSelection && (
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
          {single && (details.missing || !details.identity?.confirmed) ? (
            <p className="message-details-empty">{details.missing ? '所选调用不在当前快照中。' : details.identity?.streaming ? '流式片段 · 调用身份待确认' : '历史片段 · 调用归属未确认'}</p>
          ) : null}
          <section className="message-details-section">
            <h3 className="message-details-section-title">消息文本</h3>
            <pre className="message-details-text">{text || '（无文本内容）'}</pre>
          </section>

          <section className="message-details-section">
            <h3 className="message-details-section-title">
              思考内容
              {reasoningSeconds != null && (
                <span className="message-details-think-time">（{reasoningSeconds.toFixed(1)}s）</span>
              )}
            </h3>
            {reasoning ? (
              <pre className="message-details-text">{reasoning}</pre>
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
                    <dt>cache 命中率</dt>
                    <dd>{cacheHitPct(agg)}</dd>
                  </dl>
                </div>
              ) : null}
              {calls.map((call, i) => (
                <CallCard key={i} call={call} index={i} total={calls.length} reasoningSeconds={calls.length === 1 ? reasoningSeconds : null} />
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
                    <dd>{formatUserDateTime(meta.timestamp) || String(meta.timestamp)}</dd>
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
          {record ? (
            <CallCard title="回复建议" call={record.call} summary={
              record.outcome === 'ready'
                ? `${record.option_count} 项建议${record.call ? '' : ' · 历史记录，无模型请求'}`
                : record.outcome === 'scheduled' ? '已排定，暂无结果'
                : `${RECOMMENDATION_OUTCOMES[record.outcome] || '未生成建议'}${record.call ? '' : ' · 无模型请求记录'}`
            } />
          ) : history ? (
            <p className="message-details-empty">{history.unavailable ? '暂时无法读取回复建议记录' : '暂无回复建议记录'}</p>
          ) : null}
        </div>
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
