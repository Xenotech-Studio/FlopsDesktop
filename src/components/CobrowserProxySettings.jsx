import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";

/**
 * 内建浏览器「代理」设置页（浏览器设置弹窗的一页）。
 *
 * 形态照 ZeroOmega：**一台代理服务器 + 三种模式**。
 *   · 代理服务器：主机 / 端口 / 协议 / 可选用户名密码（默认 127.0.0.1:7890）
 *   · 模式：直连 / 走代理 / 自动切换
 *   · 自动切换：一张规则表（匹配式 + 走代理/直连），都不命中走 fallback
 * 早先一版做成了"若干情景各配各的代理"，被用户指出过度设计 —— 现实里代理就一台，切的只是走不走。
 *
 * 为什么是自研而不是装 SwitchyOmega：实测 ZeroOmega 3.5.1 在我们这版 Electron 上开机自检就失败
 * （没有 chrome.proxy）。Electron 的 session.setProxy 是一级 API，三种模式实测全通。
 *
 * 真源在主进程 main/cobrowserProxy.js（模型、规则表→PAC、下发到 persist:flopsbrowser），这里只
 * 负责编辑和保存。作用范围是整条分区 = 本机所有 cobrowser 页面（代理是 session 级的）。
 */

const api = () => (typeof window !== "undefined" ? window.cobrowserProxy : null) || null;

const MODES = [
  { id: "direct", label: "直接连接", hint: "完全不走代理" },
  { id: "proxy", label: "走代理", hint: "全部请求都走上面那台代理" },
  { id: "auto", label: "自动切换", hint: "按下面的规则表决定；都不命中走 fallback" },
];

/** 规则种类：与 SwitchyOmega 的条件类型一一对应。 */
const RULE_TYPES = [
  { id: "host", label: "主机通配", placeholder: "*.example.com", tip: "*.a.com 含主域；**.a.com 只含子域；不带 * 为精确主机名" },
  { id: "url", label: "URL 通配", placeholder: "http://*.example.com/path/*", tip: "对整个 URL 通配，协议要写对" },
  { id: "regex", label: "URL 正则", placeholder: "/^https?:\\/\\/ads\\./", tip: "对整个 URL 做正则" },
  { id: "hostRegex", label: "主机正则", placeholder: "host:/\\.cn$/", tip: "对主机名做正则" },
  { id: "keyword", label: "关键词", placeholder: "kw:doubleclick", tip: "URL 含该子串，且只匹配 http（SwitchyOmega 定义）" },
];

const emptyRule = () => ({ type: "host", pattern: "", action: "proxy" });

/** 弹窗关掉 / 切页时如果还有没保存的改动，由外面（CobrowserSettingsModal）通过这个句柄冲一次：
 *    ref.current.isDirty()  草稿与上次读到/存过的那份不一样
 *    ref.current.save()     与点「保存并应用」等价
 *  用户实测：编辑完规则直接关窗口、重开就没了 —— 这一页的编辑不能靠"记得点保存"。 */
const CobrowserProxySettings = forwardRef(function CobrowserProxySettings(_props, ref) {
  const bridge = api();
  const [server, setServer] = useState({ host: "127.0.0.1", port: 7890, protocol: "http", auth: undefined });
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState(""); // 空串 = 不改
  const [clearPassword, setClearPassword] = useState(false);
  const [mode, setMode] = useState("direct");
  const [rules, setRules] = useState([]);
  const [fallback, setFallback] = useState("direct");
  const [buttonEnabled, setButtonEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [pac, setPac] = useState("");
  const [showPac, setShowPac] = useState(false);
  const [probeUrl, setProbeUrl] = useState("https://www.google.com/");
  const [probeResult, setProbeResult] = useState("");

  /** 上次从主进程读到 / 存过的那份的指纹；草稿指纹与它不一样就是 dirty。 */
  const baselineRef = useRef("");
  const fingerprint = (o) =>
    JSON.stringify({
      host: String(o.server.host || ""),
      port: String(o.server.port || ""),
      protocol: o.server.protocol || "http",
      username: o.username || "",
      mode: o.mode,
      rules: (o.rules || []).map((r) => [r.type || "host", r.pattern || "", r.action || "proxy"]),
      fallback: o.fallback,
    });

  const hydrate = useCallback((s) => {
    if (!s) return;
    const srv = s.server || {};
    const user = (srv.auth && srv.auth.username) || "";
    setServer(srv);
    setUsername(user);
    setMode(s.mode || "direct");
    setRules(Array.isArray(s.rules) ? s.rules : []);
    setFallback(s.fallback || "direct");
    setButtonEnabled(!!s.buttonEnabled);
    baselineRef.current = fingerprint({ server: srv, username: user, mode: s.mode || "direct", rules: s.rules || [], fallback: s.fallback || "direct" });
  }, []);

  const dirty = useMemo(
    () =>
      !!password ||
      clearPassword ||
      fingerprint({ server, username, mode, rules, fallback }) !== baselineRef.current,
    [server, username, password, clearPassword, mode, rules, fallback],
  );

  useEffect(() => {
    if (!bridge) return undefined;
    void (async () => {
      try {
        hydrate(await bridge.getState());
      } catch (_e) {}
    })();
    // 别处切了模式（代理下拉）这里也要跟着变 —— 那是外面的真值，基线一并更新，别把它当成未保存的草稿
    return bridge.onState
      ? bridge.onState((s) => {
          if (!s) return;
          setMode(s.mode || "direct");
          try {
            const b = JSON.parse(baselineRef.current || "{}");
            b.mode = s.mode || "direct";
            baselineRef.current = JSON.stringify(b);
          } catch (_e) {}
        })
      : undefined;
  }, [bridge, hydrate]);

  const save = useCallback(async () => {
    if (!bridge) return false;
    setBusy(true);
    setMsg("");
    let ok = false;
    try {
      const auth = { username, password: clearPassword ? null : password };
      const res = await bridge.save({
        server: { host: server.host, port: Number(server.port) || 0, protocol: server.protocol, auth },
        mode,
        rules: rules.filter((r) => r.pattern && r.pattern.trim()),
        fallback,
      });
      if (res?.state) hydrate(res.state);
      setPassword("");
      setClearPassword(false);
      ok = !!(res && res.ok);
      setMsg(ok ? "已保存并生效（已打开的页面刷新后走新线路）" : "保存了，但下发代理失败");
    } catch (_e) {
      setMsg("保存失败");
    } finally {
      setBusy(false);
    }
    return ok;
  }, [bridge, username, password, clearPassword, server, mode, rules, fallback, hydrate]);

  // 最新的 save/dirty 放进 ref，句柄永远拿到当前这一版（外面可能持着旧闭包）
  const latest = useRef({ save, dirty });
  latest.current = { save, dirty };
  useImperativeHandle(
    ref,
    () => ({
      isDirty: () => latest.current.dirty,
      save: () => latest.current.save(),
    }),
    [],
  );

  const loadPac = async () => {
    if (!bridge) return;
    try {
      const r = await bridge.currentPac();
      setPac(r?.pac || "（当前不是「自动切换」模式，没有编译出的 PAC。保存后再看。）");
      setShowPac(true);
    } catch (_e) {}
  };
  const probe = async () => {
    if (!bridge) return;
    try {
      const r = await bridge.resolve(probeUrl);
      setProbeResult(r?.ok ? r.proxy : "查询失败");
    } catch (_e) {
      setProbeResult("查询失败");
    }
  };

  const patchRule = (i, next) => setRules((list) => list.map((r, k) => (k === i ? { ...r, ...next } : r)));
  const removeRule = (i) => setRules((list) => list.filter((_r, k) => k !== i));
  const moveRule = (i, dir) =>
    setRules((list) => {
      const j = i + dir;
      if (j < 0 || j >= list.length) return list;
      const arr = [...list];
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return arr;
    });

  if (!bridge) {
    return (
      <section className="cobrowser-settings-section">
        <h3 className="cobrowser-settings-section-title">代理</h3>
        <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
      </section>
    );
  }

  const hasPassword = !!(server.auth && server.auth.hasPassword);

  return (
    <section className="cobrowser-settings-section">
      <h3 className="cobrowser-settings-section-title">代理</h3>
      <p className="cobrowser-settings-desc">
        与 ZeroOmega 同构：一台代理服务器，三种模式。作用于本机内建浏览器的<strong>全部</strong>页面
        （代理是 session 级的，做不到每个标签各用各的）。切换立即生效，已打开的页面刷新后走新线路。
      </p>

      <label className="cobrowser-settings-check">
        <input
          type="checkbox"
          checked={buttonEnabled}
          onChange={(e) => {
            const v = e.target.checked;
            setButtonEnabled(v);
            try {
              void bridge.setButtonEnabled(v);
            } catch (_err) {}
          }}
        />
        <span>在功能区域显示 proxy 控制按钮</span>
      </label>
      <p className="cobrowser-settings-hint" style={{ marginTop: 0 }}>
        开了之后地址栏「跟随 Agent」右边会多一颗代理按钮，点它就能切模式。关掉只是不显示那颗按钮，代理照常生效。
      </p>

      {/* ── 代理服务器 ─────────────────────────────────────────────────────── */}
      <h4 className="cbset-h4">代理服务器</h4>
      <div className="cbset-row">
        <select value={server.protocol || "http"} onChange={(e) => setServer({ ...server, protocol: e.target.value })}>
          <option value="http">HTTP</option>
          <option value="socks5">SOCKS5</option>
        </select>
        <input
          className="cobrowser-settings-input cbset-grow"
          value={server.host || ""}
          onChange={(e) => setServer({ ...server, host: e.target.value })}
          placeholder="127.0.0.1"
        />
        <span className="cbset-x">:</span>
        <input
          className="cobrowser-settings-input cbset-port"
          value={server.port || ""}
          onChange={(e) => setServer({ ...server, port: e.target.value })}
          placeholder="7890"
        />
      </div>
      <div className="cbset-row">
        <input
          className="cobrowser-settings-input cbset-grow"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="用户名（可选）"
        />
        <input
          className="cobrowser-settings-input cbset-grow"
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setClearPassword(false);
          }}
          placeholder={hasPassword ? "密码（已设置，留空不改）" : "密码（可选）"}
        />
        {hasPassword ? (
          <label className="cobrowser-settings-hint cbset-inline-check">
            <input type="checkbox" checked={clearPassword} onChange={(e) => setClearPassword(e.target.checked)} /> 清除密码
          </label>
        ) : null}
      </div>

      {/* ── 模式 ───────────────────────────────────────────────────────────── */}
      <h4 className="cbset-h4">模式</h4>
      <div className="cbset-modes">
        {MODES.map((m) => (
          <label key={m.id} className={`cbset-mode${mode === m.id ? " is-on" : ""}`}>
            <input type="radio" name="cbset-mode" checked={mode === m.id} onChange={() => setMode(m.id)} />
            <span className="cbset-mode-label">{m.label}</span>
            <span className="cbset-mode-hint">{m.hint}</span>
          </label>
        ))}
      </div>

      {/* ── 自动切换的规则表 ─────────────────────────────────────────────── */}
      {mode === "auto" ? (
        <div className="cbset-rules">
          <p className="cobrowser-settings-hint" style={{ marginTop: 0 }}>
            从上到下第一条命中的规则说了算。匹配式语法与 SwitchyOmega 相同：
            <code>*.example.com</code>（含主域）、<code>**.example.com</code>（只含子域）、
            <code>http://x.com/*</code>、<code>/正则/</code>、<code>host:/正则/</code>、<code>kw:关键词</code>。
          </p>
          {rules.map((r, i) => {
            const t = RULE_TYPES.find((x) => x.id === r.type) || RULE_TYPES[0];
            return (
              <div key={i} className="cbset-row cbset-rule">
                <select value={r.type || "host"} onChange={(e) => patchRule(i, { type: e.target.value })} title={t.tip}>
                  {RULE_TYPES.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                    </option>
                  ))}
                </select>
                <input
                  className="cobrowser-settings-input cbset-grow cbset-mono"
                  value={r.pattern || ""}
                  onChange={(e) => patchRule(i, { pattern: e.target.value })}
                  placeholder={t.placeholder}
                  title={t.tip}
                />
                <select value={r.action || "proxy"} onChange={(e) => patchRule(i, { action: e.target.value })}>
                  <option value="proxy">走代理</option>
                  <option value="direct">直连</option>
                </select>
                <span className="cbset-btns">
                  <button type="button" className="cbset-btn" onClick={() => moveRule(i, -1)} title="上移">↑</button>
                  <button type="button" className="cbset-btn" onClick={() => moveRule(i, 1)} title="下移">↓</button>
                  <button type="button" className="cbset-btn" onClick={() => removeRule(i)} title="删除">✕</button>
                </span>
              </div>
            );
          })}
          <div className="cbset-row">
            <button type="button" className="cbset-btn" onClick={() => setRules((list) => [...list, emptyRule()])}>
              + 添加规则
            </button>
            <span className="cbset-grow" />
            <label className="cobrowser-settings-hint cbset-inline-check">
              都不命中时
              <select value={fallback} onChange={(e) => setFallback(e.target.value)} style={{ marginLeft: 6 }}>
                <option value="direct">直连</option>
                <option value="proxy">走代理</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}

      <div className="cobrowser-settings-actions" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="cobrowser-settings-save" onClick={save} disabled={busy || !dirty}>
          {busy ? "保存中…" : dirty ? "保存并应用" : "已保存"}
        </button>
        <button type="button" className="cbset-btn" onClick={loadPac}>查看生效的 PAC</button>
      </div>
      {msg ? <p className="cobrowser-settings-hint">{msg}</p> : null}

      <div className="cbset-row" style={{ marginTop: 8 }}>
        <input
          className="cobrowser-settings-input cbset-grow"
          value={probeUrl}
          onChange={(e) => setProbeUrl(e.target.value)}
          placeholder="试一个网址，看它走哪条线"
        />
        <button type="button" className="cbset-btn" onClick={probe}>查询</button>
        {probeResult ? <code className="cbset-mono" style={{ fontSize: 12 }}>{probeResult}</code> : null}
      </div>

      {showPac ? <pre className="cbset-pac">{pac}</pre> : null}
    </section>
  );
});

export default CobrowserProxySettings;
