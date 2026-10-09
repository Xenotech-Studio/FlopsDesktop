// Copy this file and its CSS into the calling website; not injected by Flops.
import React, { useId, useRef, useState } from 'react';
import './insert-reference-button.css';

const messages = {
  invalid_params: '引用参数不被接受，请检查必填项和字段格式。',
  invalid_url: '资源地址不被接受，请检查协议和地址格式。',
  unsupported_version: '当前 Flops 不支持此引用格式，请更新客户端。',
  unsupported_access: '当前 Flops 不支持这种访问方式。',
  payload_too_large: '引用内容过大，请缩短快照后重试。',
  request_conflict: '请求编号已用于另一条引用，请生成新编号后重试。',
  forbidden: '当前页面不允许调用引用接口，请在 CoBrowser 顶层页面操作。',
  busy: '已有引用请求正在处理，或操作过于频繁，请稍后重试。',
  declined: '已取消插入引用。',
  cancelled: '页面或目标对话已变化，请在当前页面重试。',
  timeout: '等待确认超时，请重试。',
  unavailable: '引用入口或目标对话不可用，请在 CoBrowser 中打开目标对话后重试。',
  encrypted_unavailable: '目标加密对话尚未解锁，请先解锁或更新 Flops。',
};
export function formatInsertReferenceError(result) {
  if (result?.reason === 'invalid_url') {
    if (result.field === 'access.url') return '读取地址不被接受：必须为 HTTPS，并与资源地址同源。';
    if (result.field === 'documentation.url') return '说明文档地址不被接受：必须为 HTTPS。';
    if (result.field === 'resource.uri') return '资源地址不被接受：请使用有效的 HTTP 或 HTTPS 地址。';
  }
  return messages[result?.reason] || '引用失败，请重试；若仍失败，请检查 Flops 版本。';
}

export default function InsertReferenceButton({ buildPayload }) {
  const messageId = useId();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState({ text: '', error: false });
  async function insert() {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setStatus({ text: '', error: false });
    try {
      const result = typeof window.flops?.insertReference === 'function'
        ? await window.flops.insertReference(await buildPayload())
        : { success: false, reason: 'unavailable' };
      setStatus(result?.success
        ? { text: result.outcome === 'already_present' ? '引用已在输入框中。' : '已插入引用。', error: false }
        : { text: formatInsertReferenceError(result), error: true });
    } catch (_) {
      setStatus({ text: '未能提交引用，请检查页面连接后重试。', error: true });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return <span className="flops-ref-action">
    <button type="button" onClick={insert} aria-disabled={busy} aria-busy={busy}
      aria-describedby={status.text ? messageId : undefined}>
      {busy ? '正在引用…' : '引用到 Flops'}
    </button>
    <span id={messageId} role="status" aria-live="polite" aria-atomic="true"
      className={status.error ? 'flops-ref-feedback is-error' : 'flops-ref-feedback'}>
      {status.text}
    </span>
  </span>;
}
