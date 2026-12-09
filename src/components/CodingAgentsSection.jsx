import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import AgyLogin from "./AgyLogin";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry";
import { List, Settings, SquareTerminal, X } from "lucide-react";
import { bridgeEligibilityHint, configRequest, currentProxyMode, modeLabels, modeOptions } from "../lib/codingAgentPresentation.mjs";

const DEFAULT_LOCAL_PROXY_URL = "http://127.0.0.1:7890";

const bridgeLabels = { checking: "检查中", available: "TLS 可用", unavailable: "不可用", unverified: "未验证" };
const bridgeReasons = {
  probe_passed: "经会员桥完成了业务入口的 TLS 握手和证书校验。",
  probe_stale: "上次验证已超过两分钟。",
  failure_stale: "上次失败已超过三分钟，当前出口尚未验证。",
  relay_ready: "该入口已通过桥接授权并建立 CONNECT，目标 TLS 尚未重新验证。",
  relay_stale: "上次 CONNECT 观测已超过两分钟，当前出口尚未验证。",
  not_checked: "当前没有出口验证结果。",
  probe_timeout: "出口探测超时。",
  connect_failed: "最近一次代理连接未能建立。",
  account_status_failed: "Core 未能读取 Flops 会员资格或服务状态。",
  relay_connect_failed: "Core 未能建立 Flops 桥接中继连接。",
  tls_failed: "探测目标的 TLS 握手或证书验证失败。",
  alternate_unverified: "一个已检查的业务入口不可用，其他入口待确认。",
  listener_unavailable: "Core 的本地会员桥监听不可用。",
  session_changed: "Core 登录已失效或账号已切换。",
  tunnel_disconnected: "观察到会员桥隧道异常中断。",
  session_expired: "会员桥隧道已达到使用时限。",
  revoked: "服务端撤销了隧道授权，或未能复核授权。",
  invalid_token: "Flops 登录已失效。",
  membership_required: "当前账号没有会员桥权限。",
  eligibility_unknown: "暂时无法确认会员资格。",
  bridge_unavailable: "服务配置或 Core 本地监听不可用。",
  bridge_unsupported: "当前 Core 或 CLI 不支持此会员桥配置。",
  proxy_conflict: "现有 CLI 代理配置有冲突。",
  target_denied: "服务端策略拒绝了探测目标。",
  quota_exceeded: "已达到会员桥流量限额。",
  busy: "会员桥连接数已达到上限。",
  upstream_unavailable: "最近一次连接的服务端出口未能打开。",
  service_unavailable: "会员桥服务暂不可用。",
  protocol_error: "观察到会员桥协议错误。",
  control_unavailable: "Core 控制连接不可用，无法读取桥接观测。",
  control_timeout: "读取 Core 状态超时，当前出口未验证。",
  login_unavailable: "当前终端会话不可用，无法读取桥接观测。",
};

function BridgeStatus({ status, name }) {
  const checkedAt = Number.isFinite(status.checked_at) ? new Date(status.checked_at * 1000).toLocaleString() : null;
  const source = { probe: "TLS 预检", tunnel: "Core 隧道观测", relay_ready: "桥接 CONNECT", local: "Core 本机检查" }[status.source];
  const hasTargetTunnel = status.open_target_tunnels > 0;
  const hasOtherTunnel = status.open_other_tunnels > 0;
  const label = status.state === "unavailable" && ["probe", "tunnel"].includes(status.source)
    ? "近期连接失败"
    : status.state === "unverified" && hasTargetTunnel ? "有已建立隧道"
    : status.state === "unverified" && hasOtherTunnel ? "其他目标有隧道"
    : bridgeLabels[status.state] || bridgeLabels.unverified;
  return <details className="agy-bridge-status">
    <summary aria-live="polite">会员桥接 · {label}</summary>
    <div className="agy-bridge-details">
      <p>{bridgeReasons[status.reason] || (status.state === "checking" ? "正在验证出口。" : "当前无法确认出口状态。")}</p>
      {status.observed_reason && bridgeReasons[status.observed_reason] && <p>上次观察 · {bridgeReasons[status.observed_reason]}</p>}
      {source && <p>来源 · {source}</p>}
      <p>检查或观测时间 {checkedAt || "—"}</p>
      {status.target && <p>最近观测目标 {status.target}</p>}
      {Number.isInteger(status.open_target_tunnels) && <p>
        此监听已建立隧道 · 预检目标 {status.open_target_tunnels} 条 · 其他目标 {status.open_other_tunnels} 条
      </p>}
      {(hasTargetTunnel || hasOtherTunnel) && <p>
        隧道数是 Core 监听观测，无法确认属于此终端、仍在传输或目标 TLS 仍可达。
      </p>}
      <p>检查 {name === "AGY" ? "AGY 的 Google Cloud Code 入口" : `${name} 的业务入口`}。TLS 可达性不代表 {name} 已授权或模型可用。</p>
    </div>
  </details>;
}

const errorLabels = {
  control_unavailable: "当前 Core 不支持 Coding Agent 管理。更新并重启 Core 后可用。",
  control_untrusted: "Core 本机控制通道权限异常。",
  control_timeout: "Core 响应超时，请重试。",
  revision_conflict: "配置在别处已更新。请刷新后重试。",
  proxy_conflict: "已有代理配置与所选档位冲突。请检查现有配置。",
  invalid_proxy_url: "请输入不含账号密码的 HTTP 或 HTTPS 代理地址。",
  membership_required: "当前账号没有会员桥接权限。",
  eligibility_unknown: "暂时无法确认会员资格。",
  bridge_unavailable: "会员桥接暂不可用。",
  bridge_unsupported: "当前环境无法启用会员桥接，请刷新配置查看原因。",
  install_busy: "已有 Coding Agent 正在安装。",
  install_failed: "安装失败，请检查网络及安装权限。",
  installed_not_discoverable: "安装脚本已完成，但 Core 尚未在 PATH 中找到可用的 CLI。",
};

const phaseLabels = {
  queued: "等待安装",
  downloading: "正在下载官方安装脚本",
  executing: "正在运行安装脚本",
  probing: "正在检查 CLI",
  complete: "安装完成",
};

function failure(reply) {
  return [errorLabels[reply?.error], reply?.message].filter(Boolean).join(" ") || "操作失败";
}

const agentNames = new Map([
  ["codex", "Codex"],
  ["claude", "Claude"],
  ["cursor", "Cursor"],
  ["agy", "AGY"],
]);

const loginCommands = { codex: "codex login", claude: "claude", cursor: "cursor-agent login" };

const interruptReasons = {
  interrupt_unconfirmed: "输入已发送，等收到可定位的轮次后才能安全打断。",
  multiple_tasks: "此会话关联多个任务，暂不能安全地单独打断。",
  interrupt_unsupported: "当前执行方式无法安全地单独打断。",
  session_not_running: "任务已经结束或发生变化，请查看最新列表。",
  session_changed: "账号已切换，未发送打断。",
  interrupt_uncertain: "打断送达情况未确认，请等待任务状态更新。",
  interrupt_failed: "打断请求失败，任务可能仍在运行。",
  not_logged_in: "请登录 Flops 后再打断任务。",
};

function RunningSessionsDialog({ api, agent, name, dialog, id, onClose }) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState("");
  const requests = useRef(new Map());
  const readEpoch = useRef(0);
  const [actions, setActions] = useState({});
  const [notice, setNotice] = useState("");
  const interrupt = async session => {
    if (!session.can_interrupt || requests.current.has(session.id)) return;
    requests.current.set(session.id, "sending");
    readEpoch.current += 1;
    setActions(previous => ({ ...previous, [session.id]: "sending" }));
    setNotice("");
    try {
      const reply = await api.interrupt(agent, session.id);
      if (!reply?.ok) {
        if (reply?.error === "interrupt_uncertain") {
          requests.current.set(session.id, "requested");
          setActions(previous => ({ ...previous, [session.id]: "requested" }));
          setNotice(interruptReasons.interrupt_uncertain);
          return;
        }
        throw new Error(interruptReasons[reply?.error] || interruptReasons.interrupt_failed);
      }
      requests.current.set(session.id, "requested");
      setActions(previous => ({ ...previous, [session.id]: "requested" }));
    } catch (err) {
      requests.current.delete(session.id);
      setActions(previous => ({ ...previous, [session.id]: undefined }));
      setNotice(err.message);
    } finally {
      readEpoch.current += 1;
    }
  };
  useEffect(() => {
    let active = true;
    let timer;
    async function refresh() {
      const epoch = readEpoch.current;
      try {
        const reply = await api.listRunning?.(agent);
        if (!reply?.ok) {
          const code = reply?.error;
          throw new Error(!reply || code === "unknown_op" || code === "unsupported_operation"
            ? "当前 Core 不支持运行会话列表，请更新 Core。"
            : code === "not_logged_in" ? "请登录 Flops 后查看运行会话。"
            : "暂时无法读取运行会话。");
        }
        if (active && epoch === readEpoch.current) {
          const sessions = reply.result.sessions;
          setSnapshot(sessions);
          for (const session of sessions) {
            if (session.interrupt_error && requests.current.get(session.id) !== "sending") {
              requests.current.delete(session.id);
              setActions(previous => ({ ...previous, [session.id]: undefined }));
              setNotice(interruptReasons[session.interrupt_error] || interruptReasons.interrupt_failed);
            }
          }
          setError("");
        }
      } catch (err) {
        if (active && epoch === readEpoch.current) {
          setSnapshot(null);
          setError(err.message);
        }
      } finally {
        if (active) timer = setTimeout(refresh, 3000);
      }
    }
    dialog.current.showModal();
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [api, agent, dialog]);

  return <dialog ref={dialog} className="coding-agent-dialog" aria-labelledby={id} onClose={onClose}>
    <header className="coding-agent-dialog-header">
      <h3 id={id}>{name} 运行会话</h3>
      <button type="button" className="coding-agent-button coding-agent-icon-button"
        aria-label="关闭运行会话" onClick={() => dialog.current.close()}><X size={16} aria-hidden="true" /></button>
    </header>
    <p className="executor-hint-line">当前设备 · 当前 Flops 账号 · 仅显示归属可确认的活动</p>
    {notice && <p role="alert" className="executor-hint-line">{notice}</p>}
    {error ? <p role="alert" className="executor-hint-line">{error}</p>
      : !snapshot ? <p role="status" className="executor-hint-line">正在读取…</p>
      : !snapshot.length ? <p role="status" className="executor-hint-line">当前没有运行会话或已打开的终端。</p>
      : <ul className="coding-agent-running-list">
        {snapshot.map(session => {
          const terminal = session.source === "terminal";
          const type = terminal ? "交互终端" : session.foreground && session.background ? "前台与后台子代理"
            : session.background ? "后台子代理" : "前台子代理";
          const action = actions[session.id];
          const requested = action === "requested" || session.interrupt_reason === "interrupt_pending";
          const state = terminal ? "终端已打开" : requested ? "等待结束"
            : session.interrupt_reason === "interrupt_unconfirmed" ? "等待轮次"
            : session.state === "starting" ? "启动中" : "执行中";
          const reason = requested ? "已请求打断，等待执行端报告终态。"
            : interruptReasons[session.interrupt_reason] || "打断此子代理任务";
          const started = new Date(session.started_at * 1000);
          return <li key={session.id} className="coding-agent-row">
            <strong>{type}</strong><span>{state}</span>
            <time dateTime={started.toISOString()} title={started.toLocaleString()}>
              {started.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </time>
            {!terminal && <button type="button" className="coding-agent-button coding-agent-interrupt"
              disabled={!api.interrupt || !session.can_interrupt || Boolean(action)} title={reason}
              onClick={() => void interrupt(session)}>{action === "sending" ? "发送中…" : "打断"}</button>}
          </li>;
        })}
      </ul>}
  </dialog>;
}

function CodingAgentRow({ api, item, accountKey }) {
  const id = useId();
  const dialog = useRef(null);
  const runningDialog = useRef(null);
  const [showRunning, setShowRunning] = useState(false);
  const installKey = useRef(null);
  const [loginStep, setLoginStep] = useState(false);
  const [interactiveLogin, setInteractiveLogin] = useState(false);
  useBrowserOcclusionClaim(interactiveLogin || showRunning);
  const agent = item.agent_id;
  const isAgy = agent === "agy";
  const supportsAgentTerminal = item.terminal_supported === true;
  const supportsLogin = typeof api.login === "function" && (supportsAgentTerminal || (isAgy && item.login_supported));
  const name = agentNames.get(agent);
  const [availableAfterInstall, setAvailableAfterInstall] = useState(false);
  const installed = item.available || availableAfterInstall;
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState("");
  const [explicitMode, setExplicitMode] = useState(false);
  const [localDraft, setLocalDraft] = useState(null);
  const input = localDraft ?? "";
  const [loading, setLoading] = useState(installed);
  const [readError, setReadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState(null);
  const [pollError, setPollError] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [bridgeStatus, setBridgeStatus] = useState({ state: "checking" });
  const updateBridgeStatus = useCallback(next => setBridgeStatus(previous => {
    if (Number.isSafeInteger(previous.sequence)) {
      if (!Number.isSafeInteger(next.sequence)) return { ...next, sequence: previous.sequence };
      if (next.sequence <= previous.sequence) return previous;
    }
    return next;
  }), []);
  const showBridgeStatus = config?.configured_mode === "member";

  const adopt = useCallback(next => {
    setConfig(next);
    setMode(currentProxyMode(next));
    setExplicitMode(false);
    setLocalDraft(next.proxy_url || null);
  }, []);

  useEffect(() => {
    if (!installed) return;
    let active = true;
    setLoading(true);
    setReadError("");
    setError("");
    api.getConfig(agent).then(reply => {
      if (!reply?.ok) throw new Error(failure(reply));
      if (active) {
        adopt(reply.result);
      }
    }).catch(err => {
      if (active) {
        setConfig(null);
        setReadError(err.message);
      }
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [api, agent, installed, refresh, adopt]);

  useEffect(() => {
    if (job?.state !== "running" || pollError) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const reply = await api.installStatus(job.job_id);
        if (!reply?.ok) throw new Error(failure(reply));
        if (!active) return;
        const next = reply.result;
        setJob(next);
        if (next.state === "succeeded") {
          setAvailableAfterInstall(true);
          setLoginStep(!isAgy);
          setStatus(next.skipped ? "CLI 已安装" : "安装完成");
        } else if (next.state === "failed") {
          installKey.current = null;
          setError(failure(next));
        }
      } catch (err) {
        if (active) setPollError(err.message);
      }
    }, 500);
    return () => { active = false; clearTimeout(timer); };
  }, [api, job, pollError, isAgy]);

  const options = modeOptions(config, item.label || name);
  const currentMode = currentProxyMode(config);
  const modeAllowed = options.some(option => option.value === mode && !option.disabled);
  const dirty = Boolean(config && (mode !== currentMode || (config.configured_mode === "legacy" && explicitMode) || (mode === "member" && config.member_config_pending) ||
    (mode === "local" && input.trim() !== (config.proxy_url || ""))));
  const needsReplacement = Boolean(config?.has_http_proxy && dirty &&
    (mode !== "local" || !config.proxy_url || input.trim() !== config.proxy_url));
  const canSave = Boolean(dirty && !loading && !saving && modeAllowed &&
    (mode !== "local" || input.trim()));

  const save = async event => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      const reply = await api.updateConfig(agent, configRequest(config, mode, input, needsReplacement));
      if (!reply?.ok) throw new Error(failure(reply));
      adopt(reply.result);
      setStatus("已保存，新进程将应用此配置。");
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const install = async () => {
    setStarting(true);
    setError("");
    setStatus("");
    try {
      installKey.current ||= crypto.randomUUID();
      const reply = await api.startInstall(agent, { idempotency_key: installKey.current });
      if (!reply?.ok) throw new Error(failure(reply));
      setJob(reply.result);
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  };

  const running = starting || job?.state === "running";
  const bridgeReason = options.find(option => option.reason)?.reason;
  const terminalDisabledReason = !installed ? "安装 CLI 后即可打开终端。"
    : !supportsLogin ? "当前 Core 不支持此内置终端，请更新并重启 Core。"
    : loading || saving ? "正在处理代理配置，请稍候。"
    : !config ? "无法读取代理配置，请刷新配置。"
    : dirty ? "保存所选代理后即可打开终端。"
    : config.effective_mode === "blocked" && !showBridgeStatus ? "已保存的代理档位当前不可用，请检查配置。"
    : "";
  const openTerminal = () => {
    if (terminalDisabledReason) return;
    if (!dialog.current.open) dialog.current.showModal();
    setStatus("");
    setError("");
    setBridgeStatus({ state: "checking" });
    setInteractiveLogin(true);
  };
  const terminalButton = (descriptionId) => (
    <button type="button" className="coding-agent-button coding-agent-icon-button"
      aria-label={`打开 ${name} 终端`} title={terminalDisabledReason || `打开 ${name} 终端`}
      disabled={Boolean(terminalDisabledReason)} aria-describedby={descriptionId} onClick={openTerminal}>
      <SquareTerminal size={16} aria-hidden="true" />
    </button>
  );
  return (
    <article className="coding-agent-row" aria-labelledby={id} data-agent={agent}>
      <div className="coding-agent-heading">
        <h3 id={id}>{name}</h3>
        <span className="coding-agent-badge" data-installed={installed}>{installed ? "已安装" : "未安装"}</span>
        {installed && (
          <span className="coding-agent-current">
            当前代理 · <strong>{loading ? "读取中…" : readError ? "读取失败" : modeLabels[currentMode] || "未能确定"}</strong>
            {config?.effective_mode === "blocked" && "（不可用）"}
          </span>
        )}
      </div>
      <div className="coding-agent-card-actions">
        <button type="button" className="coding-agent-button coding-agent-icon-button"
          aria-label={`查看 ${name} 运行会话`} title={`查看 ${name} 运行会话`} aria-haspopup="dialog"
          onClick={() => setShowRunning(true)}>
          <List size={16} aria-hidden="true" />
        </button>
        {installed && (supportsAgentTerminal || (isAgy && item.login_supported)) && terminalButton()}
        {installed && <button type="button" className="coding-agent-button coding-agent-icon-button"
          aria-label={`配置 ${name}`} onClick={() => dialog.current.showModal()}>
          <Settings size={15} aria-hidden="true" />
        </button>}
      </div>
      {!installed && (
        <button type="button" className="coding-agent-button coding-agent-open"
          aria-label={`设置 ${name}`} onClick={() => dialog.current.showModal()}>
          {running ? "查看安装进度" : "开始设置"}
        </button>
      )}
      {showRunning && <RunningSessionsDialog key={accountKey} api={api} agent={agent} name={name} dialog={runningDialog}
        id={`${id}-running`} onClose={() => setShowRunning(false)} />}
      <dialog ref={dialog} className={`coding-agent-dialog${interactiveLogin ? " coding-agent-login-dialog" : ""}`}
        onClose={() => setInteractiveLogin(false)} aria-labelledby={`${id}-dialog`}>
        <header className="coding-agent-dialog-header">
          <div className="coding-agent-dialog-title">
            <h3 id={`${id}-dialog`}>{interactiveLogin ? `${name} 终端` : installed && !loginStep ? `配置 ${name}` : `设置 ${name}`}</h3>
            {!interactiveLogin && terminalButton(
              terminalDisabledReason && installed && !loading ? `${id}-terminal-status` : undefined
            )}
          </div>
          {interactiveLogin && showBridgeStatus && <BridgeStatus status={bridgeStatus} name={name} />}
          <button type="button" className="coding-agent-button coding-agent-icon-button" aria-label={`关闭 ${name} 设置`}
            onClick={() => dialog.current.close()}><X size={16} aria-hidden="true" /></button>
        </header>
        {!interactiveLogin && terminalDisabledReason && installed && !loading && (
          <p id={`${id}-terminal-status`} className="executor-hint-line">{terminalDisabledReason}</p>
        )}
        {interactiveLogin ? <AgyLogin api={api} agent={supportsAgentTerminal ? agent : undefined} name={name}
          onBridgeStatus={showBridgeStatus ? updateBridgeStatus : undefined} /> : loginStep ? (
          <div className="coding-agent-flow">
            <p className="coding-agent-step">第 2 步 · 登录供应商</p>
            <p>CLI 已可用。请在终端运行 <code>{loginCommands[agent]}</code>，按提示登录或确认已有会话。Core 无法确认供应商登录状态。</p>
            <button type="button" className="coding-agent-button coding-agent-primary" onClick={() => setLoginStep(false)}>继续配置代理</button>
          </div>
        ) : installed ? (
        <form className="coding-agent-settings" onSubmit={save}>
          {availableAfterInstall && !isAgy && <p className="coding-agent-step">第 3 步 · 配置代理</p>}
          {loading && <p role="status" className="executor-hint-line">正在读取代理配置…</p>}
          {readError && <p role="alert" className="executor-hint-line executor-hint-line--warn coding-agent-feedback">{readError}</p>}
          {config && !loading && (
            <>
              <div className="coding-agent-modes" role="radiogroup" aria-label={`${name} 代理模式`}>
                {options.map(option => (
                  <label key={option.value} className="coding-agent-segment">
                    <input type="radio" name={`${id}-mode`} value={option.value}
                      checked={mode === option.value} disabled={loading || saving || option.disabled}
                      aria-describedby={option.reason ? `${id}-bridge` : undefined}
                      onClick={() => setExplicitMode(true)}
                      onChange={() => {
                        setMode(option.value);
                        setExplicitMode(true);
                        setStatus("");
                        if (option.value === "local") {
                          setLocalDraft(previous => previous ?? DEFAULT_LOCAL_PROXY_URL);
                        }
                      }} />
                    <span>{option.label}</span>
                  </label>
                ))}
              </div>
              {!currentMode && <p className="executor-hint-line executor-hint-line--warn">
                {config.configured_mode === "legacy" && !Object.hasOwn(config, "display_mode")
                  ? "当前 Core 无法识别旧配置的实际档位。"
                  : "无法确定当前代理档位。现有配置会保留，直到你选择档位并保存。"}
              </p>}
              {currentMode && config.configured_mode === "legacy" && (
                <p className="executor-hint-line">来自现有配置。此档位尚未由 Flops 保存，启动时仍沿用原有规则。</p>
              )}
              {config.effective_mode === "blocked" && (
                <p className="executor-hint-line executor-hint-line--warn">已保存的代理档位当前不可用。</p>
              )}
              {agent === "claude" && mode === "member" && config.bridge_enforcement === "sandbox" && (
                <p className="executor-hint-line">保存后，Claude 的代理配置会指向 Flops 本机会员桥。代理请求需要 Core 在运行。</p>
              )}
              {mode === "member" && config.bridge_enforcement === "process_proxy" && (
                <p className="executor-hint-line">
                  {config.member_local_bypass
                    ? "Flops 为新进程设置会员代理。支持代理例外的工具可直连本机和局域网。CLI 直连不受 Flops 系统级拦截。"
                    : "Flops 会为受管进程设置会员代理。CLI 自行发起的直连不受系统级拦截。"}
                </p>
              )}
              {mode === "member" && config.bridge_enforcement === "process_proxy" &&
                window.flopsCore?.platform === "win32" && (agent === "claude" || agent === "codex") && (
                  <p className="executor-hint-line">Windows 试用功能，仅适用于 Flops 发起的新进程。请使用现有 CLI 账号授权。</p>
              )}
              {agent === "cursor" && mode === "member" && (
                <p className="executor-hint-line">Cursor 会员桥接试用，适用于 Flops 新启动的 CLI。浏览器登录使用浏览器自己的网络设置。</p>
              )}
              {bridgeReason && <p id={`${id}-bridge`} className="executor-hint-line">{bridgeReason}</p>}
              {bridgeEligibilityHint(config.eligibility) && (
                <p className="executor-hint-line">{bridgeEligibilityHint(config.eligibility)}</p>
              )}
              {config.conflicts?.includes("bridge_unavailable") && (
                <p className="executor-hint-line executor-hint-line--warn">本机会员桥接当前不可用，请刷新配置后重试。</p>
              )}
              {mode === "local" && (
                <label className="coding-agent-address">
                  <span>HTTP / HTTPS 代理</span>
                  <input className="executor-config-input" value={input} placeholder={DEFAULT_LOCAL_PROXY_URL}
                    aria-invalid={!input.trim()} aria-describedby={!input.trim() ? `${id}-proxy-required` : undefined}
                    disabled={loading || saving} maxLength={1024} onChange={event => {
                      setLocalDraft(event.target.value);
                      setStatus("");
                    }} />
                  {!input.trim() && <span id={`${id}-proxy-required`} className="executor-hint-line executor-hint-line--warn">
                    {errorLabels.invalid_proxy_url}
                  </span>}
                </label>
              )}
              {mode === "local" && needsReplacement && (
                <p className="executor-hint-line executor-hint-line--warn">保存将替换此 CLI 已有的 HTTP / HTTPS 代理值。</p>
              )}
              {config.conflicts?.includes("existing_http_proxy_values") &&
                <p className="executor-hint-line executor-hint-line--warn">已有代理值不同或含需手动检查的内容。</p>}
              {config.conflicts?.includes("native_all_proxy") &&
                <p className="executor-hint-line executor-hint-line--warn">原生配置中的 ALL_PROXY 可能与所选档位冲突。</p>}
              {config.conflicts?.includes("native_no_proxy") && config.eligibility === "eligible" &&
                <p className="executor-hint-line">原生配置有 NO_PROXY 绕过项，会员桥接需要先解决冲突。</p>}
            </>
          )}
          <div className="coding-agent-actions">
            {config && <button type="submit" className="coding-agent-button" disabled={!canSave}>
              {saving ? "保存中…" : "保存"}
            </button>}
            <button type="button" className="coding-agent-button coding-agent-secondary" disabled={loading || saving}
              onClick={() => { setStatus(""); setRefresh(value => value + 1); }}>刷新配置</button>
          </div>
        </form>
      ) : (
        <div className="coding-agent-flow">
          <p className="coding-agent-step">第 1 步 · 安装 CLI</p>
          <p>Core 尚未发现 {name} CLI。安装后会检测 CLI 是否可用。</p>
          <div className="coding-agent-actions">
          {item.install_supported ? (
            <button type="button" className="coding-agent-button coding-agent-primary" disabled={running}
              aria-label={`安装 ${name}`} onClick={() => void install()}>{running ? "安装中…" : "安装"}</button>
          ) : <span className="executor-hint-line">当前设备不支持自动安装。</span>}
          {running && !pollError && <span role="status" className="executor-hint-line">
            {phaseLabels[job?.phase] || "正在提交安装"}
          </span>}
          {pollError && <button type="button" className="coding-agent-button"
            onClick={() => setPollError("")}>重试查询进度</button>}
          </div>
        </div>
      )}
      {status && <p role="status" className="executor-hint-line coding-agent-feedback">{status}</p>}
      {(error || pollError) && <p role="alert" className="executor-hint-line executor-hint-line--warn coding-agent-feedback">{error || pollError}</p>}
      </dialog>
    </article>
  );
}

export default function CodingAgentsSection({ api, accountKey }) {
  const [items, setItems] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    if (!api) return;
    let active = true;
    setError("");
    api.list().then(reply => {
      if (!reply?.ok) throw new Error(failure(reply));
      if (active) setItems(reply.result.agents);
    }).catch(err => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [api, refresh]);

  if (!api) return null;
  return (
    <section className="executor-tab-section coding-agent-section" aria-labelledby="executor-coding-agents">
      <div id="executor-coding-agents" className="executor-inline-heading">Coding Agent</div>
      {error && <div className="coding-agent-actions">
        <span role="alert" className="executor-hint-line executor-hint-line--warn">{error}</span>
        <button type="button" className="coding-agent-button" onClick={() => setRefresh(value => value + 1)}>重试</button>
      </div>}
      {!items && !error && <p role="status" className="executor-hint-line">正在读取 Agent 安装状态…</p>}
      {items && <div className="coding-agent-list">
        {[...agentNames.keys()].map(agent => {
          const item = items.find(entry => entry.agent_id === agent);
          return item && <CodingAgentRow key={agent} api={api} item={item} accountKey={accountKey} />;
        })}
      </div>}
    </section>
  );
}
