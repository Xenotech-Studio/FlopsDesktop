import React, { useCallback, useEffect, useState } from "react";
import { configRequest, modeOptions } from "../lib/codingAgentPresentation.mjs";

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
  bridge_unsupported: "当前平台或 CLI 版本尚未通过会员桥接验证。",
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

export default function CodingAgentsSection({ api }) {
  const [items, setItems] = useState([]);
  const [selected, setSelected] = useState("");
  const [config, setConfig] = useState(null);
  const [mode, setMode] = useState("");
  const [input, setInput] = useState("");
  const [acceptReplacement, setAcceptReplacement] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [job, setJob] = useState(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const item = items.find(entry => entry.agent_id === selected);

  const loadItems = useCallback(async () => {
    const reply = await api.list();
    if (!reply?.ok) throw new Error(failure(reply));
    setItems(reply.result.agents);
    setSelected(previous => previous || reply.result.agents[0]?.agent_id || "");
  }, [api]);

  const adopt = useCallback(next => {
    setConfig(next);
    setMode(next.configured_mode);
    setInput(next.proxy_url || "");
    setAcceptReplacement(false);
  }, []);

  useEffect(() => {
    if (!api) return;
    let current = true;
    loadItems().catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [api, loadItems, refresh]);

  useEffect(() => {
    if (!api || !selected) return;
    let current = true;
    setLoading(true);
    setError("");
    api.getConfig(selected).then(reply => {
      if (!current) return;
      if (!reply?.ok) throw new Error(failure(reply));
      adopt(reply.result);
    }).catch(err => { if (current) setError(err.message); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [api, selected, refresh, adopt]);

  useEffect(() => {
    if (!api || job?.state !== "running") return;
    let current = true;
    let timer;
    const poll = async () => {
      try {
        const reply = await api.installStatus(job.job_id);
        if (!current) return;
        if (!reply?.ok) throw new Error(failure(reply));
        const next = reply.result;
        setJob(next);
        if (next.state === "running") {
          timer = setTimeout(poll, 750);
        } else if (next.state === "succeeded") {
          setStatus(next.skipped ? "CLI 已安装" : "安装完成");
          await loadItems();
        } else {
          setError(failure(next));
        }
      } catch (err) {
        if (current) {
          setError(err.message);
          setJob(null);
        }
      }
    };
    timer = setTimeout(poll, 450);
    return () => { current = false; clearTimeout(timer); };
  }, [api, job?.job_id, job?.state, loadItems]);

  if (!api) return null;
  if (!item && !error) return null;
  if (!item && error.includes("unsupported_platform")) return null;
  const currentConfig = config?.agent_id === selected ? config : null;
  const options = modeOptions(currentConfig);
  const modeAllowed = options.some(option => option.value === mode && !option.disabled);
  const needsReplacement = Boolean(currentConfig?.has_http_proxy &&
    (mode !== "local" || !currentConfig.proxy_url || input.trim() !== currentConfig.proxy_url));
  const canSave = Boolean(!loading && !saving && modeAllowed && (mode !== "local" || input.trim()) &&
    (!needsReplacement || acceptReplacement));

  const save = async event => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      const reply = await api.updateConfig(selected, configRequest(currentConfig, mode, input, acceptReplacement));
      if (!reply?.ok) throw new Error(failure(reply));
      adopt(reply.result);
      setStatus("已保存。新启动的进程将应用此配置。");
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
      const reply = await api.startInstall(selected, { idempotency_key: crypto.randomUUID() });
      if (!reply?.ok) throw new Error(failure(reply));
      setJob(reply.result);
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  };

  return (
    <section className="executor-tab-section" aria-labelledby="executor-coding-agents">
      <div id="executor-coding-agents" className="executor-inline-heading">Coding Agent</div>
      {item && (
        <form onSubmit={save}>
          <label className="executor-field">
            <span className="executor-field-label">Agent</span>
            <select className="executor-config-input" value={selected} disabled={saving}
              onChange={event => { setStatus(""); setSelected(event.target.value); }}>
              {items.map(entry => (
                <option key={entry.agent_id} value={entry.agent_id}>
                  {entry.label}{entry.available ? "" : " · 未安装"}
                </option>
              ))}
            </select>
          </label>
          {item.install_supported && !item.available && (
            <button type="button" className="executor-config-input"
              disabled={starting || job?.state === "running"} onClick={() => void install()}>安装 {item.label}</button>
          )}
          {!loading && currentConfig && (
            <>
              <label className="executor-field">
                <span className="executor-field-label">代理模式</span>
                <select className="executor-config-input" value={mode} disabled={saving}
                  onChange={event => { setMode(event.target.value); setAcceptReplacement(false); }}>
                  {options.map(option => (
                    <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
                  ))}
                </select>
              </label>
              {mode === "local" && (
                <label className="executor-field">
                  <span className="executor-field-label">HTTP / HTTPS 代理</span>
                  <input className="executor-config-input" value={input} placeholder="http://127.0.0.1:7890"
                    disabled={saving} maxLength={1024} onChange={event => {
                      setInput(event.target.value);
                      setAcceptReplacement(false);
                    }} />
                </label>
              )}
              {needsReplacement && mode !== "legacy" && (
                <label className="executor-hint-line">
                  <input type="checkbox" checked={acceptReplacement} disabled={saving}
                    onChange={event => setAcceptReplacement(event.target.checked)} />
                  确认替换已有 HTTP / HTTPS 代理项
                </label>
              )}
              {currentConfig.conflicts.includes("existing_http_proxy_values") &&
                <p className="executor-hint-line executor-hint-line--warn">已有代理值不同或含需手动检查的内容。</p>}
              {currentConfig.conflicts.includes("native_all_proxy") &&
                <p className="executor-hint-line executor-hint-line--warn">原生配置中的 ALL_PROXY 可能与所选档位冲突。</p>}
              {currentConfig.conflicts.includes("native_no_proxy") &&
                <p className="executor-hint-line">原生配置有 NO_PROXY 绕过项。会员桥接需要先解决冲突。</p>}
              {currentConfig.eligibility === "unknown" &&
                <p className="executor-hint-line executor-hint-line--warn">会员资格暂时无法确认，已保存的档位会保留。</p>}
              {currentConfig.eligibility === "eligible" && !currentConfig.bridge_supported &&
                <p className="executor-hint-line">{currentConfig.bridge_unsupported_reason === "platform"
                  ? "当前平台尚未开放会员桥接。" : "此 CLI 版本尚未验证会员桥接。"}</p>}
              {currentConfig.effective_mode === "blocked" &&
                <p className="executor-hint-line executor-hint-line--warn">当前档位不可用。新进程会等待配置或资格恢复。</p>}
              <button type="submit" className="executor-config-input" disabled={!canSave}>{saving ? "保存中…" : "保存"}</button>
            </>
          )}
          <button type="button" className="executor-config-input" disabled={saving}
            onClick={() => setRefresh(value => value + 1)}>刷新配置</button>
        </form>
      )}
      {job?.state === "running" && <p role="status" className="executor-hint-line">{phaseLabels[job.phase] || "正在安装"}</p>}
      {status && <p role="status" className="executor-hint-line">{status}</p>}
      {error && <p role="alert" className="executor-hint-line executor-hint-line--warn">{error}</p>}
    </section>
  );
}
