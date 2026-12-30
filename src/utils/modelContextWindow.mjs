import { userInstantParts } from './userTime.js';

const SOURCES = {
  platform_query: '平台查询（供应商目录）',
  provider: '供应商目录', third_party_catalog: '第三方目录申报', node: '节点上报', admin: '管理员设置',
  manual: '本地配置表', litellm: 'LiteLLM资料', default: '默认估计',
};
const validTokens = value => Number.isSafeInteger(value) && value > 0;

export function formatContextTokens(tokens) {
  const unit = tokens >= 1000000 ? 1000000 : tokens >= 1000 ? 1000 : 1;
  return String(Number((tokens / unit).toFixed(1))) + (unit === 1000000 ? 'M' : unit === 1000 ? 'K' : '');
}

/** queried_at is Unix seconds supplied in this model's metadata, never client load time. */
export function formatContextQueryTime(queriedAt, now = new Date()) {
  if (typeof queriedAt !== 'number' || !Number.isFinite(queriedAt) || queriedAt <= 0) return '时间未记录';
  const date = userInstantParts(queriedAt);
  const current = userInstantParts(now);
  if (!date || !current) return '时间未记录';
  const pad = value => String(value).padStart(2, '0');
  const year = date.year === current.year ? '' : `${pad(date.year % 100)}-`;
  return `${year}${pad(date.month)}-${pad(date.day)} ${pad(date.hour)}:${pad(date.minute)}`;
}

export function modelContextWindow(config, modelId, now = new Date()) {
  // Full IDs only: never borrow another owner's catalogue, including SIWC entries.
  const info = config?.model_context_window_info?.[modelId];
  let tokens, source, fallback;
  if (validTokens(info?.tokens) && Object.hasOwn(SOURCES, info.source) && typeof info.is_fallback === 'boolean') {
    ({ tokens, source } = info);
    fallback = info.is_fallback;
  } else if (validTokens(config?.model_context_windows?.[modelId])) {
    tokens = config.model_context_windows[modelId];
    source = 'legacy';
    fallback = true;
  } else {
    const defaults = config?.model_context_window_default_info;
    tokens = validTokens(defaults?.tokens) ? defaults.tokens : 200000;
    source = 'default';
    fallback = true;
  }
  const label = SOURCES[source] || '旧版配置（来源未提供）';
  const provenance = source === 'platform_query' ? `${label} · ${formatContextQueryTime(info.queried_at, now)}`
    : source === 'third_party_catalog' ? `${label} · ${formatContextQueryTime(info.queried_at, now)}`
    : fallback ? `估算 · ${label}`
    : source === 'provider' ? `官方查询 · ${formatContextQueryTime(info.queried_at, now)}` : label;
  return { tokens, fallback, text: formatContextTokens(tokens),
    tooltip: `上下文窗口 ${tokens.toLocaleString('en-US')} tokens\n${provenance}` };
}
