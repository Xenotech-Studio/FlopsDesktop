import React, { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { registerTerminalClient, unregisterTerminalClient } from "../lib/cocoderTerminal.js";

/**
 * Cocoder 真交互式终端：xterm.js ↔ 云端 /api/ws/terminal 中继 ↔ 执行端 PTY。
 *
 * - PTY 与 scrollback 都在执行端：本组件断连/卸载只是 detach（shell 不死），重连时服务端
 *   term_open 即 reattach，term_ready(replay) 后重放 scrollback。
 * - 输入输出走 base64 字节流（UTF-8 码点不会被 chunk 边界截断，vim/tqdm 等控制序列原样过）。
 * - visible=false（切到别的 tab）时保持挂载与连接，只是不显示；fit 推迟到重新可见时做
 *   （隐藏容器量出来是 0×0）。
 * - 断线 1.5s 起指数退避重连（上限 15s），term_ready 归零；shell 退出（term_exit）后不再重连。
 */

const LIGHT_THEME = {
  background: "#ffffff",
  foreground: "#262626",
  cursor: "#262626",
  cursorAccent: "#ffffff",
  selectionBackground: "rgba(0, 0, 0, 0.16)",
};
const DARK_THEME = {
  background: "#161616",
  foreground: "#ededed",
  cursor: "#ededed",
  cursorAccent: "#161616",
  selectionBackground: "rgba(255, 255, 255, 0.22)",
};

function isDarkTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark";
}

function b64FromBytes(bytes) {
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}

function bytesFromB64(b64) {
  const s = atob(b64);
  const a = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i += 1) a[i] = s.charCodeAt(i);
  return a;
}

export default function CocoderTerminal({ session, deviceId, termId, visible, deviceName = "" }) {
  const hostRef = useRef(null);
  const stRef = useRef(null); // 可变运行态：{ term, fit, ws, disposed, exited, retryMs, timer }
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  useEffect(() => {
    const st = {
      term: null,
      fit: null,
      ws: null,
      disposed: false,
      exited: false,
      retryMs: 1500,
      timer: null,
    };
    stRef.current = st;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 12.5,
      fontFamily: 'Menlo, Monaco, "SF Mono", Consolas, "Courier New", monospace',
      theme: isDarkTheme() ? DARK_THEME : LIGHT_THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    st.term = term;
    st.fit = fit;
    term.open(hostRef.current);

    const safeFit = () => {
      // 隐藏容器（display:none 或 0 尺寸）下 fit 会算出 NaN/1×1，跳过等重新可见
      const el = hostRef.current;
      if (!el || !visibleRef.current || el.clientWidth < 20 || el.clientHeight < 20) return;
      try {
        fit.fit();
      } catch {
        /* noop */
      }
    };
    safeFit();

    const sendJson = (obj) => {
      const ws = st.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify(obj));
        } catch {
          /* noop */
        }
      }
    };

    const encoder = new TextEncoder();
    term.onData((data) => {
      if (st.exited) return;
      sendJson({ type: "term_input", data_b64: b64FromBytes(encoder.encode(data)) });
    });
    term.onResize(({ cols, rows }) => {
      sendJson({ type: "term_resize", cols, rows });
    });

    const connect = () => {
      if (st.disposed || st.exited) return;
      const sess = sessionRef.current;
      const base = String(sess?.server_base_url || "")
        .trim()
        .replace(/\/+$/, "")
        .replace(/^http/i, "ws");
      if (!base || !sess?.access_token) {
        scheduleReconnect();
        return;
      }
      const params = new URLSearchParams();
      params.set("access_token", String(sess.access_token));
      params.set("device_id", deviceId);
      params.set("term_id", termId);
      params.set("cols", String(term.cols));
      params.set("rows", String(term.rows));
      let ws;
      try {
        ws = new WebSocket(`${base}/api/ws/terminal?${params.toString()}`);
      } catch {
        scheduleReconnect();
        return;
      }
      st.ws = ws;
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === "term_output") {
          if (msg.data_b64) term.write(bytesFromB64(msg.data_b64));
        } else if (msg.type === "term_ready") {
          st.retryMs = 1500;
          if (msg.replay) term.reset(); // reattach：清屏后由紧随其后的 scrollback 重放重建画面
          // 建连期间窗口可能变过尺寸，ready 后同步一次真实 cols/rows
          sendJson({ type: "term_resize", cols: term.cols, rows: term.rows });
        } else if (msg.type === "term_exit") {
          st.exited = true;
          const code = msg.exit_code;
          term.write(`\r\n\x1b[90m[进程已退出${code === null || code === undefined ? "" : `，exit code ${code}`}]\x1b[0m\r\n`);
        } else if (msg.type === "term_error") {
          term.write(`\r\n\x1b[31m[终端] ${String(msg.error || "未知错误")}\x1b[0m\r\n`);
        }
      };
      ws.onclose = () => {
        if (st.ws === ws) st.ws = null;
        scheduleReconnect();
      };
      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          /* noop */
        }
      };
    };

    const scheduleReconnect = () => {
      if (st.disposed || st.exited || st.timer) return;
      st.timer = setTimeout(() => {
        st.timer = null;
        connect();
      }, st.retryMs);
      st.retryMs = Math.min(Math.round(st.retryMs * 1.7), 15000);
    };

    connect();

    // 容器尺寸变化 → fit（fit 内部 term.resize 触发 onResize 上送执行端 TIOCSWINSZ）
    const ro = new ResizeObserver(() => safeFit());
    ro.observe(hostRef.current);

    // 主题热切换：data-theme 变更时换 xterm 配色
    const mo = new MutationObserver(() => {
      term.options.theme = isDarkTheme() ? DARK_THEME : LIGHT_THEME;
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    // 关 tab（明确销毁）：宿主先调 kill 再卸载。标记 exited 阻断重连，执行端销毁 PTY 后回 term_exit。
    const handle = {
      kill: () => {
        st.exited = true;
        sendJson({ type: "term_kill" });
      },
    };
    registerTerminalClient(termId, handle);

    return () => {
      st.disposed = true;
      if (st.timer) clearTimeout(st.timer);
      unregisterTerminalClient(termId, handle);
      ro.disconnect();
      mo.disconnect();
      try {
        st.ws?.close();
      } catch {
        /* noop */
      }
      term.dispose();
    };
  }, [deviceId, termId]);

  // 切回本 tab：补 fit（隐藏期间跳过的）+ 聚焦
  useEffect(() => {
    if (!visible) return;
    const st = stRef.current;
    if (!st?.term) return;
    const raf = requestAnimationFrame(() => {
      const el = hostRef.current;
      if (el && el.clientWidth >= 20 && el.clientHeight >= 20) {
        try {
          st.fit.fit();
        } catch {
          /* noop */
        }
      }
      st.term.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [visible]);

  return (
    <div
      className={`cocoder-terminal-host${visible ? "" : " cocoder-terminal-host--hidden"}`}
      title={deviceName ? `终端 @ ${deviceName}` : undefined}
    >
      <div className="cocoder-terminal-screen" ref={hostRef} />
    </div>
  );
}
