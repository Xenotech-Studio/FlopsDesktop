import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

const failures = {
  cli_missing: "Core 找不到 CLI，请检查安装和 PATH。",
  login_busy: "已有 Coding Agent 终端正在运行。",
  control_unavailable: "当前 Core 无法启动内置终端。",
  unknown_agent: "当前 Core 版本尚未支持此内置终端，请更新并重启 Core。",
  unknown_op: "当前 Core 版本尚未支持此内置终端，请更新并重启 Core。",
  login_terminal_unavailable: "无法启动内置终端，请检查 CLI 安装和系统终端支持。",
  login_proxy_unavailable: "当前代理不可用，请检查已保存的配置。",
  proxy_conflict: "已保存的代理与现有 CLI 配置冲突。",
  bridge_unsupported: "此 Agent 或 CLI 版本尚未通过会员代理验证。",
  bridge_unavailable: "当前会员代理不可用。",
  bridge_probe_failed: "会员桥接检查失败，CLI 未启动。",
  membership_required: "当前账号没有会员代理权限。",
  eligibility_unknown: "暂时无法确认会员资格。",
};

function bytesToBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

export default function AgentTerminal({ api, agent, name, onBridgeStatus }) {
  const terminal = useRef(null);
  const bridgeObserver = useRef(onBridgeStatus);
  const [status, setStatus] = useState(`正在启动 ${name}…`);

  useEffect(() => { bridgeObserver.current = onBridgeStatus; }, [onBridgeStatus]);

  useEffect(() => {
    let active = true;
    let id;
    let timer;
    let input = new Uint8Array(0);
    const encoder = new TextEncoder();
    const term = new Terminal({
      scrollback: 0, cursorBlink: true, allowProposedApi: false,
      theme: { background: "#171a20", foreground: "#edf0f7" },
      linkHandler: { activate: () => {} },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(terminal.current);
    term.focus();
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(terminal.current);
    fit.fit();
    const inputSub = term.onData(data => {
      const bytes = encoder.encode(data);
      if (input.length + bytes.length > 16384) {
        setStatus("输入过长，请分段粘贴。");
        return;
      }
      const queued = new Uint8Array(input.length + bytes.length);
      queued.set(input);
      queued.set(bytes, input.length);
      input = queued;
    });

    const fail = (error, bridge) => {
      if (!active) return;
      setStatus(failures[error] || `${name} 终端已断开。请关闭后重试。`);
      const precheckFailed = ["membership_required", "eligibility_unknown", "bridge_unavailable",
        "bridge_unsupported", "proxy_conflict", "login_proxy_unavailable"].includes(error);
      bridgeObserver.current?.(bridge || {
        state: precheckFailed ? "unavailable" : "unverified",
        reason: error || "control_unavailable",
        source: "local",
        checked_at: precheckFailed ? Date.now() / 1000 : null,
      });
      if (id) void api.login("close", { id }).catch(() => {});
    };
    async function exchange() {
      if (!active) return;
      const reply = await api.login("exchange", {
        id, text: bytesToBase64(input.subarray(0, 4096)), cols: term.cols, rows: term.rows,
      });
      if (!active) return;
      if (!reply?.ok) return fail(reply?.error);
      if (reply.bridge) bridgeObserver.current?.(reply.bridge);
      input = input.slice(reply.written);
      if (reply.output) term.write(Uint8Array.from(atob(reply.output), char => char.charCodeAt(0)));
      if (reply.exitCode !== null) {
        setStatus(reply.exitCode === 0 ? `${name} 已退出。` : `${name} 已退出（退出码 ${reply.exitCode}）。`);
        return;
      }
      timer = setTimeout(() => exchange().catch(() => fail()), 100);
    }

    api.login("start", agent ? { agent_id: agent } : undefined).then(reply => {
      if (!reply?.ok) return fail(reply?.error, reply?.bridge);
      id = reply.id;
      if (!active) {
        void api.login("close", { id }).catch(() => {});
        return;
      }
      bridgeObserver.current?.(reply.bridge || { state: "unverified", reason: "not_checked" });
      setStatus(`按终端中的 ${name} 提示操作。`);
      return exchange();
    }).catch(() => fail());

    return () => {
      active = false;
      clearTimeout(timer);
      observer.disconnect();
      inputSub.dispose();
      term.dispose();
      input = new Uint8Array(0);
      if (id) void api.login("close", { id }).catch(() => {});
    };
  }, [api, agent, name]);

  return <section className="agy-login" aria-label={`${name} 终端`}>
    <p role="status" className="executor-hint-line">{status}</p>
    <div ref={terminal} className="agy-login-terminal" aria-label={`${name} 交互终端`} />
  </section>;
}
