import { useState, useCallback } from 'react';
import { ChevronDown, ExternalLink, Maximize2, Cloud } from 'lucide-react';
import { fetchDesktopApi } from '../lib/clientCompat';
import { formatMessageTime, parseEncryptedSubagentDoneContent, parseWechatSender } from '../flops-chat-ui';

/** runtime_seconds → 紧凑文案（<60s 显示秒，否则分秒） */
export function formatTaskRuntime(sec) {
  const n = typeof sec === 'number' ? sec : Number(sec);
  if (!Number.isFinite(n) || n < 0) return null;
  if (n < 60) return `${Math.round(n)}s`;
  const m = Math.floor(n / 60);
  const s = Math.round(n % 60);
  return s ? `${m}m${s}s` : `${m}m`;
}

function CopyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}
function CopiedCheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
function ReplayIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="1 4 1 10 7 10" />
      <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
    </svg>
  );
}
/** 微信 logo（双气泡），品牌绿 #07C160——黑底气泡与浅底行都清晰。 */
function WechatIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="#07C160" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 4.882-1.932 7.621-.403-.267-3.755-4.28-6.694-8.61-6.694zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088zM14.415 12.57c.535 0 .968.44.968.982a.976.976 0 0 1-.968.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.968-.983c0-.542.433-.982.968-.982z" />
    </svg>
  );
}

/** 字节数 → 紧凑文案。后端那份 isMeta 正文里也有同款换算，这里是给卡片用的独立实现
 *  （前端拿到的是原始字节数，不该反过来去解析正文文本）。 */
export function formatTaskBytes(n) {
  const b = typeof n === 'number' ? n : Number(n);
  if (!Number.isFinite(b) || b <= 0) return null;
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return i === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[i]}`;
}

/** subagent_kind → 人读标签。与服务端 subagent_start 的 agent_type 取值一一对应。 */
const SUBAGENT_KIND_LABEL = {
  flops: 'Flops 对话',
  grok: 'Grok · X研究',
  claude: 'Claude Code',
  cursor: 'Cursor',
  codex: 'Codex CLI',
  agy: 'Antigravity CLI',
};

function TaskEventField({ label, value, mono }) {
  if (value == null || value === '') return null;
  return (
    <div className="task-event-field">
      <span className="task-event-key">{label}</span>
      <span className={mono ? 'task-event-val task-event-val--mono' : 'task-event-val'}>
        {String(value)}
      </span>
    </div>
  );
}

function waitNotificationDisplay({ title, subtitle, url }) {
  const text = (value, limit) => typeof value === 'string'
    ? [...value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()].slice(0, limit).join('') : '';
  return { title: text(title, 120), subtitle: text(subtitle, 240), url };
}

function externalWaitLink(raw, origin) {
  if (typeof raw !== 'string' || raw.length > 2048 || /[^\x21-\x7e]|\\/.test(raw)) return '';
  try {
    const url = new URL(raw);
    if (url.origin !== origin || url.username || url.password || !/^https?:\/\/[^/@]+(?:[/?#]|$)/i.test(raw)) return '';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return '';
    return url.href;
  } catch (_) {
    return '';
  }
}

/**
 * 执行端异步事件卡片（后台命令完成 / 浏览器下载 …）。
 *
 * **标题、失败判定、展开字段三者都按 ev.kind 走**，不再假定"事件 = 后台命令退出"：
 * 那套假定在下载事件上会闹两个笑话——中间态 running 被判成失败染红，以及不论什么事件
 * 都叫「后台任务完成」、展开还全是 command/cwd/log 这些用不上的字段。
 * - variant='trigger'（agent 空闲被它唤醒、自成一轮）：排版对齐用户消息——右对齐、黑底气泡、
 *   同 max-width、顶部时间、底部小操作按钮（复制 / 重新处理）。
 * - variant='injection'（agent 工作期间穿插）：保持灰色全宽 inline 条。
 */
export default function TaskEventCard({
  taskEvent,
  conversationId,
  conversationLocked = false,
  boundAgentId,
  content,
  onReprocess,
  reprocessDisabled,
  variant = 'injection',
  onOpenSubagentView,
  onOpenConversation,
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revokeState, setRevokeState] = useState('');
  const ev = taskEvent || {};
  const status = String(ev.status || 'exited').trim();
  const exitCode = ev.exit_code;
  /** 事件种类。空 = 后台命令（历史唯一种类，旧执行端也不带这个字段）。 */
  const kind = String(ev.kind || '').trim();
  const isDownload = kind === 'browser_download';
  /** 子 agent 一轮跑完（异步档 track=notify）。三种执行体共用一张卡，靠 subagent_kind 分标签。 */
  const isSubagentDone = kind === 'subagent_done';
  /** 跨对话续接接管（superseded）：告知原发起对话控制权已交接，不冒充完成。 */
  const isSubagentHandoff = kind === 'subagent_handoff';
  /** 资源节点微信监听：来了新消息触发唤醒。不是"任务完成"，直接把消息内容显示出来。 */
  const isWechat = kind === 'wechat_message';
  // 外部网站等待（window.flops.waitForTask）：登记回执 / 终态回执。
  // 解封与保护边界已统一收口到客户端 Core（chat SSE 与 getConversation/补拉均输出同一 core_projection），
  // 渲染器不再单独调 /core/chat/wait_notification/open 或 getConversationKConv，也不重复推进 Agent。
  const isExternalWait = kind === 'external_wait';
  const agentId = ev.notification_agent_id;
  const coreProjection = isExternalWait && ev.core_projection && typeof ev.core_projection === 'object'
    ? ev.core_projection : null;
  const receiptRevoked = revokeState === 'revoked' || revokeState === 'ended' ||
    ev.protected_run_status === 'authorization_failed' ||
    coreProjection?.state === 'authorization_failed';
  const hasSealedBackend = Boolean(
    isExternalWait && ev.notification_sealed && typeof ev.notification_sealed === 'object' &&
    typeof ev.notification_key_ciphertext === 'string' && ev.notification_key_ciphertext
  );
  const protectedReceipt = Boolean(isExternalWait && agentId && (ev.notification_agent_ciphertext || hasSealedBackend));
  const projectionAllowed = Boolean(
    coreProjection &&
    coreProjection.state === 'opened' &&
    !conversationLocked &&
    !(agentId && receiptRevoked) &&
    (!conversationId || !ev.notification_conversation_id || ev.notification_conversation_id === conversationId) &&
    (!agentId || !boundAgentId || boundAgentId === agentId)
  );
  const decrypted = projectionAllowed && coreProjection.notification && typeof coreProjection.notification === 'object'
    ? waitNotificationDisplay(coreProjection.notification) : null;
  const protectedSummary = projectionAllowed && typeof coreProjection.summary === 'string' && coreProjection.summary
    ? coreProjection.summary : '';
  const encryptedConvReceipt = Boolean(isExternalWait && !protectedReceipt && (ev.notification_ciphertext || hasSealedBackend));
  const runState = protectedReceipt
    ? (
      conversationLocked || coreProjection?.state === 'needs_unlock' ? 'needs_unlock'
        : receiptRevoked || (boundAgentId != null && boundAgentId !== agentId) ? 'authorization_failed'
        : coreProjection?.run_status || ev.protected_run_status || null
    )
    : encryptedConvReceipt && (conversationLocked || coreProjection?.state === 'needs_unlock')
      ? 'conv_needs_unlock'
      : null;
  const runStatus = {
    needs_unlock: '解锁后可运行 Agent',
    conv_needs_unlock: '解锁后可查看网站文案',
    authorization_failed: 'Agent 授权已失效，请重新授权',
    execution_failed: 'Agent 执行失败',
    stopped: 'Agent 已停止',
  }[runState];
  const notification = (ev.notification_ciphertext || ev.notification_agent_ciphertext || hasSealedBackend) ? decrypted :
    isExternalWait && ev.notification && typeof ev.notification === 'object' ? ev.notification : null;
  const notificationTitle = typeof notification?.title === 'string' ? notification.title : '';
  const notificationSubtitle = typeof notification?.subtitle === 'string' ? notification.subtitle : '';
  const notificationLink = externalWaitLink(notification?.url, ev.origin);
  const xwState = String(ev.state || '').trim();
  const xwTitle = String(ev.phase || '') === 'registered'
    ? '网站任务等待已登记'
    : `网站任务${{ succeeded: '成功', failed: '失败', cancelled: '已被站点取消', revoked: '等待已撤销',
      expired: '等待中断', timed_out: '等待超时' }[xwState] || '等待结束'}`;
  const wxSession = String(ev.session_name || '').trim();
  // sender 原始串混了 [N] 序号前缀 + [You were mentioned] 标记 → 清洗成纯名字（被@徽章已下线，仅取名字）。
  const { name: wxSender } = parseWechatSender(ev.sender);
  const wxText = String(ev.text || '').trim();
  const wxPreview = String(ev.preview || '').trim();
  const wxBodyState = String(ev.body_state || '').trim();
  const wxObservedAt = String(ev.observed_at || '').trim();
  const wxBody =
    wxBodyState === 'ready' && wxText
      ? wxText
      : wxPreview || (wxBodyState === 'deferred' ? '(正文暂缺，节点没抢到微信窗口)' : '');
  const phase = String(ev.phase || '').trim();

  /** **只有明确的失败信号才算失败**，其余（含进行中、未知）一律中性。
   *
   *  从前是「不是 completed / exited 就算失败」——那是照"进程已退出"写的判据，它的世界里
   *  只有终态。浏览器下载带进来一个 running 中间态，于是「下载已开始」被整条染成红色，
   *  用户看到"一个失败一个成功"。反过来写之后，将来再加事件种类也不会被误伤。 */
  // 子 agent 完成/交接事件字段（三种执行体同构：flops=云端对话，claude/cursor=执行端 CLI）
  const saKind = String(ev.subagent_kind || ev.agent_type || '').trim().toLowerCase();
  const isAgyReceiptUnknown =
    isSubagentDone &&
    saKind === 'agy' &&
    (status.toLowerCase() === 'unknown' || ev.execution_status === 'unknown' || ev.result_state === 'receipt_unknown');

  const failed =
    !isWechat && // 微信消息不是"任务"，永远中性
    !isSubagentHandoff &&
    !isAgyReceiptUnknown &&
    (['interrupted', 'cancelled', 'canceled', 'failed', 'error'].includes(status.toLowerCase()) ||
      (typeof exitCode === 'number' && exitCode !== 0) ||
      // CLI 型子 agent 完成事件带 agent_ok（false = 没跑成，含被超时/打断掐掉）
      (isSubagentDone && ev.agent_ok === false));

  const dlFilename = typeof ev.download_filename === 'string' ? ev.download_filename.trim() : '';
  const dlSavePath = typeof ev.download_save_path === 'string' ? ev.download_save_path.trim() : '';
  const dlUrl = typeof ev.download_url === 'string' ? ev.download_url.trim() : '';
  const dlTotal = formatTaskBytes(ev.download_total_bytes);
  const dlReceived = formatTaskBytes(ev.download_received_bytes);

  const isCloudAgent = isSubagentDone && ['grok','flops'].includes(saKind);
  const saLabel = SUBAGENT_KIND_LABEL[saKind] || '子 agent';
  const saSession = String(ev.session_id || ev.child_conversation_id || '').trim();
  // 结论摘要：flops 走 summary（末条 assistant），CLI 走 result_text（stream-json 文本块拼接）
  // 加密对话（encrypted_content_only）：敏感字段仅存于已解密的 content 中，由此解析展示。
  const rawContent = typeof content === 'string' ? content.trim() : '';
  const encryptedSaParsed =
    isSubagentDone && ev.encrypted_content_only
      ? parseEncryptedSubagentDoneContent(rawContent, { locked: conversationLocked })
      : null;
  const saConclusion =
    String(ev.summary || ev.result_text || '').trim() ||
    (encryptedSaParsed?.conclusion || '');
  const saSubject =
    String(ev.title || ev.prompt_preview || ev.description || '').trim() ||
    (encryptedSaParsed?.title || '');
  const saErrorText =
    (ev.terminal_error && typeof ev.terminal_error === 'object'
      ? String(ev.terminal_error.message || ev.terminal_error.code || '').trim()
      : typeof ev.terminal_error === 'string'
        ? ev.terminal_error.trim()
        : '') ||
    (encryptedSaParsed?.errorText || '');
  const saEncryptedFallback =
    encryptedSaParsed && !saConclusion
      ? (encryptedSaParsed.fallbackBody || encryptedSaParsed.lockedNotice || '')
      : '';

  // 标题不再写死。下载事件分三态，子 agent 按执行体分标签，其余保持原文案。
  const title = isDownload
    ? phase === 'started'
      ? '浏览器下载已开始'
      : failed
        ? '浏览器下载未完成'
        : '浏览器下载完成'
    : isWechat
      ? wxSender || wxSession || '微信消息'
      : isSubagentHandoff
        ? `子 agent 已由其他对话续接 · ${saLabel}`
        : isSubagentDone
          ? isAgyReceiptUnknown
            ? `子 agent 回执未知 · ${saLabel}`
            : `子 agent ${failed ? '未完成' : '完成'} · ${saLabel}`
          : isExternalWait
            ? (notificationTitle || xwTitle)
            : '后台任务完成';

  // 中间那行「desc」槽位：后台命令用它显示 description，下载事件显示文件名，
  // 子 agent 显示它接的活（标题 / 委托 prompt 开头）——那是这类事件里最该一眼看到的东西。
  const desc = isDownload
    ? dlFilename
    : isWechat
      ? wxBody.replace(/\s+/g, ' ')
      : isSubagentHandoff
        ? '后续结果将发往新对话'
        : isSubagentDone
          ? saSubject
          : isExternalWait
            ? (notificationSubtitle || String(ev.origin || '') + (ev.title ? ' · ' + String(ev.title) : ''))
          : typeof ev.description === 'string'
            ? ev.description.trim()
            : '';
  const runtime = formatTaskRuntime(ev.runtime_seconds);
  const tail = !isCloudAgent && typeof ev.log_tail === 'string' ? ev.log_tail.trim() : '';
  // 右侧摘要：下载看字节数（exit_code / runtime 对它没有意义），子 agent 看会话短号 + 耗时。
  const summary = isDownload
    ? phase === 'started'
      ? dlTotal || '正在下载'
      : dlReceived && dlTotal
        ? `${dlReceived} / ${dlTotal}`
        : dlReceived || dlTotal || status
    : isWechat
      ? '' // 折叠头不显示群名/会话名（只在展开详情的字段组里给），保留发信人名+正文
      : (isSubagentDone || isSubagentHandoff)
        ? [saSession ? `会话 ${saSession.slice(0, 8)}` : '', runtime].filter(Boolean).join(' · ')
        : [exitCode != null ? `${status} (exit_code=${exitCode})` : status, runtime]
            .filter(Boolean)
            .join(' · ');
  const logVal = ev.log_path
    ? `${ev.log_path}${typeof ev.log_size_bytes === 'number' ? ` (${ev.log_size_bytes} bytes)` : ''}`
    : '';

  const copyText =
    typeof content === 'string' && content.trim()
      ? content
      : `${title} ${desc} ${summary}`.trim();
  const handleCopy = useCallback(async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(copyText);
      } else {
        const ta = document.createElement('textarea');
        ta.value = copyText;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore */
    }
  }, [copyText]);

  // 子 agent 完成通知的两个入口按钮先算好，供 head 决定箭头位置。
  // 「查看对话」：完成事件带 session_id + agent_type，够打开同一个弹窗
  // （flops 加密 child 的结论不随事件明文带出，点开弹窗由父对话解密补足查看体验）。
  const canOpenView =
    (isSubagentDone || isSubagentHandoff) && saSession && SUBAGENT_KIND_LABEL[saKind] && typeof onOpenSubagentView === 'function';
  const viewBtn = canOpenView ? (
    <button
      type="button"
      className="task-event-viewbtn"
      title="查看对话"
      aria-label="查看对话"
      onClick={(e) => {
        e.stopPropagation();
        onOpenSubagentView({
          agentType: saKind,
          sessionId: saSession,
          title: saLabel,
          ...(!isCloudAgent ? {deviceId:ev.device_id,cwd:ev.agent_cwd||ev.cwd} : {}),
        });
      }}
    >
      <Maximize2 size={13} strokeWidth={2} aria-hidden="true" />
    </button>
  ) : null;
  // 「打开原对话」：仅 flops（claude/cursor 会话不是 Flops 对话，无处可跳）+ 有 session_id。
  const canOpenConv =
    isSubagentDone && saSession && saKind === 'flops' && typeof onOpenConversation === 'function';
  const openBtn = canOpenConv ? (
    <button
      type="button"
      className="task-event-viewbtn"
      title="打开原对话"
      aria-label="打开原对话"
      onClick={(e) => {
        e.stopPropagation();
        onOpenConversation(saSession);
      }}
    >
      <ExternalLink size={13} strokeWidth={2} aria-hidden="true" />
    </button>
  ) : null;
  const hasHeadButtons = Boolean(viewBtn || openBtn);
  // 无按钮：箭头留在 head 内（原字符样式，不动）。
  const headCaret = (
    <span
      className={open ? 'task-event-caret task-event-caret--open' : 'task-event-caret'}
      aria-hidden="true"
    >
      ⌄
    </span>
  );
  // 有按钮：箭头做成独立图标按钮，与查看/打开同款（.task-event-viewbtn：灰色/白色、hover 浅底、
  // 24px 命中区），ChevronDown 展开旋转 180°（.is-open + CSS transition）。
  const caretBtn = (
    <button
      type="button"
      className={`task-event-viewbtn task-event-caretbtn${open ? ' is-open' : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        setOpen((v) => !v);
      }}
      title={open ? '收起' : '展开'}
      aria-label={open ? '收起' : '展开'}
      aria-expanded={open}
    >
      <ChevronDown size={14} strokeWidth={2} aria-hidden="true" />
    </button>
  );

  const primaryStatus = runStatus || (!(isSubagentDone || isSubagentHandoff) ? summary : '');
  const secondaryStatus = primaryStatus === summary ? '' : summary;
  const cloudLabel = isCloudAgent ? '云端 Agent' : '';
  const headLabel = [title, cloudLabel, desc, secondaryStatus, primaryStatus].filter(Boolean).join(' · ');

  const head = (
    <button
      type="button"
      className={variant === 'trigger' ? 'task-event-head task-event-head--trigger' : 'task-event-head'}
      onClick={() => setOpen((v) => !v)}
      aria-expanded={open}
      title={headLabel}
      aria-label={headLabel}
    >
      {isWechat ? (
        <span className="task-event-wxicon" aria-hidden="true">
          <WechatIcon />
        </span>
      ) : (
        <span className="task-event-dot" aria-hidden="true" />
      )}
      <span className="task-event-text">
        <span className="task-event-main">
          <span className="task-event-title">{title}</span>
          {(cloudLabel || desc || secondaryStatus) && (
            <span className="task-event-preview">
              {cloudLabel && <span className="tool-card-cloud-agent task-event-cloud"><Cloud size={12} aria-hidden="true" />{cloudLabel}</span>}
              {desc && <span className="task-event-desc">{desc}</span>}
              {secondaryStatus && <span className="task-event-status">{secondaryStatus}</span>}
            </span>
          )}
        </span>
        {primaryStatus && <span className="task-event-status task-event-status--primary" role={runStatus ? 'status' : undefined}>{primaryStatus}</span>}
      </span>
      {hasHeadButtons ? null : headCaret}
    </button>
  );

  // 有入口按钮时：head(标题…摘要, flex:1) + 紧凑按钮组（打开原对话 / 查看对话 / 箭头，箭头最右）；
  // 否则头部原样。按钮组用 .task-event-actions 收拢（小间距），与 head 之间由 headrow 的 gap 拉开。
  const headBlock = hasHeadButtons ? (
    <div className="task-event-headrow">
      {head}
      <span className="task-event-actions">
        {openBtn}
        {viewBtn}
        {caretBtn}
      </span>
    </div>
  ) : (
    head
  );

  // 展开区按事件种类换字段组：exec 的 command/cwd/log 对下载毫无意义，而下载真正要给人看的
  // 是「文件叫什么、多大、存到哪、从哪来」——尤其**保存路径**，那是用户点开这张卡的首要目的。
  const bodyFields = isDownload ? (
    <>
      <TaskEventField label="文件" value={dlFilename} mono />
      <TaskEventField
        label={phase === 'started' ? '大小' : '已接收'}
        value={
          phase === 'started'
            ? dlTotal
            : dlReceived && dlTotal
              ? `${dlReceived} / ${dlTotal}`
              : dlReceived || dlTotal
        }
      />
      <TaskEventField label={phase === 'started' ? '将保存到' : '保存在'} value={dlSavePath} mono />
      <TaskEventField label="来源" value={dlUrl} mono />
      <TaskEventField label="device_id" value={ev.device_id} mono />
      <TaskEventField label="ended_at" value={ev.ended_at} />
    </>
  ) : isWechat ? (
    <>
      <TaskEventField label="会话" value={wxSession} />
      <TaskEventField label="发信人" value={wxSender} />
      <TaskEventField label="时间" value={wxObservedAt} />
    </>
  ) : isSubagentHandoff ? (
    <>
      <TaskEventField label="子 agent" value={saLabel} />
      <TaskEventField label="session_id" value={saSession} mono />
      <TaskEventField label="task_id" value={ev.task_id} mono />
      <TaskEventField label="状态" value="已由其他对话续接，后续结果将发往新对话" />
      <TaskEventField label="device_id" value={ev.device_id} mono />
      <TaskEventField label="交接时间" value={ev.observed_at || ev.ended_at} />
    </>
  ) : isSubagentDone ? (
    <>
      <TaskEventField label="子 agent" value={saLabel} />
      <TaskEventField label="session_id" value={saSession} mono />
      <TaskEventField label="task_id" value={ev.task_id} mono />
      <TaskEventField label="模型" value={ev.model} mono />
      {!isCloudAgent && <><TaskEventField label="cwd" value={ev.agent_cwd || ev.cwd} mono />
      <TaskEventField label="log" value={logVal} mono />
      <TaskEventField label="device_id" value={ev.device_id} mono /></>}
      <TaskEventField label="后台工具" value={ev.background_tools_pending ? '回合结束时仍有后台工具在执行' : ''} />
      <TaskEventField label="错误" value={saErrorText} />
      <TaskEventField label="完成时间" value={ev.observed_at || ev.ended_at} />
    </>
  ) : (
    <>
      <TaskEventField label="task_id" value={ev.task_id} mono />
      <TaskEventField label="command" value={ev.command} mono />
      <TaskEventField label="cwd" value={ev.cwd} mono />
      <TaskEventField label="log" value={logVal} mono />
      <TaskEventField label="device_id" value={ev.device_id} mono />
      <TaskEventField label="ended_at" value={ev.ended_at} />
    </>
  );

  const hint = isDownload
    ? failed
      ? '下载没有正常结束。可以重新触发一次，或改用命令行下载。'
      : '文件已经在执行端本机，可直接用 local_read_file 处理它。'
    : isWechat
      ? '这条来自你挂的微信监听器。要回复用 resource_node_wechat_send；不再监听用 resource_node_wechat_unwatch。'
      : isSubagentHandoff
        ? '该子 agent 会话已由其他对话续接，后续结果将发往新对话（不代表任务已完成）。'
        : isSubagentDone
        ? `看完整过程用 subagent_get_session(agent_type="${saKind || '…'}", session_id="${saSession || '…'}")；要它接着做用 subagent_continue。`
        : '完整输出用 local_read_file 读 log 路径（支持 offset/limit 分页）。';

  /** 兜底：将来出现我们还没写字段组的新 kind 时，直接把正文原样显示出来，
   *  免得卡片展开是一片空白（正文本来就是给人读的）。已知的几类不走这条。 */
  const unknownKind = !!kind && !isDownload && !isSubagentDone && !isSubagentHandoff && !isWechat;

  async function revokeWait() {
    setRevokeState('pending');
    try {
      const response = await fetchDesktopApi(`/api/cobrowser/waits/${encodeURIComponent(ev.wait_id)}/revoke`, { method: 'POST' });
      if (!response.ok) throw new Error('revoke failed');
      const receipt = await response.json();
      setRevokeState(receipt.state === 'revoked' ? 'revoked' : 'ended');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('flopsWaitAuthorizationChanged', {
          detail: { conversationId, waitId: ev.wait_id },
        }));
      }
    } catch {
      setRevokeState('error');
    }
  }

  const revokeButton = isExternalWait && phase === 'registered' && ev.wait_id && (
    <div className="task-event-hint">
      {revokeState === 'revoked' ? '等待已撤销' : revokeState === 'ended' ? '等待已结束' : (
        <>
          <button type="button" disabled={revokeState === 'pending'} onClick={() => void revokeWait()}>
            {revokeState === 'pending' ? '正在撤销…' : '撤销等待'}
          </button>
          {revokeState === 'error' && <span role="status"> 撤销失败，请重试</span>}
        </>
      )}
    </div>
  );

  const body = open ? (
    <div className={variant === 'trigger' ? 'task-event-body task-event-body--trigger' : 'task-event-body'}>
      {unknownKind && rawContent ? (
        <pre className="task-event-tail">{rawContent}</pre>
      ) : (
        <>
          {bodyFields}
          {protectedSummary && <div className="task-event-detail">{protectedSummary}</div>}
          {notificationLink && (
            <button type="button" onClick={() => { void window.flopsCore?.openExternal(notificationLink); }}>
              打开站点结果页
            </button>
          )}
          {isWechat && (wxText || wxPreview) ? (
            <div className="task-event-tailwrap">
              <span className="task-event-key">{wxBodyState === 'ready' && wxText ? '正文' : '会话摘要'}</span>
              <div className="task-event-conclusion">{wxText || wxPreview}</div>
            </div>
          ) : null}
          {isSubagentDone && saConclusion ? (
            <div className="task-event-tailwrap">
              <span className="task-event-key">它的结论</span>
              <div className="task-event-conclusion">{saConclusion}</div>
            </div>
          ) : null}
          {isSubagentDone && !saConclusion && saEncryptedFallback ? (
            <div className="task-event-tailwrap">
              <span className="task-event-key">完成详情</span>
              <div className="task-event-conclusion">{saEncryptedFallback}</div>
            </div>
          ) : null}
          {/* 子 agent 的 log 尾部是原始 stream-json，有结论时没必要再摆一遍；没结论
              （多半是没跑成）才放出来当诊断线索。 */}
          {tail && !(isSubagentDone && saConclusion) ? (
            <div className="task-event-tailwrap">
              <span className="task-event-key">
                输出片段（log 尾部）{ev.log_tail_truncated ? ' · 已截断' : ''}
              </span>
              <pre className="task-event-tail">{tail}</pre>
            </div>
          ) : null}
          <div className="task-event-hint">{hint}</div>
        </>
      )}
      {revokeButton}
    </div>
  ) : null;

  // 触发：对齐用户消息排版（右对齐 / 黑底 / 同 max-width / 顶部时间 / 底部小操作按钮）
  if (variant === 'trigger') {
    const timeStr = ev.ended_at ? formatMessageTime(ev.ended_at) : '';
    return (
      <>
      <div className="user-bubble-wrap task-event-trigger-wrap">
        {timeStr ? <div className="user-message-time">{timeStr}</div> : null}
        <div
          className={
            failed
              ? 'bubble user-bubble task-event-trigger-bubble task-event-trigger-bubble--failed'
              : 'bubble user-bubble task-event-trigger-bubble'
          }
        >
          {headBlock}
          {notification && <div className="task-event-hint">Flops · {xwTitle} · 来源 {ev.origin}</div>}
          {body}
        </div>
        <div className="user-bubble-toolbar" aria-label="后台任务操作">
          <button
            type="button"
            className="markdown-copy-btn"
            onClick={() => void handleCopy()}
            title={copied ? '已复制' : '复制'}
            aria-label={copied ? '已复制' : '复制后台任务详情'}
          >
            {copied ? <CopiedCheckIcon /> : <CopyIcon />}
          </button>
          {typeof onReprocess === 'function' ? (
            <button
              type="button"
              className="markdown-copy-btn"
              onClick={onReprocess}
              disabled={!!reprocessDisabled}
              title="重新处理"
              aria-label="重新处理该后台事件"
            >
              <ReplayIcon />
            </button>
          ) : null}
        </div>
      </div>
      </>
    );
  }

  // 穿插：保持灰色全宽 inline
  return (
    <>
    <div className={failed ? 'task-event-row task-event-row--failed' : 'task-event-row'}>
      {headBlock}
      {notification && <div className="task-event-hint">Flops · {xwTitle} · 来源 {ev.origin}</div>}
      {body}
    </div>
    </>
  );
}
