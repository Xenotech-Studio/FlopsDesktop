import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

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
 * 负责编辑。作用范围是整条分区 = 本机所有 cobrowser 页面（代理是 session 级的）。
 *
 * 编辑即保存：这一页没有「保存」按钮 —— 任何改动都会在防抖后自动 cobrowserProxy.save 并立即生效，
 * 底下只有一行状态（保存中… / 已自动保存 ✓）。用户实测过"编辑完直接关窗口、重开就没了"，靠"记得点保存"
 * 不现实；而既然每次改动都已经生效了，再放一颗「应用」按钮反而让人疑惑它还要应用什么。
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

/** 自动保存的防抖。打字（主机 / 端口 / 用户名 / 匹配式）攒 TYPE_MS 再存，一次连续输入只存一次；
 *  单击类改动（模式 / 规则增删挪 / 各下拉）攒 QUICK_MS —— 连点几下 ↑ 也只存一次，人感觉不到延迟。 */
const TYPE_MS = 500;
const QUICK_MS = 150;

/** 会被自动保存盯着的字段的指纹；密码不在里面（见下）。
 *  匹配式为空的规则行不算数（保存时也会被滤掉）：点「+ 添加规则」只是多了个空行，不值得存一次。 */
const fingerprint = (o) =>
  JSON.stringify({
    host: String(o.server.host || ""),
    port: String(o.server.port || ""),
    protocol: o.server.protocol || "http",
    username: o.username || "",
    mode: o.mode,
    rules: (o.rules || [])
      .filter((r) => r.pattern && r.pattern.trim())
      .map((r) => [r.type || "host", r.pattern || "", r.action || "proxy"]),
    fallback: o.fallback,
  });

const STATUS_TEXT = {
  idle: "改动会自动保存并立即生效",
  pending: "有改动，马上自动保存…",
  saving: "保存中…",
  saved: "已自动保存 ✓ 已生效（当前本机页面自动刷新，表单提交页除外）",
  error: "保存失败",
};

/** 外面（CobrowserSettingsModal）在关窗 / 切页前通过这个句柄兜底冲一次：
 *    ref.current.isDirty()  还有没落盘的草稿（含防抖计时中的、密码框里没提交的）
 *    ref.current.save()     跳过防抖立刻存，连密码框一起
 *  正常情况下自动保存早就存完了，这只是关窗恰好撞上防抖窗口时的保险。 */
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
  const [status, setStatus] = useState("idle"); // idle | pending | saving | saved | error
  const [msg, setMsg] = useState("");
  const [pac, setPac] = useState("");
  const [showPac, setShowPac] = useState(false);
  const [probeUrl, setProbeUrl] = useState("https://www.google.com/");
  const [probeResult, setProbeResult] = useState("");

  /** 上次从主进程读到 / 存过的那份的指纹；草稿指纹与它不一样就是有没存的改动。 */
  const baselineRef = useRef("");
  /** 还没从主进程读到真值前，别把初始默认值当成"改动"存回去。 */
  const loadedRef = useRef(false);
  const timerRef = useRef(null);
  /** 下一次自动保存用的防抖时长；单击类改动把它压到 QUICK_MS，effect 消费后复位。 */
  const delayRef = useRef(TYPE_MS);
  /** 保存串行化：上一次还没回来就又要存，排队而不是并发（避免旧请求后到把新值盖掉）。 */
  const chainRef = useRef(Promise.resolve(false));
  const inflightRef = useRef(0);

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
    loadedRef.current = true;
  }, []);

  const draftFp = fingerprint({ server, username, mode, rules, fallback });
  const dirty = !!password || clearPassword || draftFp !== baselineRef.current;

  useEffect(() => {
    if (!bridge) return undefined;
    void (async () => {
      try {
        hydrate(await bridge.getState());
      } catch (_e) {}
    })();
    // 别处切了模式这里也要跟着变 —— 那是外面的真值，基线一并更新，别把它当成未保存的草稿。
    // 但自己的保存回声 / 还有草稿在防抖里时不动：不能让外面的值把正在编辑的草稿盖掉。
    return bridge.onState
      ? bridge.onState((s) => {
          if (!s || inflightRef.current > 0 || timerRef.current) return;
          setMode(s.mode || "direct");
          try {
            const b = JSON.parse(baselineRef.current || "{}");
            b.mode = s.mode || "direct";
            baselineRef.current = JSON.stringify(b);
          } catch (_e) {}
        })
      : undefined;
  }, [bridge, hydrate]);

  /** 真正发一次 save。withPassword=false 时密码传空串（= 不改）：自动保存只管指纹里的字段，
   *  密码框里打了一半的内容不会被顺手送出去；密码只在失焦 / 勾「清除密码」/ 关窗兜底时提交。 */
  const doSave = useCallback(
    async (withPassword) => {
      if (!bridge) return false;
      const fp = fingerprint({ server, username, mode, rules, fallback });
      const prevBaseline = baselineRef.current;
      const pw = withPassword ? (clearPassword ? null : password) : "";
      inflightRef.current += 1;
      setStatus("saving");
      setMsg("");
      // 先把基线推到这一版：关窗兜底看到的就是"没有没存的"，不会再重复发一次
      baselineRef.current = fp;
      let ok = false;
      try {
        const res = await bridge.save({
          server: { host: server.host, port: Number(server.port) || 0, protocol: server.protocol, auth: { username, password: pw } },
          mode,
          rules: rules.filter((r) => r.pattern && r.pattern.trim()),
          fallback,
        });
        ok = !!(res && res.ok);
        if (res && res.state) {
          // 不整份 hydrate（会把正在打的字冲掉），只同步主进程才知道的：有没有密码、按钮开关
          const srv = res.state.server || {};
          setServer((cur) => ({ ...cur, auth: srv.auth }));
          setButtonEnabled(!!res.state.buttonEnabled);
        }
        if (withPassword) {
          setPassword("");
          setClearPassword(false);
        }
        setStatus(ok ? "saved" : "error");
        setMsg(ok ? "" : "已保存，但下发代理失败");
      } catch (_e) {
        if (baselineRef.current === fp) baselineRef.current = prevBaseline;
        setStatus("error");
        setMsg("保存失败");
      } finally {
        inflightRef.current -= 1;
      }
      return ok;
    },
    [bridge, server, username, password, clearPassword, mode, rules, fallback],
  );

  // 最新的 doSave/dirty 放进 ref：计时器回调、卸载清理、外面的句柄都可能持着旧闭包
  const latest = useRef({ doSave, dirty, clearPassword });
  latest.current = { doSave, dirty, clearPassword };

  const cancelTimer = () => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };
  const runSave = useCallback((withPassword) => {
    const p = chainRef.current.then(() => latest.current.doSave(withPassword)).catch(() => false);
    chainRef.current = p;
    return p;
  }, []);

  // 自动保存：指纹里的任何字段变了就（重新）起防抖；计时到了存最新的草稿。
  // 「清除密码」也走这里（它不在指纹里，单独当条件），此时带上密码字段。
  useEffect(() => {
    const delay = delayRef.current;
    delayRef.current = TYPE_MS;
    if (!loadedRef.current) return;
    if (draftFp === baselineRef.current && !clearPassword) return;
    cancelTimer();
    setStatus("pending");
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void runSave(latest.current.clearPassword);
    }, delay);
  }, [draftFp, clearPassword, runSave]);

  // 卸载（关窗 / 切页 / 主进程把 chrome view 切去别的模式）时防抖还没到点：立刻发出去，别让这几百毫秒里的改动丢了
  useEffect(
    () => () => {
      if (!timerRef.current) return;
      cancelTimer();
      void runSave(latest.current.clearPassword);
    },
    [runSave],
  );

  const saveNow = useCallback(() => {
    cancelTimer();
    return runSave(true);
  }, [runSave]);

  useImperativeHandle(
    ref,
    () => ({
      isDirty: () => latest.current.dirty || !!timerRef.current,
      save: () => saveNow(),
    }),
    [saveNow],
  );

  /** 单击类改动：把这次自动保存的防抖压短。 */
  const quick = (fn) => (...args) => {
    delayRef.current = QUICK_MS;
    fn(...args);
  };

  const loadPac = async () => {
    if (!bridge) return;
    try {
      const r = await bridge.currentPac();
      setPac(r?.pac || "（当前不是「自动切换」模式，没有编译出的 PAC。）");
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
  const removeRule = quick((i) => setRules((list) => list.filter((_r, k) => k !== i)));
  const moveRule = quick((i, dir) =>
    setRules((list) => {
      const j = i + dir;
      if (j < 0 || j >= list.length) return list;
      const arr = [...list];
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return arr;
    }),
  );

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
        （代理是 session 级的，做不到每个标签各用各的）。改动生效后自动刷新当前本机页面；后台正常页不刷新，后台网络错误页在激活时重试。表单提交页不会自动重放。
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
        <select value={server.protocol || "http"} onChange={quick((e) => setServer({ ...server, protocol: e.target.value }))}>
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
          onBlur={() => {
            // 密码不逐字自动存（半截密码不该送出去），离开输入框时一次提交
            if (password) void saveNow();
          }}
          placeholder={hasPassword ? "密码（已设置，留空不改）" : "密码（可选）"}
        />
        {hasPassword ? (
          <label className="cobrowser-settings-hint cbset-inline-check">
            <input type="checkbox" checked={clearPassword} onChange={quick((e) => setClearPassword(e.target.checked))} /> 清除密码
          </label>
        ) : null}
      </div>

      {/* ── 模式 ───────────────────────────────────────────────────────────── */}
      <h4 className="cbset-h4">模式</h4>
      <div className="cbset-modes">
        {MODES.map((m) => (
          <label key={m.id} className={`cbset-mode${mode === m.id ? " is-on" : ""}`}>
            <input type="radio" name="cbset-mode" checked={mode === m.id} onChange={quick(() => setMode(m.id))} />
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
                <select value={r.type || "host"} onChange={quick((e) => patchRule(i, { type: e.target.value }))} title={t.tip}>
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
                <select value={r.action || "proxy"} onChange={quick((e) => patchRule(i, { action: e.target.value }))}>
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
            <button type="button" className="cbset-btn" onClick={quick(() => setRules((list) => [...list, emptyRule()]))}>
              + 添加规则
            </button>
            <span className="cbset-grow" />
            <label className="cobrowser-settings-hint cbset-inline-check">
              都不命中时
              <select value={fallback} onChange={quick((e) => setFallback(e.target.value))} style={{ marginLeft: 6 }}>
                <option value="direct">直连</option>
                <option value="proxy">走代理</option>
              </select>
            </label>
          </div>
        </div>
      ) : null}

      <div className="cobrowser-settings-actions" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className={`cbset-status is-${status}`} role="status">
          {STATUS_TEXT[status]}
          {msg ? `：${msg}` : ""}
        </span>
        {status === "error" ? (
          <button type="button" className="cbset-btn" onClick={() => void saveNow()}>
            重试
          </button>
        ) : null}
        <span className="cbset-grow" />
        <button type="button" className="cbset-btn" onClick={loadPac}>查看生效的 PAC</button>
      </div>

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
