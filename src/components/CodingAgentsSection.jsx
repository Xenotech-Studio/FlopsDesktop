import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import AgyLogin from "./AgyLogin";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry";
import { Settings, X } from "lucide-react";
import { bridgeEligibilityHint, configRequest, currentProxyMode, modeLabels, modeOptions } from "../lib/codingAgentPresentation.mjs";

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

const loginStatusLabels = {
  checking: "正在检查 AGY 登录状态…",
  logged_out: "AGY 需要登录。",
  authenticated: "AGY 当前认证可用（额度查询成功）。",
  session_available: "AGY 可访问会话，登录有效性未验证。",
  unknown: "无法确认 AGY 登录状态。",
};

const loginReasonLabels = {
  timeout: "AGY 响应超时。",
  cancelled: "检查已取消。",
  network_failure: "AGY 检查遇到网络连接错误。",
  launch_failed: "无法启动 AGY 检查进程。",
  process_closed: "AGY 在返回结果前关闭了连接。",
  process_failed: "AGY 检查进程异常退出。",
  cleanup_failed: "无法确认 AGY 检查进程已正常退出。",
  transport_error: "与 AGY 检查进程通信失败。",
  rpc_error: "AGY 返回了协议错误。",
  invalid_reply: "AGY 返回了无法识别的结果。",
  usage_error: "AGY 额度查询失败，无法确认认证状态。",
  usage_build_unsupported: "当前 AGY 版本尚未验证额度检查。",
  unexpected_model_activity: "AGY 结果包含会话或模型用量，无法用于认证检查。",
  output_limit: "AGY 响应超过检查大小限制。",
  diagnostics_unavailable: "无法核实 AGY 的认证提示。",
  unsupported_executable: "当前 AGY 启动方式不支持后台检查。",
  workspace_unavailable: "AGY 检查目录不可用。",
  sandbox_unavailable: "当前环境无法启动 AGY 检查。",
  browser_isolation_unavailable: "当前平台无法隔离 AGY 的浏览器启动，已跳过自动检查。可手动打开登录终端。",
  cli_missing: "找不到 AGY 命令。",
  proxy_unavailable: "无法使用已选代理进行检查。",
  login_busy: "已有 AGY 检查或登录正在进行。",
  configuration_changed: "检查期间配置已变更，请重查。",
  probe_cooldown: "请稍后重查。",
};

const loginStageLabels = {
  launch: "启动",
  version: "检查版本",
  usage: "查询额度",
  acp: "ACP 检查",
  initialize: "握手",
  session_list: "查询会话列表",
};

function readLoginStatus(value) {
  let state = "unknown";
  if (value?.state === "logged_out") state = "logged_out";
  if (value?.state === "authenticated" && value.reason === "usage_succeeded") state = "authenticated";
  if (value?.state === "unknown" && value.reason === "session_list_succeeded") state = "session_available";
  let reason = state === "unknown" && Object.hasOwn(loginReasonLabels, value?.reason)
    ? loginReasonLabels[value.reason]
    : "";
  if (state === "unknown" && value?.reason === "network_failure") {
    if (value.diagnostics?.network_cause === "proxy") reason = "AGY 检查遇到代理连接或认证错误。";
    if (value.diagnostics?.network_cause === "auth_service") reason = "AGY 报告认证服务异常。";
  }
  const details = value?.diagnostics;
  const { stage, elapsed_ms: elapsed } = details ?? {};
  const acpStage = details?.acp?.stage;
  const stageLabel = stage === "acp" && Object.hasOwn(loginStageLabels, acpStage)
    ? `ACP ${loginStageLabels[acpStage]}`
    : Object.hasOwn(loginStageLabels, stage) ? loginStageLabels[stage] : "";
  const timing = stageLabel && value?.reason !== "browser_isolation_unavailable"
    && Number.isSafeInteger(elapsed) && elapsed >= 0
    ? `${stageLabel}阶段 · 总耗时 ${elapsed} 毫秒`
    : "";
  const cleanupWarning = value?.diagnostics?.workspace_cleanup === "failed"
    || value?.diagnostics?.process_cleanup === "failed"
    || value?.diagnostics?.process === "cleanup_failed";
  return { state, reason, timing, cleanupWarning };
}

function CodingAgentRow({ api, item }) {
  const id = useId();
  const dialog = useRef(null);
  const installKey = useRef(null);
  const [loginStep, setLoginStep] = useState(false);
  const [interactiveLogin, setInteractiveLogin] = useState(false);
  useBrowserOcclusionClaim(interactiveLogin);
  const supportsLogin = item.login_supported && typeof api.login === "function";
  const agent = item.agent_id;
  const isAgy = agent === "agy";
  const loginCheck = useRef(0);
  const [loginStatus, setLoginStatus] = useState({ state: "checking" });
  const name = agentNames.get(agent);
  const [availableAfterInstall, setAvailableAfterInstall] = useState(false);
  const installed = item.available || availableAfterInstall;
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState("");
  const [explicitMode, setExplicitMode] = useState(false);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(installed);
  const [readError, setReadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState(null);
  const [pollError, setPollError] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);

  const adopt = useCallback(next => {
    setConfig(next);
    setMode(currentProxyMode(next));
    setExplicitMode(false);
    setInput(next.proxy_url || "");
  }, []);

  const checkLogin = useCallback(async () => {
    const ticket = ++loginCheck.current;
    setLoginStatus({ state: "checking" });
    try {
      const reply = await api.checkAgyLogin?.();
      if (ticket === loginCheck.current) {
        setLoginStatus(reply?.ok ? readLoginStatus(reply.result) : { state: "unknown" });
      }
    } catch {
      if (ticket === loginCheck.current) setLoginStatus({ state: "unknown" });
    }
  }, [api]);

  const finishLogin = useCallback(() => {
    setInteractiveLogin(false);
    void checkLogin();
  }, [checkLogin]);

  useEffect(() => () => { loginCheck.current++; }, [api, agent]);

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
          if (isAgy && dialog.current?.open) void checkLogin();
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
  }, [api, job, pollError, isAgy, checkLogin]);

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
      if (isAgy) void checkLogin();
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
      <button type="button" className="coding-agent-button coding-agent-open"
        aria-label={installed ? `配置 ${name}` : `设置 ${name}`} onClick={() => {
          dialog.current.showModal();
          if (isAgy && installed) void checkLogin();
        }}>
        {installed ? <Settings size={15} aria-hidden="true" /> : running ? "查看安装进度" : "开始设置"}
      </button>
      <dialog ref={dialog} className={`coding-agent-dialog${interactiveLogin ? " coding-agent-login-dialog" : ""}`}
        onClose={() => {
          loginCheck.current++;
          setInteractiveLogin(false);
        }} aria-labelledby={`${id}-dialog`}>
        <header className="coding-agent-dialog-header">
          <h3 id={`${id}-dialog`}>{interactiveLogin ? "AGY 终端" : installed && !loginStep ? `配置 ${name}` : `设置 ${name}`}</h3>
          <button type="button" className="coding-agent-button coding-agent-icon-button" aria-label={`关闭 ${name} 设置`}
            onClick={() => dialog.current.close()}><X size={16} aria-hidden="true" /></button>
        </header>
        {interactiveLogin ? <AgyLogin api={api} onExit={finishLogin} /> : loginStep ? (
          <div className="coding-agent-flow">
            <p className="coding-agent-step">第 2 步 · 登录供应商</p>
            <p>CLI 已可用。请在终端运行 <code>{loginCommands[agent]}</code>，按提示登录或确认已有会话。Core 无法确认供应商登录状态。</p>
            <button type="button" className="coding-agent-button coding-agent-primary" onClick={() => setLoginStep(false)}>继续配置代理</button>
          </div>
        ) : installed ? (
        <form className="coding-agent-settings" onSubmit={save}>
          {availableAfterInstall && !isAgy && <p className="coding-agent-step">第 3 步 · 配置代理</p>}
          {isAgy && <p role="status" className="executor-hint-line">
            {loginStatusLabels[loginStatus.state]}
            {loginStatus.reason && ` ${loginStatus.reason}`}
            {loginStatus.timing && `（${loginStatus.timing}）`}
            {loginStatus.cleanupWarning && " 检查资源未能完全清理。"}
          </p>}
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
                      onChange={() => { setMode(option.value); setExplicitMode(true); setStatus(""); }} />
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
                <p className="executor-hint-line">Flops 会为受管进程设置会员代理。CLI 自行发起的直连不受系统级拦截。</p>
              )}
              {mode === "member" && config.bridge_enforcement === "process_proxy" &&
                (agent === "claude" || agent === "codex") && (
                  <p className="executor-hint-line">Windows 试用功能，仅适用于 Flops 发起的新进程。请使用现有 CLI 账号授权。</p>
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
                  <input className="executor-config-input" value={input} placeholder="http://127.0.0.1:7890"
                    disabled={loading || saving} maxLength={1024} onChange={event => {
                      setInput(event.target.value);
                      setStatus("");
                    }} />
                </label>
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
            {isAgy && ["unknown", "session_available", "authenticated"].includes(loginStatus.state) &&
              <button type="button" className="coding-agent-button coding-agent-secondary"
                disabled={saving} onClick={() => void checkLogin()}>重查登录状态</button>}
            {supportsLogin && loginStatus.state !== "checking" &&
              <button type="button" className="coding-agent-button coding-agent-primary"
              disabled={!config || loading || dirty || saving || config.effective_mode === "blocked"}
              onClick={() => { setStatus(""); setError(""); setInteractiveLogin(true); }}>
                {loginStatus.state === "logged_out" ? "登录 AGY" : "登录或切换 AGY 账号"}
              </button>}
          </div>
          {supportsLogin && dirty && <p className="executor-hint-line">保存所选代理后即可登录。</p>}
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

export default function CodingAgentsSection({ api }) {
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
          return item && <CodingAgentRow key={agent} api={api} item={item} />;
        })}
      </div>}
    </section>
  );
}
