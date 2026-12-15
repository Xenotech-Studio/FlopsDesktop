import React from 'react';
import ModelTooltip from './ModelTooltip.jsx';
import { useSubscriptionUsage } from '../hooks/useSubscriptionUsage.js';
import { formatContextQueryTime } from '../utils/modelContextWindow.mjs';
// Official ChatGPT favicon: https://cdn.oaistatic.com/assets/favicon-eex17e9e.ico (PNG conversion only).
import chatgptBrand from '../assets/chatgpt-brand.png';
import './unified-nav-focus.css';

export function subscriptionWeeklyDisplay(subscription) {
  const windows = Array.isArray(subscription.windows) ? subscription.windows : [];
  const weekly = windows.find(w => w?.kind === 'weekly' && (w.window_seconds == null || w.window_seconds === 604800))
    || windows.find(w => w?.window_seconds === 604800);
  const remaining = weekly?.remaining_percent;
  const known = subscription.status === 'ok' && typeof remaining === 'number'
    && Number.isFinite(remaining) && remaining >= 0 && remaining <= 100;
  const percent = known ? remaining : null;
  const label = subscription.label || 'Codex';
  const text = [`${label} · 本周剩余 ${known ? `${Number(percent.toFixed(1))}%` : '未知'}`,
    `重置 ${weekly?.resets_at ? formatContextQueryTime(weekly.resets_at) : '时间未记录'}`,
    `查询时间 ${formatContextQueryTime(subscription.queried_at)}`];
  if (subscription.status === 'error') text.push('查询失败，等待下次刷新');
  if (subscription.stale) text.push('缓存已过期，余量可能已变化');
  if (!weekly) text.push('未提供周窗口');
  return { percent, text: text.join('\n'), muted: !known || subscription.stale };
}

export default function SubscriptionUsageRing({ session, getAuthHeaders, refreshKey }) {
  const subscriptions = useSubscriptionUsage(session, getAuthHeaders, refreshKey);
  if (!subscriptions.length) return null;
  // This endpoint currently exposes one Codex subscription per account.
  const display = subscriptionWeeklyDisplay(subscriptions[0]);
  const circumference = 2 * Math.PI * 14;
  return <ModelTooltip text={display.text}>
    <span className={`subscription-usage-ring${display.muted ? ' is-unknown' : ''}`}
      role="img" aria-label={display.text} tabIndex={0}>
      <svg viewBox="0 0 32 32" width="32" height="32" aria-hidden="true">
        <circle className="subscription-usage-track" cx="16" cy="16" r="14" fill="none" strokeWidth="2" />
        {display.percent !== null ? <circle className="subscription-usage-remaining" cx="16" cy="16" r="14"
          fill="none" strokeWidth="2" strokeDasharray={`${display.percent / 100 * circumference} ${circumference}`}
          transform="rotate(-90 16 16)" /> : null}
      </svg>
      <img src={chatgptBrand} alt="" aria-hidden="true" />
      {display.percent === null ? <span className="subscription-usage-unknown" aria-hidden="true">?</span> : null}
    </span>
  </ModelTooltip>;
}
