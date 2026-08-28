import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WifiOff } from "lucide-react";
import "@xterm/xterm/css/xterm.css";
import { registerTerminalClient, unregisterTerminalClient } from "../cocoder-ui-core/lib/cocoderTerminal.js";
import { buildShellSelectionRef } from "../cocoder-ui-core/lib/cocoderTerminalRefs.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";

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
  // xterm 6 滚动条颜色只认 theme 这三个字段：Viewport 用它们注入 .slider/.slider:hover/.slider.active
  // 三条规则（宽度/圆角在 cocoder-desktop.css 压内联样式，不碰 background 免得盖掉变色）。
  // 数值对齐 .cocoder-view-body 等面板滚动条：浅色 0.22/0.32、暗色 0.22/0.34，active 再进一档。
  scrollbarSliderBackground: "rgba(0, 0, 0, 0.22)",
  scrollbarSliderHoverBackground: "rgba(0, 0, 0, 0.32)",
  scrollbarSliderActiveBackground: "rgba(0, 0, 0, 0.42)",
};
const DARK_THEME = {
  background: "#161616",
  foreground: "#ededed",
  cursor: "#ededed",
  cursorAccent: "#161616",
  selectionBackground: "rgba(255, 255, 255, 0.22)",
  scrollbarSliderBackground: "rgba(255, 255, 255, 0.22)",
  scrollbarSliderHoverBackground: "rgba(255, 255, 255, 0.34)",
  scrollbarSliderActiveBackground: "rgba(255, 255, 255, 0.44)",
};

function isDarkTheme() {
  return document.documentElement.getAttribute("data-theme") === "dark";
}

// 卡片背景是 var(--color-bg)（暗色下 = --dt-raised #1e1e1e，非纯 #161616），
// xterm 背景必须取同一计算值，否则终端内部与 .cocoder-term-panel 卡片有色差。
function resolveTheme(hostEl) {
  const base = isDarkTheme() ? DARK_THEME : LIGHT_THEME;
  const bg = getComputedStyle(hostEl || document.documentElement)
    .getPropertyValue("--color-bg")
    .trim();
  if (!bg) return base;
  return { ...base, background: bg, cursorAccent: bg };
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

export default function CocoderTerminal({
  session,
  deviceId,
  termId,
  visible,
  deviceName = "",
  cwd = "",
  // 终端显示名（引用标题用）与「引用给 AI」出口。onInsertRef 缺省 = 不显示选区浮动菜单。
  termName = "",
  onInsertRef = null,
  // 执行端离线：仅视觉降级（画面置灰 + 顶角「重连中」提示）。底层 WS 退避重连不停，
  // 执行端回来即自动 reattach 重放 scrollback，无需卸载/重建终端。
  offline = false,
  /** 只许接回旧会话、不许新建。**从布局里恢复出来的 tab 一律传 true**：那个 term_id 只是一条
   *  UI 记录，执行端的 session 可能早没了（被关掉 / shell 自己 exit / TTL 回收），而执行端的
   *  term_open 是 create-or-attach —— 不拦的话用户会拿到一个同 id 的**空壳 shell**：画面干净、
   *  历史没了、cwd 退回默认目录，看起来像"终端还在但莫名变了个样"。只有本次会话里刚点「+」
   *  新建的那个终端传 false（它本来就该被创建），且创建成功后组件自己收回这张通行证。 */
  attachOnly = false,
  /** 会话已经没了（进程退出，或 attach_only 撞空）→ 通知宿主把 tab 标成「已结束」。 */
  onSessionGone = null,
  /** 会话已建立（首次 term_ready）→ 通知宿主收回这个 termId 的创建通行证。
   *  组件内的 allowCreateRef 只管住本次挂载；**跨挂载**得靠宿主把 id 从集合里摘掉，
   *  否则切走左栏再切回来（重挂载）时它又拿到通行证，静默复活的老毛病会在这个子集上复发。 */
  onSessionEstablished = null,
}) {
  const hostRef = useRef(null);
  const stRef = useRef(null); // 可变运行态：{ term, fit, ws, disposed, exited, retryMs, timer }
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // 离线态也走 ref：进不了下面 [deviceId, termId] 的挂载 effect，但 onmessage 里要读最新值
  // 来抑制离线期间中继反复回的 term_error（否则 scrollback 被红字刷屏，见下）。
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  // 引用相关的入参走 ref：它们进不了下面那个 [deviceId, termId] 的挂载 effect（进了就会重建终端、
  // 断 WS、丢 xterm buffer），但 effect 内的监听器要读到最新值。
  const insertRefRef = useRef(onInsertRef);
  insertRefRef.current = onInsertRef;
  const termNameRef = useRef(termName);
  termNameRef.current = termName;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  const onSessionGoneRef = useRef(onSessionGone);
  onSessionGoneRef.current = onSessionGone;
  const onSessionEstablishedRef = useRef(onSessionEstablished);
  onSessionEstablishedRef.current = onSessionEstablished;
  /** 「还允许创建吗」。初值取 !attachOnly；**首次 term_ready 之后收回**——会话既已存在，
   *  后续的断线重连就该是纯 attach。否则网络抖一下、期间 shell 恰好退了，重连又会静默造一个
   *  空壳，等于把这次修的 bug 在重连路径上原样留一份。 */
  const allowCreateRef = useRef(!attachOnly);

  /** 选中文本后的浮动小菜单锚点：{ x, y } | null。取松手时的指针坐标。 */
  const [selMenu, setSelMenu] = useState(null);
  /** 越界修正后的实际落点：{ left, top } | null（null = 还没量，先 hidden 渲染一帧去测尺寸）。 */
  const [menuPos, setMenuPos] = useState(null);
  const menuRef = useRef(null);

  const emitSelectionRef = useCallback(
    () => {
      const st = stRef.current;
      const sel = st?.term?.getSelection?.() || "";
      const ref = buildShellSelectionRef({
        selection: sel,
        term: st?.term,
        deviceId,
        termId,
        termName: termNameRef.current,
        cwd: cwdRef.current,
        traceable: true,
      });
      setSelMenu(null);
      if (ref) insertRefRef.current?.(ref);
    },
    [deviceId, termId],
  );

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
      fontSize: 11.5,
      fontFamily: 'Menlo, Monaco, "SF Mono", Consolas, "Courier New", monospace',
      theme: resolveTheme(hostRef.current),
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
      // 初始 cwd：仅首次 spawn 生效（执行端 reattach 已有 PTY 时忽略），server 原样塞进 term_open
      if (cwd) params.set("cwd", cwd);
      // 没有创建通行证 → 只 attach。老执行端不认这个参数，行为与改动前一致（照旧 create）。
      if (!allowCreateRef.current) params.set("attach_only", "1");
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
          // 会话已就位：收回创建通行证，之后的重连一律纯 attach（见 allowCreateRef 注释）。
          allowCreateRef.current = false;
          onSessionEstablishedRef.current?.();
          if (msg.replay) term.reset(); // reattach：清屏后由紧随其后的 scrollback 重放重建画面
          // 建连期间窗口可能变过尺寸，ready 后同步一次真实 cols/rows
          sendJson({ type: "term_resize", cols: term.cols, rows: term.rows });
        } else if (msg.type === "term_exit") {
          st.exited = true;
          const code = msg.exit_code;
          term.write(`\r\n\x1b[90m[进程已退出${code === null || code === undefined ? "" : `，exit code ${code}`}]\x1b[0m\r\n`);
          onSessionGoneRef.current?.();
        } else if (msg.type === "term_error" && msg.code === "session_gone") {
          // attach_only 撞空：这个 tab 指向的会话已经不在了。标 exited 阻断重连（别再去撞），
          // 并告诉宿主把 tab 标成「已结束」—— 用户点它时由宿主问"要不要新开一个"，
          // 而不是像以前那样静默复活出一个空壳 shell。
          st.exited = true;
          term.write(`\r\n\x1b[90m[终端会话已结束（进程已退出或被回收）]\x1b[0m\r\n`);
          onSessionGoneRef.current?.();
        } else if (msg.type === "term_error") {
          // 执行端离线时，中继每次重连都回一条 term_error（executor 未连接）。此时顶角已有
          // 「执行端离线 · 重连中…」提示，再往 scrollback 写红字纯属刷屏——直接吞掉。
          // 执行端回来后 PTY 若真出错仍会照常报（那时 offline=false）。
          if (!offlineRef.current) {
            term.write(`\r\n\x1b[31m[终端] ${String(msg.error || "未知错误")}\x1b[0m\r\n`);
          }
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

    // ── 选区 → 浮动「引用给 AI」小菜单 ──────────────────────────────────────
    // 触发点用 mouseup 而不是 onSelectionChange：后者在拖选过程中连发几十次，菜单会跟着鼠标乱跳；
    // 松手才是「我选好了」的语义。位置取松手时的指针坐标（xterm 的 getSelectionPosition 返回的是
    // buffer 行列、换算成像素要摸 xterm 内部的 cell 尺寸，不值当）。
    const onHostMouseUp = (e) => {
      if (e.button !== 0) return;
      if (!insertRefRef.current) return;
      // 选区在 mouseup 时刻可能还没提交，推迟一帧再读
      setTimeout(() => {
        const text = term.hasSelection() ? term.getSelection() : "";
        if (!text || !text.trim()) {
          setSelMenu(null);
          return;
        }
        setSelMenu({ x: e.clientX, y: e.clientY });
      }, 0);
    };
    hostRef.current.addEventListener("mouseup", onHostMouseUp);
    // 选区被清掉（点空白、Esc、程序清除）→ 菜单跟着消失，别留一个指向空选区的按钮
    const selDisp = term.onSelectionChange(() => {
      if (!term.hasSelection()) setSelMenu(null);
    });

    // 容器尺寸变化 → fit（fit 内部 term.resize 触发 onResize 上送执行端 TIOCSWINSZ）
    const ro = new ResizeObserver(() => safeFit());
    ro.observe(hostRef.current);

    // 主题热切换：data-theme 变更时换 xterm 配色
    const mo = new MutationObserver(() => {
      term.options.theme = resolveTheme(hostRef.current);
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

    const hostEl = hostRef.current;
    return () => {
      st.disposed = true;
      if (st.timer) clearTimeout(st.timer);
      unregisterTerminalClient(termId, handle);
      hostEl?.removeEventListener("mouseup", onHostMouseUp);
      selDisp.dispose();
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

  // 越界修正：终端面板本来就贴着窗口底部，向下展开几乎必然出界——不翻转的话菜单一半在屏幕外。
  // useLayoutEffect 里量完再定位，量之前 visibility:hidden，用户看不到中间态。
  useLayoutEffect(() => {
    if (!selMenu) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 8;
    const left = Math.max(pad, Math.min(selMenu.x, window.innerWidth - r.width - pad));
    const top =
      selMenu.y + pad + r.height > window.innerHeight - pad
        ? Math.max(pad, selMenu.y - pad - r.height) // 放不下就翻到锚点上方
        : selMenu.y + pad;
    setMenuPos({ left, top });
  }, [selMenu]);

  // 菜单开着时认领 Esc：ChatTab 的「Esc 开侧边栏」是 window keydown 上的 gate，比 document
  // capture 更早派发，光靠下面的 stopPropagation 拦不住它（见 escClaimRegistry 注释）。
  useEscClaim(!!selMenu);
  // 关闭时机：Esc、滚动（菜单锚在视口坐标，一滚就飘）、切走本 tab。
  // 点击外部不在这里处理——菜单在 mouseup 后才出现，而下一次点击本身会先触发 onSelectionChange
  // 清掉选区、进而关掉菜单；再叠一层 document 监听反而会跟「点菜单项」抢事件。
  useEffect(() => {
    if (!selMenu) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSelMenu(null);
      }
    };
    const onScroll = () => setSelMenu(null);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [selMenu]);
  useEffect(() => {
    if (!visible) setSelMenu(null);
  }, [visible]);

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
      className={`cocoder-terminal-host${visible ? "" : " cocoder-terminal-host--hidden"}${offline ? " cocoder-terminal-host--offline" : ""}`}
      title={deviceName ? `终端 @ ${deviceName}` : undefined}
    >
      <div className="cocoder-terminal-screen" ref={hostRef} />
      {offline ? (
        <div className="cocoder-terminal-offline" role="status" aria-live="polite">
          <WifiOff size={28} aria-hidden />
          <span>执行端离线</span>
          <span style={{ fontSize: 11, opacity: 0.55 }}>恢复连接后将自动回到之前的会话</span>
        </div>
      ) : null}
      {/* 选区浮动菜单：portal 到 body 用视口坐标定位——终端面板自身 overflow:hidden，
          放在内部会被裁掉（尤其选中末行时菜单要往下探）。 */}
      {selMenu && visible
        ? createPortal(
            <div
              ref={menuRef}
              className="cocoder-term-selmenu"
              style={{
                position: "fixed",
                top: menuPos ? menuPos.top : selMenu.y + 8,
                left: menuPos ? menuPos.left : selMenu.x,
                visibility: menuPos ? "visible" : "hidden",
              }}
              role="menu"
              // mousedown 上阻断：默认行为会让 xterm 失焦并清掉选区，等到 click 时选区已经没了
              onMouseDown={(e) => e.preventDefault()}
            >
              <button
                type="button"
                role="menuitem"
                className="cocoder-term-selmenu__item"
                onClick={emitSelectionRef}
                title="选中文本 + 允许 AI 用工具回读终端前后文"
              >
                引用给 AI
              </button>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
