import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

const failures = {
  login_busy: "已有 AGY 登录会话正在运行。",
  control_unavailable: "当前 Core 无法启动 AGY 登录。",
  unknown_op: "当前 Core 版本尚未支持 AGY 登录。",
  login_terminal_unavailable: "无法启动 AGY 终端，请检查 CLI 安装和系统终端支持。",
  login_proxy_unavailable: "当前 AGY 代理不可用，请检查已保存的配置。",
  proxy_conflict: "已保存的代理与现有 CLI 配置冲突。",
  bridge_unsupported: "当前 AGY 版本尚未通过会员代理验证。",
  bridge_unavailable: "当前会员代理不可用。",
  membership_required: "当前账号没有会员代理权限。",
  eligibility_unknown: "暂时无法确认会员资格。",
};

function bytesToBase64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

export default function AgyLogin({ api, onExit }) {
  const terminal = useRef(null);
  const viewport = useRef(null);
  const loginId = useRef(null);
  const [status, setStatus] = useState("正在启动 AGY…");
  const [hasBrowser, setHasBrowser] = useState(false);
  const [browserFailed, setBrowserFailed] = useState(false);
  const [systemStatus, setSystemStatus] = useState("");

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

    const fail = error => {
      if (!active) return;
      setStatus(failures[error] || "AGY 登录会话已断开。请关闭后重试。");
      if (id) void api.login("close", { id }).catch(() => {});
      loginId.current = null;
    };
    async function exchange() {
      if (!active) return;
      const bounds = viewport.current?.getBoundingClientRect();
      const reply = await api.login("exchange", {
        id, text: bytesToBase64(input.subarray(0, 4096)), cols: term.cols, rows: term.rows,
        bounds: bounds && {
          x: Math.ceil(bounds.left), y: Math.ceil(bounds.top),
          width: Math.floor(bounds.width), height: Math.floor(bounds.height),
        },
      });
      if (!active) return;
      if (!reply?.ok) return fail(reply?.error);
      input = input.slice(reply.written);
      if (reply.output) term.write(Uint8Array.from(atob(reply.output), char => char.charCodeAt(0)));
      setHasBrowser(reply.hasBrowser);
      setBrowserFailed(reply.browserFailed);
      if (reply.exitCode !== null) {
        loginId.current = null;
        setHasBrowser(false);
        void onExit();
        setStatus(reply.exitCode === 0 ? "AGY 进程已退出。登录状态以 CLI 提示为准。" : "AGY 登录进程已结束。请查看终端提示。");
        return;
      }
      timer = setTimeout(() => exchange().catch(() => fail()), 100);
    }

    api.login("start").then(reply => {
      if (!reply?.ok) return fail(reply?.error);
      id = reply.id;
      if (!active) {
        void api.login("close", { id }).catch(() => {});
        return;
      }
      loginId.current = id;
      setStatus("按 AGY 提示登录。若需切换账号，请在 AGY 提示框输入 /logout 并按提示操作。如果 AGY 退出，请重新打开此入口登录。");
      return exchange();
    }).catch(() => fail());

    return () => {
      active = false;
      clearTimeout(timer);
      observer.disconnect();
      inputSub.dispose();
      term.dispose();
      input = new Uint8Array(0);
      loginId.current = null;
      if (id) void api.login("close", { id }).catch(() => {});
    };
  }, [api, onExit]);

  const openSystem = async () => {
    try {
      const reply = await api.login("system", { id: loginId.current });
      setSystemStatus(reply?.ok ? "已打开系统浏览器。请根据 AGY 提示继续。" : "无法打开系统浏览器。");
    } catch {
      setSystemStatus("无法打开系统浏览器。");
    }
  };

  return <section className="agy-login" aria-label="AGY 登录">
    <p role="status" className="executor-hint-line">{status}</p>
    {hasBrowser && <div className="coding-agent-actions">
      <button type="button" className="coding-agent-button" onClick={() => void openSystem()}>
        在系统浏览器打开
      </button>
      <span role="status" className="executor-hint-line">
        {systemStatus || (browserFailed ? "内嵌授权页不可用，请在系统浏览器继续。" : "如果 Google 拒绝内嵌登录，可在系统浏览器继续。")}
      </span>
    </div>}
    {hasBrowser && !browserFailed && <div ref={viewport} className="agy-login-browser" aria-label="Google 授权页" />}
    <div ref={terminal} className="agy-login-terminal" aria-label="AGY 交互终端" />
  </section>;
}
