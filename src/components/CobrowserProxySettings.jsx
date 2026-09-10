import React, { useCallback, useEffect, useMemo, useState } from "react";

/**
 * 内建浏览器「代理情景」设置。挂在浏览器设置弹窗里（CobrowserSettingsModal 的一节）。
 *
 * 为什么是自研而不是装 SwitchyOmega：实测 ZeroOmega 3.5.1 在我们这版 Electron 上装得上但
 * **开机自检就失败**（没有 chrome.proxy，它自己抛 "Your browser does not support proxy settings!"
 * 然后 service worker 停摆）。Electron 的 session.setProxy 是一级 API，四种形态实测全通。
 *
 * 真源在主进程 main/cobrowserProxy.js：情景模型、规则表→PAC 的编译、下发到 persist:flopsbrowser
 * 都在那边；这里只负责编辑和保存。作用范围是**整条分区 = 本机所有 cobrowser 页面**（代理是
 * session 级的，做不到"每个标签各用各的"，除非拆分区，那会把登录态拆散）。
 */

const api = () => (typeof window !== "undefined" ? window.cobrowserProxy : null) || null;

const TYPES = [
  { id: "direct", label: "直连" },
  { id: "http", label: "HTTP 代理" },
  { id: "socks5", label: "SOCKS5 代理" },
  { id: "pac", label: "外部 PAC" },
  { id: "auto", label: "自动切换（规则表）" },
];

const newId = () => `p${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

/** 规则表的文本形态：一行一条 `匹配式  目标情景`，# 开头是注释。
 *  匹配式语法与 SwitchyOmega 同：`*.example.com`（主机通配，也匹配 example.com 本身）、
 *  `https://x.com/*`（整 URL 通配）、`/正则/`、`kw:关键词`。 */
function rulesToText(rules, nameOf) {
  return (rules || []).map((r) => `${r.pattern}  ${nameOf(r.profileId)}`).join("\n");
}
function textToRules(text, idOf) {
  return String(text || "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const i = line.search(/\s+\S+$/); // 最后一段是目标情景
      if (i < 0) return { pattern: line, profileId: "direct" };
      return { pattern: line.slice(0, i).trim(), profileId: idOf(line.slice(i).trim()) };
    })
    .filter((r) => r.pattern);
}

export default function CobrowserProxySettings() {
  const bridge = api();
  const [profiles, setProfiles] = useState([]); // 含内置 direct
  const [current, setCurrent] = useState("direct");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [pac, setPac] = useState("");
  const [showPac, setShowPac] = useState(false);
  const [probeUrl, setProbeUrl] = useState("https://www.google.com/");
  const [probeResult, setProbeResult] = useState("");
  const [buttonEnabled, setButtonEnabled] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    void (async () => {
      try {
        const s = await bridge.getState();
        setProfiles(Array.isArray(s?.profiles) ? s.profiles : []);
        setCurrent(s?.currentProfileId || "direct");
        setButtonEnabled(!!s?.buttonEnabled);
      } catch (_e) {}
    })();
  }, [bridge]);

  const editable = useMemo(() => profiles.filter((p) => !p.builtin), [profiles]);
  const nameOf = useCallback((id) => (profiles.find((p) => p.id === id) || { name: "直连" }).name, [profiles]);
  const idOf = useCallback(
    (name) => (profiles.find((p) => p.name === name) || profiles.find((p) => p.id === name) || { id: "direct" }).id,
    [profiles],
  );

  const patch = (id, next) => setProfiles((list) => list.map((p) => (p.id === id ? { ...p, ...next } : p)));
  const addProfile = () =>
    setProfiles((list) => [...list, { id: newId(), name: `情景 ${list.length}`, type: "http", host: "127.0.0.1", port: 7890 }]);
  const removeProfile = (id) => setProfiles((list) => list.filter((p) => p.id !== id));
  const move = (id, dir) =>
    setProfiles((list) => {
      const arr = [...list];
      const i = arr.findIndex((p) => p.id === id);
      const j = i + dir;
      if (i < 1 || j < 1 || j >= arr.length) return list; // 第 0 个是内置直连，不参与排序
      [arr[i], arr[j]] = [arr[j], arr[i]];
      return arr;
    });

  const save = async () => {
    if (!bridge) return;
    setBusy(true);
    setMsg("");
    try {
      const res = await bridge.saveProfiles(editable, current);
      if (res?.state) {
        setProfiles(res.state.profiles || []);
        setCurrent(res.state.currentProfileId || "direct");
      }
      setMsg(res?.ok ? "已保存并生效（已打开的页面刷新后走新线路）" : "保存了，但下发代理失败");
    } catch (_e) {
      setMsg("保存失败");
    } finally {
      setBusy(false);
    }
  };

  const loadPac = async () => {
    if (!bridge) return;
    try {
      const r = await bridge.currentPac();
      setPac(r?.pac || "（当前情景不是「自动切换」，没有编译出的 PAC）");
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

  if (!bridge) {
    return (
      <section className="cobrowser-settings-section">
        <h3 className="cobrowser-settings-section-title">代理</h3>
        <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
      </section>
    );
  }

  return (
    <section className="cobrowser-settings-section">
      <h3 className="cobrowser-settings-section-title">代理</h3>
      <p className="cobrowser-settings-desc">
        情景模式切换，等价于 SwitchyOmega。作用于本机内建浏览器的<strong>全部</strong>页面（代理是
        session 级的，做不到每个标签各用各的）。切换立即生效，已打开的页面刷新后走新线路。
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
        开了之后地址栏「跟随 Agent」右边会多一颗代理按钮，点它就能切情景。关掉只是不显示那颗按钮，
        代理配置与当前情景都照常生效。
      </p>

      <label className="cobrowser-settings-hint" style={{ display: "block", marginBottom: 6 }}>
        当前情景
        <select
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          style={{ marginLeft: 8, minWidth: 160 }}
        >
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>

      {editable.map((p) => (
        <div key={p.id} style={{ border: "1px solid rgba(128,128,128,.28)", borderRadius: 8, padding: 8, marginBottom: 8, boxSizing: "border-box", maxWidth: "100%" }}>
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
            <input
              className="cobrowser-settings-input"
              style={{ flex: "1 1 120px", minWidth: 0, height: 26 }}
              value={p.name}
              onChange={(e) => patch(p.id, { name: e.target.value })}
              placeholder="情景名"
            />
            <select value={p.type} onChange={(e) => patch(p.id, { type: e.target.value })}>
              {TYPES.filter((t) => t.id !== "direct").map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
            <span style={{ flex: "1 1 auto" }} />
            {/* 三颗操作钮绑在一起：外层允许换行（窄面板下名字/类型要占整行），它们仨不该被拆散 */}
            <span style={{ display: "flex", gap: 4, flex: "0 0 auto" }}>
              <button type="button" className="cbset-btn" onClick={() => move(p.id, -1)} title="上移">↑</button>
              <button type="button" className="cbset-btn" onClick={() => move(p.id, 1)} title="下移">↓</button>
              <button type="button" className="cbset-btn" onClick={() => removeProfile(p.id)} title="删除">✕</button>
            </span>
          </div>

          {(p.type === "http" || p.type === "socks5") && (
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <input
                className="cobrowser-settings-input"
                style={{ flex: "1 1 140px", minWidth: 0, height: 26 }}
                value={p.host || ""}
                onChange={(e) => patch(p.id, { host: e.target.value })}
                placeholder="主机，如 127.0.0.1"
              />
              <input
                className="cobrowser-settings-input"
                style={{ flex: "0 1 90px", minWidth: 0, height: 26 }}
                value={p.port || ""}
                onChange={(e) => patch(p.id, { port: Number(e.target.value) || 0 })}
                placeholder="端口"
              />
              <input
                className="cobrowser-settings-input"
                style={{ flex: "1 1 110px", minWidth: 0, height: 26 }}
                value={(p.auth && p.auth.username) || ""}
                onChange={(e) => patch(p.id, { auth: { ...(p.auth || {}), username: e.target.value } })}
                placeholder="用户名（可选）"
              />
              <input
                className="cobrowser-settings-input"
                style={{ flex: "1 1 110px", minWidth: 0, height: 26 }}
                type="password"
                onChange={(e) => patch(p.id, { auth: { ...(p.auth || {}), password: e.target.value } })}
                placeholder={p.auth && p.auth.hasPassword ? "密码（已设置）" : "密码（可选）"}
              />
            </div>
          )}

          {p.type === "pac" && (
            <input
              className="cobrowser-settings-input"
              style={{ width: "100%", height: 26 }}
              value={p.pacUrl || ""}
              onChange={(e) => patch(p.id, { pacUrl: e.target.value })}
              placeholder="PAC 脚本地址，如 http://127.0.0.1:8080/proxy.pac"
            />
          )}

          {p.type === "auto" && (
            <div>
              <p className="cobrowser-settings-hint" style={{ marginTop: 0 }}>
                一行一条：<code>匹配式&nbsp;&nbsp;目标情景名</code>。匹配式支持{" "}
                <code>*.example.com</code>（主机通配，也匹配 example.com 本身）、<code>https://x.com/*</code>
                （整 URL 通配）、<code>/正则/</code>、<code>kw:关键词</code>。<code>#</code> 开头是注释。
              </p>
              <textarea
                className="cobrowser-settings-input"
                style={{ width: "100%", minHeight: 96, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
                value={p.__rulesText != null ? p.__rulesText : rulesToText(p.rules, nameOf)}
                onChange={(e) => patch(p.id, { __rulesText: e.target.value, rules: textToRules(e.target.value, idOf) })}
                placeholder={"*.google.com  情景 1\nkw:doubleclick  直连"}
              />
              <label className="cobrowser-settings-hint">
                都不命中时走
                <select
                  value={p.defaultProfileId || "direct"}
                  onChange={(e) => patch(p.id, { defaultProfileId: e.target.value })}
                  style={{ marginLeft: 6 }}
                >
                  {profiles
                    .filter((x) => x.id !== p.id)
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.name}
                      </option>
                    ))}
                </select>
              </label>
            </div>
          )}
        </div>
      ))}

      <div className="cobrowser-settings-actions" style={{ gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="cbset-btn" onClick={addProfile}>+ 新增情景</button>
        <button type="button" className="cobrowser-settings-save" onClick={save} disabled={busy}>
          {busy ? "保存中…" : "保存并应用"}
        </button>
        <button type="button" className="cbset-btn" onClick={loadPac}>查看生效的 PAC</button>
      </div>
      {msg ? <p className="cobrowser-settings-hint">{msg}</p> : null}

      <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 8 }}>
        <input
          className="cobrowser-settings-input"
          style={{ flex: "1 1 auto", height: 26 }}
          value={probeUrl}
          onChange={(e) => setProbeUrl(e.target.value)}
          placeholder="试一个网址，看它走哪条线"
        />
        <button type="button" className="cbset-btn" onClick={probe}>查询</button>
        {probeResult ? <code style={{ fontSize: 12 }}>{probeResult}</code> : null}
      </div>

      {showPac ? (
        <pre
          style={{
            marginTop: 8,
            padding: 8,
            maxHeight: 200,
            overflow: "auto",
            background: "rgba(128,128,128,.12)",
            borderRadius: 6,
            fontSize: 11,
          }}
        >
          {pac}
        </pre>
      ) : null}
    </section>
  );
}
