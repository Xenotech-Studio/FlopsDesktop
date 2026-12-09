import { normalizeWebApiScopes } from "../../main/cobrowserWebApiGrants.js";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CobrowserProxySettings from "./CobrowserProxySettings.jsx";
import CobrowserDataPanel from "./CobrowserDataPanel.jsx";
import CobrowserHistoryPanel from "./CobrowserHistoryPanel.jsx";
import CobrowserPermissionsPanel from "./CobrowserPermissionsPanel.jsx";
// **自带样式，不靠全局表**：这个弹窗活在独立的 chrome view 里，那条 view 的页面长驻不重载，
// 全局样式表一旦没到位（dev 的 HMR 半途失败等）弹窗就整个退化成浏览器默认样式（用户实测撞见过）。
// 同一条 view 里的 ⋮ 菜单（CobrowserChromeRoot）从来没这个毛病，因为它的样式是组件内联的 ——
// 这里照它的做法：?raw 拿到文本，渲染时自己 <style> 进去。见 CobrowserSettingsModal.css 的文件头。
import settingsCss from "./CobrowserSettingsModal.css?raw";
import { createPortal } from "react-dom";
import { Database, Gauge, History, Lock, Network, ShieldCheck, Wrench, X } from "lucide-react";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";

/** 校验一条「安全上下文白名单」origin，规则与主进程 main/settings.js 的同名函数一致。
 *
 *  这里这一份**只为即时反馈**（让用户当场看到哪一行写错了），主进程那份才是信任边界 ——
 *  保存时会再归一化一次，渲染层传什么过去都不影响最终落盘的形状。 */
function normalizeTrustedInsecureOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  let u;
  try {
    u = new URL(raw);
  } catch {
    return "";
  }
  if (u.protocol !== "http:" || !u.hostname || u.username || u.password) return "";
  return u.origin;
}

function normalizeMemorySaverOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return "";
    return url.origin;
  } catch {
    return "";
  }
}

/**
 * 内建浏览器设置弹窗（入口：cobrowser 地址栏右上角 ⋮ →「设置…」）。
 *
 * **为什么不放进全局设置页**：它是浏览器自己的设置，配置的时机永远是"我正在这个页面上遇到了
 * 问题"，跑去全局设置页翻一遍再回来是绕远路。所以入口贴着浏览器本身。
 *
 * **但它配的是本机级的东西**（写进 settings.json，对所有对话、所有标签生效）—— 入口开在某个
 * 对话的面板里，不说清楚会被当成"这个对话的设置"，故副标题显式点明。
 *
 * bridge 自取 window.flopsCore：与 CobrowserPane 同款（那边也是自取），不必让面板多透传一层。
 */
const MODAL_PAGES = [
  { id: "proxy", label: "代理", Icon: Network },
  { id: "performance", label: "性能", Icon: Gauge },
  { id: "security", label: "安全上下文", Icon: Lock },
  { id: "devtools", label: "开发者工具", Icon: Wrench },
];

const TAB_PAGES = [
  { id: "proxy", label: "代理", Icon: Network },
  { id: "performance", label: "性能", Icon: Gauge },
  { id: "data", label: "浏览数据管理", Icon: Database },
  { id: "history", label: "浏览历史", Icon: History },
  { id: "permissions", label: "网站权限", Icon: ShieldCheck },
  { id: "security", label: "安全上下文", Icon: Lock },
  { id: "devtools", label: "开发者工具", Icon: Wrench },
];

export default function CobrowserSettingsModal({
  onClose = () => {},
  initialPage = "",
  variant = "modal",
  activeSubpage = "",
  onSubpageChange = null,
  managementBridge = null,
  currentOrigin = "",
  refreshNonce = 0,
  onOpenUrl = null,
  onOpenTab = null,
}) {
  const isTab = variant === "tab";
  const pages = isTab ? TAB_PAGES : MODAL_PAGES;
  const resolvePage = useCallback(
    (candidate) => (pages.some((x) => x.id === candidate) ? candidate : pages[0].id),
    [pages],
  );
  // 左侧栏分页。tab 模式下与 flops://settings[/<subpage>] 路由双向同步；
  // modal 模式下 initialPage 由主进程随 present 下发。
  const [page, setPage] = useState(() => resolvePage(isTab ? activeSubpage : initialPage));
  useEffect(() => {
    if (!isTab) return;
    setPage(resolvePage(activeSubpage));
  }, [isTab, activeSubpage, resolvePage]);

  // 代理页是编辑即保存（防抖），但关窗 / 切页那一下防抖可能还没到点，密码框里也可能有没提交的字，
  // 所以关闭和切页前都先问它一句"还有没存的吗"，有就替它冲掉（句柄见 CobrowserProxySettings）。
  const proxyRef = useRef(null);
  const flushProxy = useCallback(async () => {
    const h = proxyRef.current;
    if (!h) return;
    try {
      if (h.isDirty()) await h.save();
    } catch (_e) {}
  }, []);
  useEffect(() => () => {
    void flushProxy();
  }, [flushProxy]);
  const closeWithFlush = useCallback(() => {
    void flushProxy().finally(() => onClose());
  }, [flushProxy, onClose]);
  const switchPage = useCallback(
    (id) => {
      if (id === page) return;
      // 先冲代理页的草稿再换页（换页会把那一页卸掉）
      void flushProxy().finally(() => {
        setPage(id);
        if (isTab && typeof onSubpageChange === "function") onSubpageChange(id);
      });
    },
    [page, flushProxy, isTab, onSubpageChange],
  );
  const coreApi = typeof window !== "undefined" ? window.flopsCore : null;
  const supported = !!coreApi && typeof coreApi.getCobrowserTrustedInsecureOrigins === "function";

  const [draft, setDraft] = useState("");
  const [applied, setApplied] = useState([]);
  const [saved, setSaved] = useState([]);
  /** 网页调用外壳 API（window.flops.showDocument）的永久授权表：[{ origin, scopes, at }]。
   *  只读 + 撤销；添加只能在确认卡上做（授权必须发生在"看到了那个请求"的当下）。 */
  const grantsSupported = !!coreApi && typeof coreApi.getCobrowserWebApiGrants === "function";
  const [webGrants, setWebGrants] = useState([]);
  useEffect(() => {
    if (!grantsSupported) return undefined;
    let alive = true;
    void (async () => {
      try {
        const res = await coreApi.getCobrowserWebApiGrants();
        if (alive && res && Array.isArray(res.grants)) setWebGrants(res.grants);
      } catch {
        /* 读不到就空表 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [coreApi, grantsSupported]);
  const revokeWebGrant = async (origin) => {
    try {
      const res = await coreApi.revokeCobrowserWebApi({ origin });
      if (res && Array.isArray(res.grants)) setWebGrants(res.grants);
    } catch {
      /* ignore */
    }
  };
  const [busy, setBusy] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEscClaim(!isTab);

  useEffect(() => {
    if (!supported) return undefined;
    let alive = true;
    void (async () => {
      try {
        const res = await coreApi.getCobrowserTrustedInsecureOrigins();
        if (!alive || !res) return;
        const list = Array.isArray(res.origins) ? res.origins : [];
        setSaved(list);
        setDraft(list.join("\n"));
        setApplied(Array.isArray(res.applied) ? res.applied : []);
      } catch {
        /* 读不到就保持空态，用户仍可写入 */
      } finally {
        if (alive) setLoaded(true);
      }
    })();
    return () => {
      alive = false;
    };
  }, [coreApi, supported]);

  // Esc 关闭（仅 modal 模式）。tab 模式作为普通浏览器标签页，不拦截全局 Esc。
  useEffect(() => {
    if (isTab) return undefined;
    const onKey = (ev) => {
      if (ev.key !== "Escape" || ev.repeat) return;
      ev.preventDefault();
      closeWithFlush();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isTab, closeWithFlush]);

  /** 逐行解析草稿：合法的归一化留下，非法的原样留着报给用户（**不静默吞掉**，
   *  否则用户以为自己加上了，实际上那一行被丢了 —— 这个开关写错不会报错，只会不生效）。 */
  const parsed = useMemo(() => {
    const ok = [];
    const bad = [];
    for (const line of String(draft || "").split(/[\r\n,]+/)) {
      const t = line.trim();
      if (!t) continue;
      const origin = normalizeTrustedInsecureOrigin(t);
      if (origin) {
        if (!ok.includes(origin)) ok.push(origin);
      } else if (!bad.includes(t)) {
        bad.push(t);
      }
    }
    return { ok, bad };
  }, [draft]);

  const sameList = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const dirty = !sameList(parsed.ok, saved);
  const needsRestart = loaded && sameList(parsed.ok, saved) && !sameList(saved, applied);

  // ── 开发者工具增强模式（本机 CDP 调试端口）──────────────────────────────────
  // 与白名单同构：存盘值 / 本次启动生效值 / 要不要重启。开关是即时保存的（没有草稿态），
  // 因为它就一个布尔值，"保存"按钮反而多余。
  const devtoolsSupported = !!coreApi && typeof coreApi.getCobrowserDevtoolsEnhanced === "function";
  const [devtoolsDraft, setDevtoolsDraft] = useState(false);
  const [devtoolsApplied, setDevtoolsApplied] = useState(false);
  const [devtoolsBusy, setDevtoolsBusy] = useState(false);
  const devtoolsNeedsRestart = devtoolsDraft !== devtoolsApplied;

  const memorySaverSupported = !!coreApi && typeof coreApi.getCobrowserMemorySaver === "function";
  const [memorySaver, setMemorySaver] = useState({
    mode: "off", timeoutMs: 0, releasedCount: 0, liveSessions: 0,
    explicit: false, trustedOrigins: [], currentOrigin: "", currentOriginTrusted: false,
  });
  const [memorySaverBusy, setMemorySaverBusy] = useState(false);

  useEffect(() => {
    if (!memorySaverSupported) return undefined;
    let alive = true;
    void coreApi.getCobrowserMemorySaver().then((value) => {
      if (alive && value) setMemorySaver(value);
    }).catch(() => {});
    return () => { alive = false; };
  }, [coreApi, memorySaverSupported, refreshNonce]);

  const updateMemorySaver = async ({
    mode = memorySaver.mode,
    trustedOrigins = memorySaver.trustedOrigins,
    modeExplicit = false,
  } = {}) => {
    setMemorySaver((current) => ({ ...current, mode, trustedOrigins }));
    setMemorySaverBusy(true);
    try {
      const next = await coreApi.setCobrowserMemorySaver({ mode, trustedOrigins, modeExplicit });
      if (next) setMemorySaver(next);
    } catch {
      try {
        const current = await coreApi.getCobrowserMemorySaver();
        if (current) setMemorySaver(current);
      } catch {}
    } finally {
      setMemorySaverBusy(false);
    }
  };
  const onMemorySaverMode = (mode) => updateMemorySaver({ mode, modeExplicit: true });
  // A site-scoped settings surface names its target explicitly. Fall back to
  // the main-process presented tab only for the generic settings surface.
  const memorySaverCurrentOrigin = normalizeMemorySaverOrigin(currentOrigin || memorySaver.currentOrigin);
  const setMemorySaverOriginTrust = (origin, trusted) => {
    const normalized = normalizeMemorySaverOrigin(origin);
    if (!normalized) return;
    const existing = Array.isArray(memorySaver.trustedOrigins) ? memorySaver.trustedOrigins : [];
    const trustedOrigins = trusted
      ? [...new Set([...existing, normalized])]
      : existing.filter((item) => item !== normalized);
    void updateMemorySaver({ trustedOrigins });
  };

  useEffect(() => {
    if (!devtoolsSupported) return undefined;
    let alive = true;
    void (async () => {
      try {
        const res = await coreApi.getCobrowserDevtoolsEnhanced();
        if (!alive || !res) return;
        setDevtoolsDraft(res.enabled === true);
        setDevtoolsApplied(res.applied === true);
      } catch {
        /* 读不到就按未开启显示 */
      }
    })();
    return () => {
      alive = false;
    };
  }, [coreApi, devtoolsSupported]);

  const onToggleDevtools = async (next) => {
    setDevtoolsDraft(next); // 乐观：勾选框要跟手
    setDevtoolsBusy(true);
    try {
      const res = await coreApi.setCobrowserDevtoolsEnhanced({ enabled: next });
      if (res) {
        setDevtoolsDraft(res.enabled === true);
        setDevtoolsApplied(res.applied === true);
      }
    } catch {
      setDevtoolsDraft(!next); // 写失败就弹回去，别显示成已开
    } finally {
      setDevtoolsBusy(false);
    }
  };

  const onSave = async () => {
    if (!supported || busy) return;
    setBusy(true);
    try {
      const res = await coreApi.setCobrowserTrustedInsecureOrigins({ origins: parsed.ok });
      const list = Array.isArray(res?.origins) ? res.origins : parsed.ok;
      setSaved(list);
      setDraft(list.join("\n"));
      if (Array.isArray(res?.applied)) setApplied(res.applied);
    } catch {
      /* 写失败：草稿保留，用户可重试 */
    } finally {
      setBusy(false);
    }
  };

  /** 立刻重启应用让白名单生效。
   *
   *  **先保存再重启**：按钮只在 needsRestart（草稿=已存盘、但≠本次启动生效的那份）时出现，
   *  正常路径下没有未存的改动；但用户完全可能保存后又敲了一行再点重启，那一行不能被重启吞掉。
   *  落盘本身是安全的 —— 主进程 writeWindowCloseSetting 用的是 fs.writeFileSync（同步），
   *  IPC 一返回文件就已经在盘上，不需要额外 flush。 */
  const onRelaunch = async () => {
    if (!supported || busy || relaunching) return;
    setRelaunching(true); // 防连点：app.relaunch() 调多次会在退出后起多个实例
    try {
      if (dirty) await onSave();
      await coreApi.relaunchApp?.();
    } catch {
      setRelaunching(false); // 没退成（不支持/抛错）就把按钮放回去，别卡在"重启中…"
    }
  };

  const splitBody = (
    <div className={`cobrowser-settings-body cbset-split${isTab ? " cb-settings-page-body" : ""}`}>
      <nav className="cbset-nav" aria-label="内建浏览器设置分页">
        {pages.map((x) => {
          const NavIcon = x.Icon;
          return (
            <button
              key={x.id}
              type="button"
              className={`cbset-nav-item${page === x.id ? " is-on" : ""}`}
              aria-current={page === x.id ? "page" : undefined}
              onClick={() => switchPage(x.id)}
            >
              {isTab && NavIcon ? <NavIcon size={14} strokeWidth={2} className="cbset-nav-icon" aria-hidden="true" /> : null}
              <span>{x.label}</span>
            </button>
          );
        })}
      </nav>
      <div className="cbset-page">
      {/* 代理情景（自研的 SwitchyOmega 等价物，真源在 main/cobrowserProxy.js） */}
      {page === "proxy" ? <CobrowserProxySettings ref={proxyRef} /> : null}
      {isTab && page === "data" ? (
        managementBridge ? (
          <CobrowserDataPanel
            variant="embedded"
            bridge={managementBridge}
            currentOrigin={currentOrigin}
            refreshNonce={refreshNonce}
            onOpenTab={onOpenTab}
          />
        ) : (
          <p className="cobrowser-settings-hint">当前环境不支持管理本机浏览数据。</p>
        )
      ) : null}
      {isTab && page === "history" ? (
        managementBridge ? (
          <CobrowserHistoryPanel
            variant="embedded"
            bridge={managementBridge}
            refreshNonce={refreshNonce}
            onOpenUrl={onOpenUrl}
          />
        ) : (
          <p className="cobrowser-settings-hint">当前环境不支持查看本机浏览历史。</p>
        )
      ) : null}
      {isTab && page === "permissions" ? (
        managementBridge ? (
          <CobrowserPermissionsPanel
            variant="embedded"
            bridge={managementBridge}
            refreshNonce={refreshNonce}
          />
        ) : (
          <p className="cobrowser-settings-hint">当前环境不支持管理本机网站权限。</p>
        )
      ) : null}
      {page === "security" ? (
          <section className="cobrowser-settings-section">
            <h3 className="cobrowser-settings-section-title">安全上下文白名单</h3>
            <p className="cobrowser-settings-desc">
              浏览器只在<strong>安全上下文</strong>（https 或 localhost）里暴露 WebCodecs、摄像头/麦克风、地理位置、通知、Service
              Worker 这些能力。访问 <code className="settings-code-inline">http://192.168.x.x:8080</code>{" "}
              这类局域网地址时它们全部不可用，站点通常会自动降级（例如高画质离线渲染退回实时录屏）。把地址写在下面，内建浏览器就会把它当作安全来源。
            </p>
            {supported ? (
              <>
                <textarea
                  className="cobrowser-settings-input"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={"http://192.168.1.50:8080\nhttp://nas.local:9000"}
                  rows={4}
                  spellCheck={false}
                  aria-label="视为安全上下文的 http 地址，每行一个"
                />
                <p className="cobrowser-settings-hint">
                  每行一个，必须是完整地址：<code className="settings-code-inline">http://主机:端口</code>
                  。端口要和实际站点一致（80 端口可省略）。不支持{" "}
                  <code className="settings-code-inline">http://192.168.*</code> 这类通配 —— 这个开关只认精确地址，写通配等于没写。
                </p>
                {parsed.bad.length ? (
                  <p className="cobrowser-settings-hint cobrowser-settings-bad">
                    这几行无法识别，保存时会被丢弃：{parsed.bad.join("、")}
                  </p>
                ) : null}
                <div className="cobrowser-settings-actions">
                  <button
                    type="button"
                    className="cobrowser-settings-save"
                    onClick={onSave}
                    disabled={busy || relaunching || !dirty}
                  >
                    {busy ? "保存中…" : dirty ? "保存" : "已保存"}
                  </button>
                  {needsRestart ? (
                    <>
                      <span className="cobrowser-settings-restart">已保存，重启 Flops 后生效</span>
                      <button
                        type="button"
                        className="cobrowser-settings-relaunch"
                        onClick={onRelaunch}
                        disabled={relaunching}
                        title="关闭并重新打开 Flops，让白名单生效"
                      >
                        {relaunching ? "重启中…" : "立刻重启"}
                      </button>
                    </>
                  ) : null}
                </div>
                {needsRestart ? (
                  <p className="cobrowser-settings-hint cobrowser-settings-relaunch-note">
                    会关闭并重新打开应用，进行中的任务会中断。
                  </p>
                ) : null}
                <p className="cobrowser-settings-hint cobrowser-settings-warn">
                  <strong>风险须知</strong>：列进来的地址会拿到上述全部能力，而局域网 http 是明文的 ——
                  同一网络里任何人只要拿到那个 IP（ARP 欺骗、DHCP 重新分配等），就继承了这些权限，页面内容也可能被中途篡改。
                  内建浏览器所有对话共用一份浏览数据，这类站点注册的 Service Worker 会长期留存。只加你自己的、清楚来路的地址；
                  条件允许时优先给站点上 https，或用 <code className="settings-code-inline">http://localhost</code>（可 ssh -L
                  转发到本机），那两种方式不需要放宽任何设置。
                </p>
              </>
            ) : (
              <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
            )}
          </section>
          ) : null}
          {page === "security" ? (
          <section className="cobrowser-settings-section">
            <h3 className="cobrowser-settings-section-title">网页 API 授权</h3>
            <p className="cobrowser-settings-desc">
              网页可以调用 <code className="settings-code-inline">window.flops.showDocument({"{ uri }"})</code>{" "}
              请求在 Cocoder 里打开本地文件或文件夹。默认每次都会弹确认卡；在卡上选了「永远允许此站点」的站点会记在这里，
              之后它的请求不再询问、直接执行（路径仍必须落在 Cocoder 已打开的工作区内，否则会弹目录选择框）。
              撤销后下次请求恢复询问。insertReference 可将外部引用插入当前草稿，每次仍需确认目标。授权仅包含确认时列出的操作，未来新增能力需要另行授权。
            </p>
            {grantsSupported ? (
              webGrants.length === 0 ? (
                <p className="cobrowser-settings-hint">还没有永久授权的站点。</p>
              ) : (
                <ul className="cbset-grants">
                  {webGrants.map((g) => (
                    <li key={g.origin} className="cbset-grant">
                      <code className="settings-code-inline cbset-grant-origin">{g.origin}</code>
                      <span className="cbset-grant-scope">
                        {normalizeWebApiScopes(g.scopes).map((scope) => scope === "showDocument" ? "打开本地路径" : scope === "insertReference" ? "插入外部引用" : scope).join("、")}
                      </span>
                      <button type="button" className="cbset-btn" onClick={() => void revokeWebGrant(g.origin)}>
                        撤销
                      </button>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
            )}
          </section>
          ) : null}

          {page === "performance" ? (
          <section className="cobrowser-settings-section">
            <h3 className="cobrowser-settings-section-title">后台标签内存节省</h3>
            <p className="cobrowser-settings-desc">
              仅回收本机已经打开、长期处于后台且最近没有使用的网页实体；切回时以同一标签身份、网址和本机浏览会话重新加载。
              远端设备上的实体不会被关闭，尚未在本机打开的共享标签也不会因此加载或发起网络请求。
              默认使用平衡档（后台 4 小时）。回收强度和动态站点信任都只保存在本机；重新加载无法恢复任意网页的内存状态。
            </p>
            {memorySaverSupported ? (
              <>
                <label className="cobrowser-settings-field">
                  <span>回收强度</span>
                  <select
                    value={memorySaver.mode}
                    disabled={memorySaverBusy}
                    onChange={(event) => void onMemorySaverMode(event.target.value)}
                    aria-label="后台标签内存节省强度"
                  >
                    <option value="off">关闭</option>
                    <option value="aggressive">积极（后台 2 小时）</option>
                    <option value="medium">平衡（后台 4 小时）</option>
                    <option value="conservative">保守（后台 6 小时）</option>
                  </select>
                </label>
                <p className="cobrowser-settings-hint">
                  每 5 分钟最多回收一个最久未用的合格标签。当前有 {Number(memorySaver.liveSessions || 0)} 个本机网页实体；
                  本次运行已安全回收 {Number(memorySaver.releasedCount || 0)} 个。修改后立即生效，无需重启。
                  {memorySaver.explicit
                    ? " 当前档位是你在本机明确选择的设置。"
                    : " 当前使用本机默认的平衡档；选择任一档位后会记住该选择。"}
                </p>
                {memorySaverCurrentOrigin ? (
                  <div className="cobrowser-settings-actions">
                    <button
                      type="button"
                      className="cbset-btn"
                      disabled={memorySaverBusy}
                      onClick={() => setMemorySaverOriginTrust(
                        memorySaverCurrentOrigin,
                        !(memorySaver.trustedOrigins || []).includes(memorySaverCurrentOrigin),
                      )}
                    >
                      {(memorySaver.trustedOrigins || []).includes(memorySaverCurrentOrigin)
                        ? "撤销当前站点的动态页信任"
                        : "信任当前站点并允许回收动态页"}
                    </button>
                    <code className="settings-code-inline">{memorySaverCurrentOrigin}</code>
                  </div>
                ) : null}
                {(memorySaver.trustedOrigins || []).length ? (
                  <ul className="cbset-grants">
                    {memorySaver.trustedOrigins.map((origin) => (
                      <li key={origin} className="cbset-grant">
                        <code className="settings-code-inline cbset-grant-origin">{origin}</code>
                        <button
                          type="button"
                          className="cbset-btn"
                          disabled={memorySaverBusy}
                          onClick={() => setMemorySaverOriginTrust(origin, false)}
                        >撤销</button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="cobrowser-settings-hint">尚未信任任何动态站点；脚本页和交互页不会自动回收。</p>
                )}
                <p className="cobrowser-settings-hint cobrowser-settings-warn">
                  未信任站点仍只有通过完整监控和释放前复查的静态页面才可能回收。信任是精确 origin、仅限本机，且仍需先明确开启上方回收模式；不会继承到子域、重定向站点或 iframe。
                  信任动态站点表示你接受重新加载会丢失任意 JavaScript 内存，例如 SPA 中只存在于内存的筛选、展开状态、画布内容或按钮产生但未持久化的修改。
                  普通 input/textarea/select 的可信输入事件及与默认值不同的当前值、contenteditable 输入、活动 Agent、音视频、下载、投屏/捕获和开发者工具仍会阻止回收；
                  但 Electron 无法等价获得 Chrome 的 HadUserEdits/PageLiveState，也无法可靠识别自定义编辑器、canvas、WebAssembly、闭包或 Agent 已完成操作后仍只存在于页面内存的状态。只信任你确认可安全重载的站点。
                </p>
              </>
            ) : (
              <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
            )}
          </section>
          ) : null}

          {/* 开发者工具增强模式：本机 CDP 调试端口。与白名单同款「存盘值 / 本次生效值 / 要不要重启」三元组。 */}
          {page === "devtools" ? (
          <section className="cobrowser-settings-section">
            <h3 className="cobrowser-settings-section-title">开发者工具增强模式</h3>
            <p className="cobrowser-settings-desc">
              <strong>普通模式已可完整使用 F12</strong>：Elements、Console、Network 等面板走 Electron 标准连接，
              开发者工具自身的 ⋮ 菜单可直接选择左/右/下停靠或独立窗口，顶栏可关闭；浏览器地址栏的 ⋮ 菜单保留备用入口，尺寸可拖动分界线调整。
              开启本实验选项只是改用 Chrome 自带的 Dock 外壳，不增加调试面板功能。
            </p>
            {devtoolsSupported ? (
              <>
                <label className="cobrowser-settings-check">
                  <input
                    type="checkbox"
                    checked={devtoolsDraft}
                    disabled={devtoolsBusy}
                    onChange={(e) => void onToggleDevtools(e.target.checked)}
                  />
                  <span>启用开发者工具增强模式</span>
                </label>
                {devtoolsNeedsRestart ? (
                  <p className="cobrowser-settings-hint cobrowser-settings-restart">已保存，重启 Flops 后生效。</p>
                ) : null}
                <p className="cobrowser-settings-hint cobrowser-settings-warn">
                  <strong>风险须知</strong>：它的实现方式是在启动时打开一个<strong>仅监听本机</strong>的调试端口
                  （端口号由系统随机分配）。网页那一侧已经堵死——只放行开发者工具自己的来源，你浏览的任何网站都连不上它。
                  但<strong>本机上以你的身份运行的其它程序可以连上这个端口，从而完全控制内建浏览器</strong>：读取
                  cookie 与登录态、执行任意脚本、截屏。如果这台机器上可能跑着来路不明的程序，就别开它——
                  日常调试请保持关闭，使用开发者工具 ⋮ 菜单里的停靠控件和顶栏关闭键。
                </p>
              </>
            ) : (
              <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
            )}
          </section>
          ) : null}
          </div>
        </div>
  );

  if (isTab) {
    return (
      <div className="cb-settings-page" role="region" aria-label="内建浏览器设置">
        <style>{settingsCss}</style>
        <header className="cobrowser-settings-head cb-settings-page-head">
          <div className="cb-settings-page-title-wrap">
            <h2 className="cobrowser-settings-title">内建浏览器设置</h2>
            <span className="cb-settings-page-badge">仅此设备 · 对本机所有对话生效</span>
          </div>
        </header>
        {splitBody}
      </div>
    );
  }

  return createPortal(
    <>
    <style>{settingsCss}</style>
    <div className="cobrowser-settings-backdrop" {...backdropDismiss(closeWithFlush)}>
      <div className="cobrowser-settings-card" role="dialog" aria-modal="true" aria-label="内建浏览器设置">
        <div className="cobrowser-settings-head">
          <div>
            <h2 className="cobrowser-settings-title">内建浏览器设置</h2>
            <p className="cobrowser-settings-subtitle">对本机所有对话生效</p>
          </div>
          <button type="button" className="cobrowser-settings-close" onClick={closeWithFlush} aria-label="关闭" title="关闭">
            <X size={16} />
          </button>
        </div>
        {splitBody}
      </div>
    </div>
    </>,
    document.body,
  );
}
