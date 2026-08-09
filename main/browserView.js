/**
 * 内建浏览器（browser use）—— 用 Electron 原生 WebContentsView 把主窗口当浏览器用。
 *
 * 三条能力汇聚在这里：
 *  1) 标签页管理：每个 tab 一个 WebContentsView，挂到 mainWindow.contentView 上，
 *     用渲染层传来的锚点矩形 setBounds 跟随布局；非激活/隐藏用 setVisible 控制（保留真实尺寸）。
 *  2) 浏览器操作：navigate / read / click / type / scroll / screenshot 等，
 *     主进程内直接对 tab 的 webContents 用 executeJavaScript + webContents.debugger
 *     (进程内 CDP，不暴露端口) + capturePage 实现。
 *  3) 反向通道：主进程起一个只绑 127.0.0.1 的回环 HTTP 服务（临时端口 + 随机 token），
 *     供 python_core executor 把 agent 的 local_browser_* 工具调用回打进来 execCommand。
 *
 * Cobrowser（协同浏览）：
 *  - 标签按「会话组」隔离（Phase 3）：groupKey = conversationId（空 → 全局组 __global__，供
 *    顶栏全屏浏览器 tab 使用）。每个对话的 cobrowser 左栏只看到自己组的标签，agent 的
 *    local_browser_* 调用带上 conversation_id，在其所属组内解析活动标签。
 *  - 命令带 origin（bridge 反向通道=agent；渲染层 IPC=user）+ conversationId。
 *  - 每个组各自的 controlHolder（idle|user|agent）做接管/暂停：agent 操作期间置 agent 并
 *    广播 browser:agent-activity（command/tabId/ref/label/phase）；用户「接管」后置 user，
 *    此后 agent 的调用直接返回 user has taken over，不执行，直到用户「交还」。
 *  - agent 操作期间给可见组的活动标签注入一层页内输入护盾（WebContentsView 无 setIgnoreMouseEvents，
 *    只能页内实现），CDP 真实点击派发前后短暂开合，尽量避免用户点击与 agent 操作碰撞。
 *  - agent 点击/输入时对目标 ref 元素注入瞬态高亮（outline/pulse），并 scrollIntoView 跟随。
 *
 * 登录保活：所有 tab（所有组）共用 persist:flopsbrowser 分区（独立于 App 自身 session），
 * cookie / localStorage 落盘，用户登录过的网站重启后仍在登录态。分区目前不按会话拆分——
 * 若要每会话独立登录态，需给每组一个 persist:flopsbrowser:<gkey> 分区；当前保持共享，避免
 * 用户在一个对话里登录、换对话又要重登的割裂感（见 Phase 3 决策注释）。
 */

const http = require("http");
const crypto = require("crypto");
const { WebContentsView } = require("electron");

// ── 模块状态 ────────────────────────────────────────────────────────────────
let deps = { getMainWindow: () => null, app: null };
let bridgeServer = null;
let bridgeInfo = null; // { url, token }

const BROWSER_PARTITION = "persist:flopsbrowser";
const HOME_URL = "about:blank";
// 面板对用户隐藏时，活动 tab 仍保持这个非零尺寸——0×0 视口会让页面 layout 塌缩，
// 导致 read 元素测量 / click 坐标 / 截图全部失效。
const DEFAULT_HIDDEN_BOUNDS = { x: 0, y: 0, width: 1280, height: 800 };

// ── 会话组（Phase 3：per-conversation 标签隔离）──────────────────────────────
// groupKey -> { tabs: Map<tabId, tab>, activeTabId: string|null, controlHolder: 'idle'|'user'|'agent' }
const GLOBAL_GROUP = "__global__";
const groups = new Map();
let tabSeq = 0;

/** tabId -> { id, view, debuggerAttached, group } —— 反查某 tab 属于哪个组（window.open 复用父组）。 */
function groupKeyOf(conversationId) {
  const s = String(conversationId == null ? "" : conversationId).trim();
  return s || GLOBAL_GROUP;
}

function getGroup(gkey) {
  const key = gkey || GLOBAL_GROUP;
  let g = groups.get(key);
  if (!g) {
    // visible / bounds 是「每组」的显隐与锚点矩形（不能用模块全局单例）：全屏浏览器 tab（__global__ 组）
    // 与某对话的 Cobrowser 左栏（conversationId 组）是不同组、各自的原生视图；一个组隐藏自己绝不能
    // 波及另一个组，否则切换时会把对方视图也 setVisible(false) → 黑屏。
    g = { tabs: new Map(), activeTabId: null, controlHolder: "idle", visible: false, bounds: null };
    groups.set(key, g);
  }
  return g;
}

const MUTATING_COMMANDS = new Set([
  "navigate",
  "click",
  "type",
  "press_key",
  "scroll",
  "tab.new",
  "tab.close",
  "tab.activate",
]);

function configure(options) {
  deps = { ...deps, ...options };
}

// ── 工具函数 ─────────────────────────────────────────────────────────────────

function getMainWindow() {
  try {
    const win = deps.getMainWindow && deps.getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  } catch (_e) {
    return null;
  }
}

/** 伪装成普通 Chrome UA，去掉 Electron/App 标记，最大化站点（尤其登录）兼容性。 */
function buildChromeUserAgent() {
  const chromeVer = process.versions.chrome || "120.0.0.0";
  let platformToken = "Windows NT 10.0; Win64; x64";
  if (process.platform === "darwin") platformToken = "Macintosh; Intel Mac OS X 10_15_7";
  else if (process.platform === "linux") platformToken = "X11; Linux x86_64";
  return `Mozilla/5.0 (${platformToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVer} Safari/537.36`;
}

function roundRect(r) {
  return {
    x: Math.round(r.x || 0),
    y: Math.round(r.y || 0),
    width: Math.max(0, Math.round(r.width || 0)),
    height: Math.max(0, Math.round(r.height || 0)),
  };
}

/**
 * 关键：活动 tab 始终保持“真实非零尺寸”（面板隐藏时也是），保证页面 layout 有效——否则
 * read 的元素测量 / click 坐标 / 截图在浏览器 tab 非前台时全部失效（agent 在聊天页驱动浏览器的主流程）。
 * “是否显示给用户看”改由 setVisible 控制，而不是把尺寸压成 0。
 * 多组：每个组各自的 visible / bounds（不再是模块全局单例）；一个组只影响自己的活动 tab 显隐与位置。
 * 组无有效锚点（bounds 为空或 0 面积）时：该组的活动 tab 停在 DEFAULT_HIDDEN_BOUNDS 且不显示——
 * 既保住页面 layout 供 agent 离屏操作，又不会以 1280×800 糊在窗口左上角遮住前台组。
 */
function hasArea(b) {
  return !!b && Number(b.width) > 0 && Number(b.height) > 0;
}
function applyBounds() {
  for (const [, group] of groups) {
    const onscreen = hasArea(group.bounds);
    const real = onscreen ? roundRect(group.bounds) : DEFAULT_HIDDEN_BOUNDS;
    for (const [id, tab] of group.tabs) {
      const isActive = id === group.activeTabId;
      const show = isActive && group.visible && onscreen;
      try {
        tab.view.setBounds(real);
        if (typeof tab.view.setVisible === "function") {
          tab.view.setVisible(show);
        }
        // 由隐藏切到显示时补一帧 setBounds，规避 WebContentsView 重新显示偶发黑帧（内容未合成）。
        if (show && tab._shown !== true) {
          setTimeout(() => {
            try {
              if (hasArea(group.bounds) && id === group.activeTabId && group.visible) {
                tab.view.setBounds(roundRect(group.bounds));
              }
            } catch (_e) {}
          }, 0);
        }
        tab._shown = show;
      } catch (_e) {}
    }
  }
}

function tabSummary(group, tab) {
  const wc = tab.view.webContents;
  let title = "";
  let url = "";
  let loading = false;
  try {
    title = wc.getTitle() || "";
    url = wc.getURL() || "";
    loading = wc.isLoading();
  } catch (_e) {}
  return {
    id: tab.id,
    title,
    url,
    loading,
    active: tab.id === group.activeTabId,
  };
}

function listTabsPayload(group) {
  return {
    tabs: Array.from(group.tabs.values()).map((t) => tabSummary(group, t)),
    activeId: group.activeTabId,
  };
}

/** 向渲染层广播某组浏览器状态（tab 列表 / 导航态 / 接管态变化），驱动地址栏与标签条刷新。 */
function broadcastState(gkey) {
  const win = getMainWindow();
  if (!win) return;
  const group = groups.get(gkey);
  if (!group) return;
  try {
    win.webContents.send("browser:state", {
      groupKey: gkey,
      controlHolder: group.controlHolder,
      ...listTabsPayload(group),
    });
  } catch (_e) {}
}

/** 广播 agent 操作事件（协同可视化）：command/tabId/ref/label/phase(start|end)。 */
function broadcastActivity(gkey, payload) {
  const win = getMainWindow();
  if (!win) return;
  try {
    win.webContents.send("browser:agent-activity", { groupKey: gkey, ...payload });
  } catch (_e) {}
}

const COMMAND_LABELS = {
  navigate: "导航",
  read: "读取页面",
  click: "点击",
  type: "输入",
  press_key: "按键",
  scroll: "滚动",
  screenshot: "截图",
  "tab.new": "新建标签",
  "tab.close": "关闭标签",
  "tab.activate": "切换标签",
  "tab.list": "列出标签",
  wait: "等待",
  get_state: "读取状态",
};

/** 清掉已销毁的 tab（如主窗口被销毁重建后，旧 WebContentsView 已随窗口析构）。 */
function pruneDeadTabs(group) {
  for (const [id, tab] of Array.from(group.tabs)) {
    let dead = false;
    try {
      dead = !tab.view || !tab.view.webContents || tab.view.webContents.isDestroyed();
    } catch (_e) {
      dead = true;
    }
    if (dead) group.tabs.delete(id);
  }
  if (group.activeTabId && !group.tabs.has(group.activeTabId)) group.activeTabId = null;
}

function getActiveTab(group) {
  pruneDeadTabs(group);
  if (group.activeTabId && group.tabs.has(group.activeTabId)) return group.tabs.get(group.activeTabId);
  return null;
}

// ── 标签页生命周期 ───────────────────────────────────────────────────────────

function createTab(group, gkey, url) {
  const win = getMainWindow();
  if (!win) throw new Error("main window not available");

  const view = new WebContentsView({
    webPreferences: {
      // 浏览的是真实外部站点：sandbox + 关闭 node，最小信任面。
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      partition: BROWSER_PARTITION,
    },
  });

  const id = `tab-${++tabSeq}`;
  const tab = { id, view, debuggerAttached: false, group: gkey };
  group.tabs.set(id, tab);

  const wc = view.webContents;

  // 伪装 Chrome UA（去掉 Electron/FlopsDesktop 标记），提升登录/兼容性。
  try {
    wc.setUserAgent(buildChromeUserAgent());
  } catch (_e) {}

  // CDP 若因崩溃/页面替换等被动 detach，清标志位，下次操作会重新 attach。
  try {
    wc.debugger.on("detach", () => {
      tab.debuggerAttached = false;
    });
  } catch (_e) {}

  // target=_blank / window.open：不弹独立窗口，改为在同组管理器里开新 tab。
  try {
    wc.setWindowOpenHandler(({ url: openUrl }) => {
      try {
        if (openUrl && openUrl !== "about:blank") {
          const child = createTab(group, gkey, openUrl);
          setActiveTab(group, gkey, child.id);
        }
      } catch (_e) {}
      return { action: "deny" };
    });
  } catch (_e) {}

  const onNav = () => broadcastState(gkey);
  wc.on("page-title-updated", onNav);
  wc.on("did-navigate", onNav);
  wc.on("did-navigate-in-page", onNav);
  wc.on("did-start-loading", onNav);
  wc.on("did-stop-loading", onNav);
  wc.on("did-finish-load", onNav);

  try {
    win.contentView.addChildView(view);
  } catch (e) {
    group.tabs.delete(id);
    throw e;
  }

  const target = url && String(url).trim() ? String(url).trim() : HOME_URL;
  try {
    wc.loadURL(normalizeUrl(target));
  } catch (_e) {}

  applyBounds();
  broadcastState(gkey);
  return tab;
}

function setActiveTab(group, gkey, id) {
  if (!group.tabs.has(id)) return false;
  group.activeTabId = id;
  applyBounds();
  broadcastState(gkey);
  return true;
}

function closeTab(group, gkey, id) {
  const tab = group.tabs.get(id);
  if (!tab) return false;
  detachDebugger(tab);
  const win = getMainWindow();
  try {
    if (win) win.contentView.removeChildView(tab.view);
  } catch (_e) {}
  try {
    tab.view.webContents.close();
  } catch (_e) {}
  group.tabs.delete(id);
  if (group.activeTabId === id) {
    const next = group.tabs.keys().next();
    group.activeTabId = next.done ? null : next.value;
  }
  applyBounds();
  broadcastState(gkey);
  return true;
}

function ensureAtLeastOneTab(group, gkey) {
  pruneDeadTabs(group);
  if (group.tabs.size === 0) {
    const tab = createTab(group, gkey, HOME_URL);
    group.activeTabId = tab.id;
  } else if (!group.activeTabId || !group.tabs.has(group.activeTabId)) {
    group.activeTabId = group.tabs.keys().next().value;
  }
  return getActiveTab(group);
}

/** 关闭并释放整个组（会话结束/切换时清理，见 Phase 3）。 */
function destroyGroup(gkey) {
  const group = groups.get(gkey);
  if (!group) return false;
  for (const id of Array.from(group.tabs.keys())) {
    closeTab(group, gkey, id);
  }
  groups.delete(gkey);
  return true;
}

function normalizeUrl(input) {
  const s = String(input || "").trim();
  if (!s) return HOME_URL;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || s.startsWith("about:")) return s;
  // 看着像域名 → 补 https://；否则当作搜索词交给必应。
  if (/^[^\s/]+\.[^\s/]+/.test(s)) return `https://${s}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

// ── webContents.debugger（进程内 CDP）──────────────────────────────────────────

function ensureDebugger(tab) {
  if (tab.debuggerAttached) return true;
  try {
    tab.view.webContents.debugger.attach("1.3");
    tab.debuggerAttached = true;
    return true;
  } catch (_e) {
    // 通常是该 wc 已被 DevTools 占用；降级到 JS 路径。
    tab.debuggerAttached = false;
    return false;
  }
}

function detachDebugger(tab) {
  if (!tab.debuggerAttached) return;
  try {
    tab.view.webContents.debugger.detach();
  } catch (_e) {}
  tab.debuggerAttached = false;
}

async function cdp(tab, method, params) {
  return tab.view.webContents.debugger.sendCommand(method, params || {});
}

// ── 页面读取 / 操作（executeJavaScript 注入）─────────────────────────────────

/** 给可交互元素打 data-flops-ref 序号并回收快照；click/type 后续按 ref 定位。 */
const SNAPSHOT_JS = (maxChars, maxEls) => `(() => {
  const MAX_CHARS = ${maxChars};
  const MAX_ELS = ${maxEls};
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = window.getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || Number(s.opacity) === 0) return false;
    return true;
  };
  const sel = 'a,button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=""],[contenteditable=true],[onclick]';
  const nodes = Array.from(document.querySelectorAll(sel));
  const elements = [];
  let ref = 0;
  for (const el of nodes) {
    if (elements.length >= MAX_ELS) break;
    if (!isVisible(el)) continue;
    ref += 1;
    el.setAttribute('data-flops-ref', String(ref));
    const tag = el.tagName.toLowerCase();
    const type = el.getAttribute('type') || '';
    let label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.value || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (label.length > 120) label = label.slice(0, 120) + '…';
    const item = { ref, tag };
    if (type) item.type = type;
    if (label) item.label = label;
    if (tag === 'input' || tag === 'textarea') item.value = (el.value || '').slice(0, 200);
    elements.push(item);
  }
  let text = (document.body ? document.body.innerText : '') || '';
  text = text.replace(/\\n{3,}/g, '\\n\\n');
  let truncated = false;
  if (text.length > MAX_CHARS) { text = text.slice(0, MAX_CHARS); truncated = true; }
  return {
    url: location.href,
    title: document.title,
    text,
    text_truncated: truncated,
    elements,
    scroll: { y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight - window.innerHeight) },
  };
})()`;

async function jsInTab(tab, script) {
  return tab.view.webContents.executeJavaScript(script, true);
}

/** ref 来自 agent，须校验为非负整数后才拼进页面内执行的 JS，避免注入/破坏选择器。 */
function refSelectorLiteral(ref) {
  const n = Number(ref);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid ref: ${ref}（须为 read 返回的整数编号，先调用 read 获取）`);
  }
  return JSON.stringify(`[data-flops-ref="${n}"]`);
}

async function rectForRef(tab, ref) {
  const sel = refSelectorLiteral(ref);
  const js = `(() => {
    const el = document.querySelector(${sel});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, tag: el.tagName.toLowerCase() };
  })()`;
  return jsInTab(tab, js);
}

/**
 * Phase 2：agent 点击/输入时对目标 ref 元素注入瞬态高亮（outline + pulse），并平滑 scrollIntoView。
 * 直接改 element.style（inline style 属性不受 page CSP script-src 影响；executeJavaScript 本身也不受
 * 页面 CSP 限制），~900ms 后还原原 cssText，绝不残留。失败静默（跨站/受限页面尽力而为）。
 */
async function highlightRef(tab, ref) {
  try {
    const sel = refSelectorLiteral(ref);
    await jsInTab(
      tab,
      `(() => {
        const el = document.querySelector(${sel});
        if (!el) return false;
        try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' }); } catch (e) {}
        const prev = el.getAttribute('style');
        const mark = 'outline:2px solid #4f8cff;outline-offset:2px;box-shadow:0 0 0 4px rgba(79,140,255,0.35);transition:outline-color .3s,box-shadow .3s;';
        el.setAttribute('style', (prev ? prev + ';' : '') + mark);
        setTimeout(() => {
          try {
            if (prev == null) el.removeAttribute('style');
            else el.setAttribute('style', prev);
          } catch (e) {}
        }, 900);
        return true;
      })()`,
    );
  } catch (_e) {}
}

/**
 * Phase 1：agent 操作期间的页内输入护盾。WebContentsView 无 setIgnoreMouseEvents，只能在页内加一层
 * position:fixed 覆盖层拦截用户指针/键盘。CDP 真实点击派发前会短暂关闭护盾（见 clickRef），派发后恢复，
 * 从而 agent 的坐标点击不被自己护住、用户点击仍被拦。id 固定，重复调用幂等；关闭即移除。
 */
async function setInputShield(tab, on) {
  try {
    if (on) {
      await jsInTab(
        tab,
        `(() => {
          let s = document.getElementById('__flops_agent_shield__');
          if (!s) {
            s = document.createElement('div');
            s.id = '__flops_agent_shield__';
            s.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:progress;background:transparent;';
            s.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
            s.addEventListener('keydown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
            (document.body || document.documentElement).appendChild(s);
          }
          s.style.pointerEvents = 'auto';
          return true;
        })()`,
      );
    } else {
      await jsInTab(
        tab,
        `(() => { const s = document.getElementById('__flops_agent_shield__'); if (s) s.remove(); return true; })()`,
      );
    }
  } catch (_e) {}
}

/** clickRef/CDP 派发瞬间让护盾透过（pointer-events:none），派发完由 setInputShield 重新拦截。 */
async function shieldPassThrough(tab) {
  try {
    await jsInTab(
      tab,
      `(() => { const s = document.getElementById('__flops_agent_shield__'); if (s) s.style.pointerEvents = 'none'; return true; })()`,
    );
  } catch (_e) {}
}

async function clickRef(tab, ref) {
  const sel = refSelectorLiteral(ref);
  const rect = await rectForRef(tab, ref);
  if (!rect) throw new Error(`element not found for ref=${ref}（先调用 read 获取最新 ref）`);
  // 优先走 debugger 派发可信鼠标事件（isTrusted=true，兼容更多站点）。
  if (ensureDebugger(tab)) {
    try {
      // 若护盾在场，坐标点击会命中护盾——派发前放行，派发后重新拦截。
      await shieldPassThrough(tab);
      await cdp(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
      await cdp(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      await cdp(tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
      return { ok: true, ref, via: "cdp" };
    } catch (_e) {
      // 落到 JS click
    }
  }
  await jsInTab(tab, `(() => { const el = document.querySelector(${sel}); if (el) el.click(); return !!el; })()`);
  return { ok: true, ref, via: "js" };
}

async function typeInto(tab, ref, text, clear, submit) {
  if (ref != null && ref !== "") {
    const sel = refSelectorLiteral(ref);
    const focused = await jsInTab(tab, `(() => {
      const el = document.querySelector(${sel});
      if (!el) return false;
      el.focus();
      ${clear ? "try { el.select && el.select(); } catch(e){}" : ""}
      return true;
    })()`);
    if (!focused) throw new Error(`element not found for ref=${ref}（先调用 read 获取最新 ref）`);
  }
  const str = String(text == null ? "" : text);
  let via = "js";
  if (ensureDebugger(tab)) {
    try {
      if (clear) {
        // 选中现有内容后由 insertText 覆盖：先全选删除。
        await cdp(tab, "Input.dispatchKeyEvent", { type: "keyDown", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
        await cdp(tab, "Input.dispatchKeyEvent", { type: "keyUp", key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
      }
      if (str) await cdp(tab, "Input.insertText", { text: str });
      via = "cdp";
    } catch (_e) {
      via = "js";
    }
  }
  if (via === "js") {
    // 用原生 value setter 绕过 React 受控组件对 value 的劫持，再派发 input/change。
    await jsInTab(tab, `(() => {
      const el = document.activeElement;
      if (!el) return false;
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      const val = ${JSON.stringify(str)};
      if (setter && setter.set && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
        setter.set.call(el, ${clear ? "val" : "(el.value || '') + val"});
      } else if (el.isContentEditable) {
        el.textContent = ${clear ? "val" : "(el.textContent || '') + val"};
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
  }
  if (submit) {
    if (via === "cdp" && tab.debuggerAttached) {
      try {
        for (const type of ["rawKeyDown", "char", "keyUp"]) {
          await cdp(tab, "Input.dispatchKeyEvent", {
            type,
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13,
            text: type === "char" ? "\r" : undefined,
          });
        }
      } catch (_e) {}
    } else {
      await jsInTab(tab, `(() => {
        const el = document.activeElement;
        if (!el) return;
        const form = el.form || (el.closest && el.closest('form'));
        if (form && form.requestSubmit) { form.requestSubmit(); return; }
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      })()`);
    }
  }
  return { ok: true, ref: ref ?? null, via };
}

async function scrollTab(tab, direction, amount) {
  const dy = direction === "up" ? -(amount || 600) : direction === "down" ? (amount || 600) : 0;
  const dx = direction === "left" ? -(amount || 600) : direction === "right" ? (amount || 600) : 0;
  const special = direction === "top" ? "top" : direction === "bottom" ? "bottom" : "";
  const info = await jsInTab(tab, `(() => {
    ${special === "top" ? "window.scrollTo(0,0);" : special === "bottom" ? "window.scrollTo(0, document.documentElement.scrollHeight);" : `window.scrollBy(${dx}, ${dy});`}
    return { y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight - window.innerHeight) };
  })()`);
  return { ok: true, scroll: info };
}

async function capturePng(tab) {
  // 优先走 CDP Page.captureScreenshot：面板对用户不可见（setVisible(false)）时也能离屏取帧；
  // capturePage 在隐藏/未合成视图上常返回空白。失败再退回 capturePage。
  if (ensureDebugger(tab)) {
    try {
      const res = await cdp(tab, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      if (res && res.data) return res.data;
    } catch (_e) {}
  }
  const image = await tab.view.webContents.capturePage();
  return image.toPNG().toString("base64");
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(30000, ms || 0))));
}

async function waitForIdle(tab, timeoutMs) {
  const wc = tab.view.webContents;
  const deadline = Date.now() + Math.min(30000, timeoutMs || 10000);
  while (Date.now() < deadline) {
    if (!wc.isLoading()) return true;
    await waitMs(150);
  }
  return !wc.isLoading();
}

// ── 命令分发（渲染层 IPC + agent 反向通道共用）───────────────────────────────

/** 单条命令的实际执行（已在 execCommand 里解析出组、做完接管/护盾/事件包裹）。 */
async function runCommand(command, a, group, gkey, ctx) {
  const isAgent = ctx.origin === "agent";
  switch (command) {
    // 渲染层专用：锚点跟随 / 显隐（每组各自的 bounds / visible，互不影响别的组）
    case "view.setBounds": {
      group.bounds = {
        x: a.x || 0,
        y: a.y || 0,
        width: a.width || 0,
        height: a.height || 0,
      };
      applyBounds();
      return { ok: true };
    }
    case "view.setVisible": {
      group.visible = !!a.visible;
      applyBounds();
      return { ok: true };
    }

    // 接管 / 交还（渲染层）
    case "control.takeover": {
      group.controlHolder = "user";
      broadcastState(gkey);
      return { ok: true, controlHolder: group.controlHolder };
    }
    case "control.resume": {
      group.controlHolder = "idle";
      broadcastState(gkey);
      return { ok: true, controlHolder: group.controlHolder };
    }
    case "control.get":
      return { ok: true, controlHolder: group.controlHolder };

    // 标签页
    case "tab.list":
      return { ok: true, ...listTabsPayload(group) };
    case "tab.new": {
      const tab = createTab(group, gkey, a.url);
      setActiveTab(group, gkey, tab.id);
      return { ok: true, id: tab.id, ...listTabsPayload(group) };
    }
    case "tab.close": {
      const ok = closeTab(group, gkey, a.id);
      return { ok, ...listTabsPayload(group) };
    }
    case "tab.activate": {
      const ok = setActiveTab(group, gkey, a.id);
      return { ok, ...listTabsPayload(group) };
    }

    // 导航 / 读取 / 操作 —— 面向 agent
    case "navigate": {
      const tab = a.new_tab ? createTab(group, gkey, a.url) : ensureAtLeastOneTab(group, gkey);
      if (a.new_tab) setActiveTab(group, gkey, tab.id);
      const wc = tab.view.webContents;
      const action = String(a.action || "").trim();
      if (action === "back") {
        if (wc.navigationHistory && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        else if (wc.canGoBack && wc.canGoBack()) wc.goBack();
      } else if (action === "forward") {
        if (wc.navigationHistory && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        else if (wc.canGoForward && wc.canGoForward()) wc.goForward();
      } else if (action === "reload") {
        wc.reload();
      } else if (action === "stop") {
        wc.stop();
      } else if (a.url && !a.new_tab) {
        // new_tab 时 createTab 已加载过 a.url，避免二次导航。
        wc.loadURL(normalizeUrl(a.url));
      }
      if (a.wait !== false) await waitForIdle(tab, a.timeout_ms);
      return { ok: true, id: tab.id, url: wc.getURL(), title: wc.getTitle() };
    }
    case "read": {
      const tab = ensureAtLeastOneTab(group, gkey);
      const snap = await jsInTab(tab, SNAPSHOT_JS(a.max_chars || 6000, a.max_elements || 120));
      return { ok: true, id: tab.id, ...snap };
    }
    case "click": {
      const tab = ensureAtLeastOneTab(group, gkey);
      if (isAgent) await highlightRef(tab, a.ref);
      const res = await clickRef(tab, a.ref);
      if (a.wait !== false) await waitForIdle(tab, a.timeout_ms || 3000);
      return res;
    }
    case "type": {
      const tab = ensureAtLeastOneTab(group, gkey);
      if (isAgent) await highlightRef(tab, a.ref);
      return typeInto(tab, a.ref, a.text, a.clear !== false, !!a.submit);
    }
    case "press_key": {
      const tab = ensureAtLeastOneTab(group, gkey);
      if (ensureDebugger(tab)) {
        const key = String(a.key || "Enter");
        const map = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39 };
        const vk = map[key] || 0;
        for (const type of ["rawKeyDown", "keyUp"]) {
          try {
            await cdp(tab, "Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
          } catch (_e) {}
        }
        return { ok: true, key };
      }
      return { ok: false, error: "debugger unavailable for key events" };
    }
    case "scroll": {
      const tab = ensureAtLeastOneTab(group, gkey);
      return scrollTab(tab, String(a.direction || "down"), a.amount);
    }
    case "screenshot": {
      const tab = ensureAtLeastOneTab(group, gkey);
      const base64 = await capturePng(tab);
      return { ok: true, id: tab.id, base64, mime: "image/png", url: tab.view.webContents.getURL() };
    }
    case "wait": {
      const tab = getActiveTab(group);
      if (a.until === "idle" && tab) await waitForIdle(tab, a.timeout_ms);
      else await waitMs(a.ms || 500);
      return { ok: true };
    }
    case "get_state": {
      const tab = getActiveTab(group);
      if (!tab) return { ok: true, tab: null, controlHolder: group.controlHolder, ...listTabsPayload(group) };
      const wc = tab.view.webContents;
      return {
        ok: true,
        controlHolder: group.controlHolder,
        tab: {
          id: tab.id,
          url: wc.getURL(),
          title: wc.getTitle(),
          loading: wc.isLoading(),
          canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
          canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
        },
        ...listTabsPayload(group),
      };
    }
    // 会话结束/切换：释放整个组
    case "group.destroy": {
      const ok = destroyGroup(gkey);
      return { ok };
    }
    default:
      throw new Error(`unknown browser command: ${command}`);
  }
}

/**
 * 命令入口。ctx = { origin: 'user'|'agent', conversationId }。
 *  - 解析会话组（Phase 3）。
 *  - agent 命令若该组已被用户接管（controlHolder==='user'）→ 直接返回 user has taken over，不执行。
 *  - agent 变更类命令：置 controlHolder='agent' + 广播 activity(start) + 可见组套输入护盾；
 *    结束后卸护盾 + controlHolder='idle' + 广播 activity(end)。
 */
async function execCommand(command, args, ctx) {
  const a = args && typeof args === "object" ? args : {};
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const origin = c.origin === "agent" ? "agent" : "user";
  const gkey = groupKeyOf(c.conversationId);
  const group = getGroup(gkey);

  // 渲染层控制/显隐/接管命令：不受接管门禁影响。
  const isControlOrView =
    command === "view.setBounds" ||
    command === "view.setVisible" ||
    command === "control.takeover" ||
    command === "control.resume" ||
    command === "control.get" ||
    command === "group.destroy";

  if (origin === "agent" && !isControlOrView) {
    // 用户接管中：拒绝一切 agent 浏览器操作，让工具层把这句回给模型。
    if (group.controlHolder === "user") {
      return { ok: false, error: "user has taken over", takenOver: true };
    }
  }

  if (origin !== "agent" || isControlOrView) {
    // 渲染层 / 控制命令：直接执行（不套 agent 护盾）。
    return runCommand(command, a, group, gkey, c);
  }

  // 以下为 agent 操作命令。
  const mutating = MUTATING_COMMANDS.has(command);
  const label = COMMAND_LABELS[command] || command;
  const activeBefore = getActiveTab(group);
  const isVisibleGroup = group.visible && hasArea(group.bounds);

  if (mutating) {
    group.controlHolder = "agent";
    broadcastState(gkey);
  }
  broadcastActivity(gkey, {
    command,
    label,
    ref: a.ref ?? null,
    tabId: activeBefore ? activeBefore.id : null,
    phase: "start",
  });

  // 护盾：仅在该组前台可见、且有活动 tab 时才有意义（后台组没有用户在看）。
  let shieldTab = null;
  if (mutating && isVisibleGroup && activeBefore) {
    shieldTab = activeBefore;
    await setInputShield(shieldTab, true);
  }

  let result;
  let errored = null;
  try {
    result = await runCommand(command, a, group, gkey, c);
  } catch (e) {
    errored = e;
  } finally {
    if (shieldTab) {
      // 活动 tab 可能已因导航换页；对当前活动 tab 再兜底卸一次护盾。
      await setInputShield(shieldTab, false);
      const nowActive = getActiveTab(group);
      if (nowActive && nowActive !== shieldTab) await setInputShield(nowActive, false);
    }
    if (mutating) {
      group.controlHolder = "idle";
      broadcastState(gkey);
    }
    const activeAfter = getActiveTab(group);
    broadcastActivity(gkey, {
      command,
      label,
      ref: a.ref ?? null,
      tabId: activeAfter ? activeAfter.id : activeBefore ? activeBefore.id : null,
      phase: "end",
      ok: !errored && !!(result && result.ok !== false),
    });
  }
  if (errored) throw errored;
  return result;
}

// ── 反向通道：回环 HTTP 服务（python_core → 主进程）────────────────────────────

function startBridgeServer() {
  if (bridgeInfo) return Promise.resolve(bridgeInfo);
  const token = crypto.randomBytes(24).toString("hex");

  bridgeServer = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === "GET" && req.url === "/health") {
      return send(200, { ok: true });
    }
    if (req.method !== "POST" || req.url !== "/exec") {
      return send(404, { ok: false, error: "not found" });
    }
    if ((req.headers["x-flops-browser-token"] || "") !== token) {
      return send(403, { ok: false, error: "forbidden" });
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 8 * 1024 * 1024) req.destroy();
    });
    req.on("end", async () => {
      let payload;
      try {
        payload = JSON.parse(raw || "{}");
      } catch (_e) {
        return send(400, { ok: false, error: "invalid json" });
      }
      try {
        // 反向通道 = agent 来源；conversation_id 决定命中哪个会话标签组（Phase 3）。
        const result = await execCommand(String(payload.command || ""), payload.args || {}, {
          origin: "agent",
          conversationId: payload.conversation_id,
        });
        send(200, { ok: true, result });
      } catch (e) {
        send(200, { ok: false, error: String((e && e.message) || e) });
      }
    });
  });

  // 端口 0 → 由系统分配临时端口；只绑回环，不对外暴露。
  // 返回 Promise 并在 listening 后才 resolve：调用方须 await，确保 python_core spawn 前
  // FLOPS_BROWSER_BRIDGE_* 已写入 process.env（否则 Core 拿不到反向通道地址）。
  // 关键：listen 出错时也必须 resolve（不能让 await 永久挂起，否则阻塞 Core 启动 / 整个 app）。
  return new Promise((resolve) => {
    let settled = false;
    const finish = (info) => {
      if (settled) return;
      settled = true;
      resolve(info);
    };
    bridgeServer.on("error", (e) => {
      console.error(`[browser-bridge] server error: ${e && e.message}`);
      finish(null);
    });
    bridgeServer.listen(0, "127.0.0.1", () => {
      const addr = bridgeServer.address();
      const url = `http://127.0.0.1:${addr.port}`;
      bridgeInfo = { url, token };
      process.env.FLOPS_BROWSER_BRIDGE_URL = url;
      process.env.FLOPS_BROWSER_BRIDGE_TOKEN = token;
      console.log(`[browser-bridge] listening on ${url}`);
      finish(bridgeInfo);
    });
  });
}

function stopBridgeServer() {
  try {
    if (bridgeServer) bridgeServer.close();
  } catch (_e) {}
  bridgeServer = null;
}

function destroyAll() {
  for (const gkey of Array.from(groups.keys())) {
    destroyGroup(gkey);
  }
  stopBridgeServer();
}

// ── 渲染层 IPC ───────────────────────────────────────────────────────────────

function registerIpcHandlers(ipcMain) {
  ipcMain.handle("browser:command", async (_e, payload) => {
    const p = payload && typeof payload === "object" ? payload : {};
    try {
      // 渲染层 = user 来源；conversationId 决定命中哪个会话标签组（Phase 3）。
      const result = await execCommand(String(p.command || ""), p.args || {}, {
        origin: "user",
        conversationId: p.conversationId,
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
}

module.exports = {
  configure,
  startBridgeServer,
  stopBridgeServer,
  registerIpcHandlers,
  execCommand,
  destroyAll,
  destroyGroup,
  getBridgeInfo: () => bridgeInfo,
};
