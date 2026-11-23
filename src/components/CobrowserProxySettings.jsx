import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";

/**
 * 内建浏览器「代理」设置页（浏览器设置弹窗的一页）。
 *
 * 统一模型（无本地/在线配置分层，账号方案为唯一配置来源）：
 *   1. 运行模式（仅当前设备运行选择，绝不写入方案、不跨设备同步）：
 *      - 直接连接（direct）：完全不走代理，不受方案状态影响
 *      - 代理（proxy）：从当前激活方案的已有命名来源中选择一个，全部请求走该来源
 *      - 自动切换（auto）：按当前激活方案的域名策略与默认路由分流
 *   2. 代理方案（账号方案，跨设备同步）：
 *      - 多套可命名方案，每个账号仅激活一套（激活与运行模式分离）
 *      - 方案仅存：Auto 默认路由 + 域名策略 + 命名代理来源（稳定 ID 引用，改名不破规则，不存凭据）
 *      - 分享：方案 ID + 多个独立高熵口令（仅创建时回显），实时只读，地址变更需接收者显式同意
 *      - 未激活 / 离线 / 失权 / 地址待确认时明示状态与恢复入口，不暗中直连，不自动创建或激活方案
 */

const api = () => (typeof window !== "undefined" ? window.cobrowserProxy : null) || null;

const MODES = [
  { id: "direct", label: "直接连接", hint: "完全不走代理（不受代理方案影响）" },
  { id: "proxy", label: "代理", hint: "从当前激活方案选择一个命名来源转发全部请求" },
  { id: "auto", label: "自动切换", hint: "按当前激活方案的域名策略与默认路由分流" },
];

const RULE_TYPES = [
  { id: "host", label: "主机通配", placeholder: "*.example.com", tip: "*.a.com 含主域；**.a.com 只含子域；不带 * 为精确主机名" },
  { id: "url", label: "URL 通配", placeholder: "http://*.example.com/path/*", tip: "对整个 URL 通配，协议要写对" },
  { id: "regex", label: "URL 正则", placeholder: "/^https?:\\/\\/ads\\./", tip: "对整个 URL 做正则" },
  { id: "hostRegex", label: "主机正则", placeholder: "host:/\\.cn$/", tip: "对主机名做正则" },
  { id: "keyword", label: "关键词", placeholder: "kw:doubleclick", tip: "URL 含该子串，且只匹配 http（SwitchyOmega 定义）" },
];

const makeSourceId = () => `src_${Math.random().toString(16).slice(2, 10)}${Date.now().toString(16).slice(-4)}`;

const schemeFingerprint = (d) =>
  !d
    ? ""
    : JSON.stringify({
        id: d.id || "",
        name: String(d.name || "").trim(),
        default_route: d.default_route || "direct",
        sources: (d.sources || []).map((s) => [s.id, String(s.name || "").trim(), s.protocol || "http", String(s.host || "").trim(), String(s.port || "")]),
        rules: (d.rules || [])
          .filter((r) => r.pattern && r.pattern.trim())
          .map((r) => [r.type || "host", r.pattern.trim(), r.target || "direct"]),
      });

function formatTime(ts) {
  if (!ts) return "";
  try {
    return new Date(Number(ts) * 1000).toLocaleString();
  } catch {
    return "";
  }
}

function sourceDisplayName(sources, targetId) {
  if (targetId === "direct") return "直连";
  const found = (sources || []).find((s) => s.id === targetId);
  return found ? `${found.name} (${found.address})` : targetId;
}

const CobrowserProxySettings = forwardRef(function CobrowserProxySettings(_props, ref) {
  const bridge = api();

  // ── 运行选择（仅当前设备，不写入方案）──────────────────────────────────────
  const [mode, setMode] = useState("direct");
  const [manualSourceId, setManualSourceId] = useState("");
  const [buttonEnabled, setButtonEnabled] = useState(false);
  const [modeBusy, setModeBusy] = useState(false);

  // ── 账号代理方案状态 ────────────────────────────────────────────────────────
  const [online, setOnline] = useState({
    connected: false,
    userId: "",
    loading: false,
    syncError: "",
    owned: [],
    active: { status: "none", preference: null },
  });
  const [selectedId, setSelectedId] = useState(""); // owned preference id OR "__active_shared__"
  const [draft, setDraft] = useState(null);
  const [schemeBusy, setSchemeBusy] = useState(false);
  const [schemeMsg, setSchemeMsg] = useState("");
  const [schemeError, setSchemeError] = useState("");
  const [newSchemeName, setNewSchemeName] = useState("");
  const [showCreateBox, setShowCreateBox] = useState(false);

  // ── 分享口令管理（仅所有者）──────────────────────────────────────────────────
  const [showShareMgr, setShowShareMgr] = useState(false);
  const [tokens, setTokens] = useState([]);
  const [tokenLabel, setTokenLabel] = useState("");
  const [tokensBusy, setTokensBusy] = useState(false);
  const [createdTokenOnce, setCreatedTokenOnce] = useState(null);
  const [copyHint, setCopyHint] = useState("");

  // ── 导入共享方案（预览 + 显式激活）──────────────────────────────────────────
  const [showShareImport, setShowShareImport] = useState(false);
  const [shareInputId, setShareInputId] = useState("");
  const [shareInputToken, setShareInputToken] = useState("");
  const [sharePreview, setSharePreview] = useState(null);
  const [shareImportBusy, setShareImportBusy] = useState(false);
  const [shareImportError, setShareImportError] = useState("");

  // ── PAC / 探测工具 ──────────────────────────────────────────────────────────
  const [pac, setPac] = useState("");
  const [showPac, setShowPac] = useState(false);
  const [probeUrl, setProbeUrl] = useState("https://www.google.com/");
  const [probeResult, setProbeResult] = useState("");

  const schemeBaselineRef = useRef("");
  const draftDirtyRef = useRef(false);
  const selectedIdRef = useRef("");

  const applyOnlineSnapshot = useCallback((nextOnline) => {
    if (!nextOnline) return;
    setOnline(nextOnline);
    const owned = Array.isArray(nextOnline.owned) ? nextOnline.owned : [];
    const active = nextOnline.active || { status: "none", preference: null };
    const curSel = selectedIdRef.current;

    let nextSel = curSel;
    const ownedHasCur = owned.some((p) => p.id === curSel);
    const hasActiveShared = active.status === "active" && active.readonly && active.preference;
    if (curSel === "__active_shared__" && !hasActiveShared) nextSel = "";
    else if (curSel && curSel !== "__active_shared__" && !ownedHasCur) nextSel = "";

    if (!nextSel) {
      if (active.status === "active" && active.is_owner && active.preference) nextSel = active.preference.id;
      else if (hasActiveShared) nextSel = "__active_shared__";
      else if (owned.length > 0) nextSel = owned[0].id;
    }
    selectedIdRef.current = nextSel;
    setSelectedId(nextSel);

    if (nextSel && nextSel !== "__active_shared__") {
      const target = owned.find((p) => p.id === nextSel);
      if (target && (!draftDirtyRef.current || curSel !== nextSel)) {
        const cloned = {
          id: target.id,
          name: target.name,
          default_route: target.default_route,
          sources: (target.sources || []).map((s) => ({ ...s })),
          rules: (target.rules || []).map((r) => ({ ...r })),
          revision: target.revision,
        };
        setDraft(cloned);
        schemeBaselineRef.current = schemeFingerprint(cloned);
      }
    } else {
      setDraft(null);
      schemeBaselineRef.current = "";
    }
  }, []);

  const hydrate = useCallback(
    (s) => {
      if (!s) return;
      setMode(s.mode || "direct");
      setManualSourceId(s.manualSourceId || (s.manualSource && s.manualSource.id) || "");
      setButtonEnabled(!!s.buttonEnabled);
      if (s.online) applyOnlineSnapshot(s.online);
    },
    [applyOnlineSnapshot],
  );

  const schemeDirty = !!draft && schemeFingerprint(draft) !== schemeBaselineRef.current;
  draftDirtyRef.current = schemeDirty;

  useEffect(() => {
    if (!bridge) return undefined;
    void (async () => {
      try {
        const st = await bridge.getState();
        hydrate(st);
        if (st?.online?.connected && typeof bridge.sync === "function") {
          const synced = await bridge.sync({ reason: "settings_open" });
          if (synced?.state) hydrate(synced.state);
        }
      } catch (_e) {}
    })();
    return bridge.onState
      ? bridge.onState((s) => {
          if (!s) return;
          setMode(s.mode || "direct");
          setManualSourceId(s.manualSourceId || (s.manualSource && s.manualSource.id) || "");
          setButtonEnabled(!!s.buttonEnabled);
          if (s.online) applyOnlineSnapshot(s.online);
        })
      : undefined;
  }, [bridge, hydrate, applyOnlineSnapshot]);

  const handleModeChange = async (nextMode) => {
    if (!bridge || modeBusy) return;
    setMode(nextMode);
    setModeBusy(true);
    try {
      const res = await bridge.setMode(nextMode);
      if (res?.state) hydrate(res.state);
    } finally {
      setModeBusy(false);
    }
  };

  const handleManualSourceChange = async (sourceId) => {
    if (!bridge || !sourceId) return;
    setManualSourceId(sourceId);
    try {
      const res = await bridge.setManualSource(sourceId);
      if (res?.state) hydrate(res.state);
    } catch (_e) {}
  };

  // ── 方案保存 ────────────────────────────────────────────────────────────────
  const saveOnlineScheme = useCallback(async () => {
    if (!bridge || !draft || !draft.id) return false;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const payload = {
        name: String(draft.name || "").trim(),
        default_route: draft.default_route || "direct",
        sources: (draft.sources || []).map((s) => ({
          id: s.id,
          name: String(s.name || "").trim(),
          protocol: s.protocol || "http",
          host: String(s.host || "").trim(),
          port: Number(s.port) || 0,
        })),
        rules: (draft.rules || [])
          .filter((r) => r.pattern && r.pattern.trim())
          .map((r) => ({ type: r.type || "host", pattern: r.pattern.trim(), target: r.target || "direct" })),
      };
      const res = await bridge.updatePreference(draft.id, payload);
      if (!res?.ok) {
        setSchemeError(res?.error || "保存方案失败");
        return false;
      }
      if (res.preference) {
        const saved = {
          id: res.preference.id,
          name: res.preference.name,
          default_route: res.preference.default_route,
          sources: (res.preference.sources || []).map((s) => ({ ...s })),
          rules: (res.preference.rules || []).map((r) => ({ ...r })),
          revision: res.preference.revision,
        };
        setDraft(saved);
        schemeBaselineRef.current = schemeFingerprint(saved);
      }
      if (res.state) hydrate(res.state);
      setSchemeMsg("方案已保存并同步");
      return true;
    } catch {
      setSchemeError("保存方案失败");
      return false;
    } finally {
      setSchemeBusy(false);
    }
  }, [bridge, draft, hydrate]);

  const latest = useRef({ saveOnlineScheme, schemeDirty });
  latest.current = { saveOnlineScheme, schemeDirty };

  useImperativeHandle(
    ref,
    () => ({
      isDirty: () => latest.current.schemeDirty,
      save: () => (latest.current.schemeDirty ? latest.current.saveOnlineScheme() : Promise.resolve(true)),
    }),
    [],
  );

  // ── 方案管理 ────────────────────────────────────────────────────────────────
  const selectScheme = (id) => {
    selectedIdRef.current = id;
    setSelectedId(id);
    setSchemeError("");
    setSchemeMsg("");
    setShowShareMgr(false);
    setCreatedTokenOnce(null);
    if (id === "__active_shared__") {
      setDraft(null);
      schemeBaselineRef.current = "";
      return;
    }
    const found = (online.owned || []).find((p) => p.id === id);
    if (found) {
      const cloned = {
        id: found.id,
        name: found.name,
        default_route: found.default_route,
        sources: (found.sources || []).map((s) => ({ ...s })),
        rules: (found.rules || []).map((r) => ({ ...r })),
        revision: found.revision,
      };
      setDraft(cloned);
      schemeBaselineRef.current = schemeFingerprint(cloned);
    } else {
      setDraft(null);
      schemeBaselineRef.current = "";
    }
  };

  const handleCreateTemplate = async () => {
    if (!bridge || schemeBusy) return;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const name = String(newSchemeName || "").trim() || `方案 ${(online.owned || []).length + 1}`;
      const res = await bridge.createPreference({ name });
      if (!res?.ok) {
        setSchemeError(res?.error || "新建方案失败");
        return;
      }
      setNewSchemeName("");
      setShowCreateBox(false);
      if (res.preference?.id) {
        selectedIdRef.current = res.preference.id;
        setSelectedId(res.preference.id);
        const cloned = {
          id: res.preference.id,
          name: res.preference.name,
          default_route: res.preference.default_route,
          sources: (res.preference.sources || []).map((s) => ({ ...s })),
          rules: (res.preference.rules || []).map((r) => ({ ...r })),
          revision: res.preference.revision,
        };
        setDraft(cloned);
        schemeBaselineRef.current = schemeFingerprint(cloned);
      }
      if (res.state) hydrate(res.state);
      setSchemeMsg("已按默认模板创建（来源 proxy → http://127.0.0.1:7890）");
    } finally {
      setSchemeBusy(false);
    }
  };

  const handleActivateOwned = async (prefId) => {
    if (!bridge || schemeBusy) return;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const res = await bridge.activatePreference({ preferenceId: prefId });
      if (!res?.ok) {
        setSchemeError(res?.error || "激活方案失败");
        return;
      }
      if (res.state) hydrate(res.state);
      setSchemeMsg("已设为当前激活方案（运行模式保持不变）");
    } finally {
      setSchemeBusy(false);
    }
  };

  const handleDeactivate = async () => {
    if (!bridge || schemeBusy) return;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const res = await bridge.deactivatePreference();
      if (!res?.ok) {
        setSchemeError(res?.error || "停用方案失败");
        return;
      }
      if (res.state) hydrate(res.state);
      setSchemeMsg("已停用当前方案（运行模式保持不变）");
    } finally {
      setSchemeBusy(false);
    }
  };

  const handleDeleteScheme = async (prefId) => {
    if (!bridge || schemeBusy) return;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const res = await bridge.deletePreference(prefId);
      if (!res?.ok) {
        setSchemeError(res?.error || "删除方案失败");
        return;
      }
      selectedIdRef.current = "";
      setDraft(null);
      schemeBaselineRef.current = "";
      setShowShareMgr(false);
      setCreatedTokenOnce(null);
      if (res.state) hydrate(res.state);
      setSchemeMsg("已删除方案");
    } finally {
      setSchemeBusy(false);
    }
  };

  // ── 分享口令管理 ────────────────────────────────────────────────────────────
  const loadTokens = async (prefId) => {
    if (!bridge || !prefId) return;
    setTokensBusy(true);
    try {
      const res = await bridge.listTokens(prefId);
      if (res?.ok) setTokens(res.tokens || []);
      else setSchemeError(res?.error || "加载口令列表失败");
    } finally {
      setTokensBusy(false);
    }
  };

  const toggleShareManager = () => {
    const next = !showShareMgr;
    setShowShareMgr(next);
    setCreatedTokenOnce(null);
    if (next && draft?.id) void loadTokens(draft.id);
  };

  const handleIssueToken = async () => {
    if (!bridge || !draft?.id || tokensBusy) return;
    setTokensBusy(true);
    setSchemeError("");
    try {
      const res = await bridge.createToken(draft.id, tokenLabel);
      if (!res?.ok) {
        setSchemeError(res?.error || "签发口令失败");
        return;
      }
      setTokenLabel("");
      setCreatedTokenOnce({
        preferenceId: draft.id,
        tokenId: res.token?.id || "",
        label: res.token?.label || "",
        shareToken: res.share_token || "",
      });
      if (res.state) hydrate(res.state);
      await loadTokens(draft.id);
    } finally {
      setTokensBusy(false);
    }
  };

  const handleRevokeToken = async (tokenId) => {
    if (!bridge || !draft?.id || tokensBusy) return;
    setTokensBusy(true);
    setSchemeError("");
    try {
      const res = await bridge.revokeToken(draft.id, tokenId);
      if (!res?.ok) {
        setSchemeError(res?.error || "撤销口令失败");
        return;
      }
      if (createdTokenOnce?.tokenId === tokenId) setCreatedTokenOnce(null);
      if (res.state) hydrate(res.state);
      await loadTokens(draft.id);
    } finally {
      setTokensBusy(false);
    }
  };

  const copyText = async (text, label) => {
    try {
      await navigator.clipboard.writeText(String(text || ""));
      setCopyHint(`已复制${label}`);
      setTimeout(() => setCopyHint(""), 2000);
    } catch {
      setCopyHint("复制失败，请手动选中复制");
    }
  };

  // ── 导入共享方案（预览 + 显式激活 + 地址变更同意）────────────────────────────
  const handlePreviewShare = async () => {
    if (!bridge || shareImportBusy) return;
    setShareImportBusy(true);
    setShareImportError("");
    setSharePreview(null);
    try {
      const res = await bridge.previewShare({
        preferenceId: shareInputId.trim(),
        shareToken: shareInputToken.trim(),
      });
      if (!res?.ok || !res.preference) {
        setShareImportError(res?.error || "方案 ID 或分享口令无效");
        return;
      }
      setSharePreview({ preference: res.preference, notice: res.notice || "" });
    } finally {
      setShareImportBusy(false);
    }
  };

  const handleActivateShared = async () => {
    if (!bridge || shareImportBusy || !sharePreview?.preference) return;
    setShareImportBusy(true);
    setShareImportError("");
    try {
      const approvedAddresses = (sharePreview.preference.sources || []).map((s) => s.address).filter(Boolean);
      const res = await bridge.activatePreference({
        preferenceId: shareInputId.trim(),
        shareToken: shareInputToken.trim(),
        approvedAddresses,
      });
      if (!res?.ok) {
        setShareImportError(res?.error || "激活共享方案失败");
        return;
      }
      setShowShareImport(false);
      setShareInputId("");
      setShareInputToken("");
      setSharePreview(null);
      if (res.state) hydrate(res.state);
      setSchemeMsg("已激活共享方案（只读实时跟随，运行模式保持不变）");
    } finally {
      setShareImportBusy(false);
    }
  };

  const handleApproveUpdatedAddresses = async () => {
    if (!bridge || schemeBusy || !active?.preference) return;
    setSchemeBusy(true);
    setSchemeError("");
    setSchemeMsg("");
    try {
      const approvedAddresses = (active.preference.sources || []).map((s) => s.address).filter(Boolean);
      const res = await bridge.approveActiveAddresses({ approvedAddresses });
      if (!res?.ok) {
        setSchemeError(res?.error || "确认新代理地址失败");
        return;
      }
      if (res.state) hydrate(res.state);
      setSchemeMsg("已确认新的共享代理地址并恢复使用（运行模式保持不变）");
    } finally {
      setSchemeBusy(false);
    }
  };

  // ── 方案来源 / 规则编辑 ─────────────────────────────────────────────────────
  const patchSource = (idx, patch) => {
    setDraft((d) => (!d ? d : { ...d, sources: d.sources.map((s, k) => (k === idx ? { ...s, ...patch } : s)) }));
  };

  const addSource = () => {
    setDraft((d) => {
      if (!d) return d;
      const nextNum = (d.sources || []).length + 1;
      const id = makeSourceId();
      return {
        ...d,
        sources: [
          ...(d.sources || []),
          { id, name: `proxy-${nextNum}`, protocol: "http", host: "127.0.0.1", port: 7890, address: "http://127.0.0.1:7890" },
        ],
      };
    });
  };

  const removeSource = (idx) => {
    setDraft((d) => {
      if (!d) return d;
      const target = d.sources[idx];
      if (!target) return d;
      const referenced =
        d.default_route === target.id || (d.rules || []).some((r) => r.target === target.id);
      if (referenced) {
        setSchemeError(`来源「${target.name}」仍被默认路由或域名规则引用，请先修改引用后再删除。`);
        return d;
      }
      setSchemeError("");
      return { ...d, sources: d.sources.filter((_s, k) => k !== idx) };
    });
  };

  const patchSchemeRule = (idx, patch) => {
    setDraft((d) => (!d ? d : { ...d, rules: d.rules.map((r, k) => (k === idx ? { ...r, ...patch } : r)) }));
  };

  const addSchemeRule = () => {
    setDraft((d) => {
      if (!d) return d;
      const defaultTarget = d.sources?.[0]?.id || "direct";
      return { ...d, rules: [...(d.rules || []), { type: "host", pattern: "", target: defaultTarget }] };
    });
  };

  const removeSchemeRule = (idx) => {
    setDraft((d) => (!d ? d : { ...d, rules: d.rules.filter((_r, k) => k !== idx) }));
  };

  const moveSchemeRule = (idx, dir) => {
    setDraft((d) => {
      if (!d) return d;
      const j = idx + dir;
      if (j < 0 || j >= d.rules.length) return d;
      const arr = [...d.rules];
      [arr[idx], arr[j]] = [arr[j], arr[idx]];
      return { ...d, rules: arr };
    });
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

  const active = online.active || { status: "none", preference: null };
  const activePref = active.status === "active" ? active.preference : null;
  const activeSharedPref = activePref && active.readonly ? activePref : null;
  const activeSources = activePref && Array.isArray(activePref.sources) ? activePref.sources : [];
  const isRevoked = active.status === "revoked" || active.status === "deleted";
  const needsAddressApproval = active.status === "approval_required";

  if (!bridge) {
    return (
      <section className="cobrowser-settings-section">
        <h3 className="cobrowser-settings-section-title">代理</h3>
        <p className="cobrowser-settings-hint">当前环境不支持修改该设置（需在 FlopsDesktop 应用内运行）。</p>
      </section>
    );
  }

  return (
    <section className="cobrowser-settings-section cbproxy">
      <h3 className="cobrowser-settings-section-title">代理</h3>
      <p className="cobrowser-settings-desc">
        所有代理来源与分流规则均由当前账号的<strong>代理方案</strong>提供；运行模式与手动代理来源仅作用于当前设备，不写入方案，也不跨设备同步。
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

      {/* ── 运行模式 ───────────────────────────────────────────────────────── */}
      <h4 className="cbset-h4">运行模式</h4>
      <div className="cbset-modes">
        {MODES.map((m) => (
          <label key={m.id} className={`cbset-mode${mode === m.id ? " is-on" : ""}`}>
            <input
              type="radio"
              name="cbset-mode"
              checked={mode === m.id}
              disabled={modeBusy}
              onChange={() => void handleModeChange(m.id)}
            />
            <span className="cbset-mode-label">{m.label}</span>
            <span className="cbset-mode-hint">{m.hint}</span>
          </label>
        ))}
      </div>

      {mode === "proxy" ? (
        <div className="cbset-subcard" style={{ marginTop: 8 }}>
          {activeSources.length > 0 ? (
            <div className="cbset-row" style={{ marginBottom: 0 }}>
              <label className="cobrowser-settings-hint cbset-inline-check" style={{ flex: 1 }}>
                <strong>手动代理来源</strong>
                <select
                  aria-label="手动代理来源"
                  value={manualSourceId || activeSources[0].id}
                  onChange={(e) => void handleManualSourceChange(e.target.value)}
                  style={{ marginLeft: 8 }}
                >
                  {activeSources.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.address})
                    </option>
                  ))}
                </select>
              </label>
              <span className="cobrowser-settings-hint" style={{ margin: 0 }}>
                仅作为当前设备运行选择，不写入方案
              </span>
            </div>
          ) : (
            <p className="cobrowser-settings-hint" style={{ margin: 0 }}>
              当前没有可用的激活方案来源；请在下方激活或新建包含代理来源的方案，或切换至「直接连接」。
            </p>
          )}
        </div>
      ) : null}

      {/* ── 代理方案（账号方案为唯一来源）──────────────────────────────────── */}
      <div className="cbset-online-box">
        <div className="cbset-row" style={{ justifyContent: "space-between", marginBottom: 4 }}>
          <h4 className="cbset-h4" style={{ margin: 0 }}>代理方案</h4>
          {online.connected ? (
            <button
              type="button"
              className="cbset-btn"
              disabled={online.loading}
              onClick={() => void bridge.sync?.({ reason: "manual" })}
            >
              {online.loading ? "同步中…" : "刷新"}
            </button>
          ) : null}
        </div>

        {!online.connected ? (
          <div className="cbset-alert is-warn" role="alert">
            当前未登录或与服务端连接中断，暂无可用的代理方案。为保证安全，「自动切换」与「代理」模式不会暗中切换直连；请登录后同步，或手动切换至「直接连接」。
          </div>
        ) : (
          <>
            {/* 当前激活状态横幅 */}
            {needsAddressApproval ? (
              <div className="cbset-alert is-danger" role="alert">
                <div>
                  <strong>共享方案的实际代理地址已变更，等待你的显式同意</strong>：
                  在确认之前已暂停使用新地址，且未静默切换直连。
                </div>
                <div className="cbset-preview-detail" style={{ marginTop: 6 }}>
                  <div><strong>新增/变更的未确认代理地址</strong>：</div>
                  <ul>
                    {(active.unapproved_addresses || []).map((addr) => (
                      <li key={addr}><code>{addr}</code></li>
                    ))}
                  </ul>
                  {(active.approved_addresses || []).length ? (
                    <div>
                      <strong>此前已同意的地址</strong>：{(active.approved_addresses || []).join("、")}
                    </div>
                  ) : null}
                </div>
                <div className="cbset-row" style={{ marginTop: 6, marginBottom: 0 }}>
                  <button type="button" className="cbset-btn is-primary" disabled={schemeBusy} onClick={() => void handleApproveUpdatedAddresses()}>
                    同意新代理地址并继续使用
                  </button>
                  <button type="button" className="cbset-btn" disabled={schemeBusy} onClick={() => void handleDeactivate()}>
                    拒绝并停用方案
                  </button>
                </div>
              </div>
            ) : isRevoked ? (
              <div className="cbset-alert is-danger" role="alert">
                <div>
                  <strong>
                    {active.status === "deleted"
                      ? "已激活的共享方案已被所有者删除"
                      : "已激活的共享方案分享口令已被撤销"}
                  </strong>
                  ：已立即停用旧缓存，未静默切换直连。你可以激活其它方案、重新导入有效分享口令，或停用后切换模式。
                </div>
                <div className="cbset-row" style={{ marginTop: 6, marginBottom: 0 }}>
                  <button type="button" className="cbset-btn" disabled={schemeBusy} onClick={() => void handleDeactivate()}>
                    清除失效激活
                  </button>
                  <button
                    type="button"
                    className="cbset-btn"
                    onClick={() => {
                      setShowShareImport(true);
                      setShareInputId(active.preference_id || "");
                    }}
                  >
                    使用新口令重新导入…
                  </button>
                </div>
              </div>
            ) : activePref ? (
              <div className="cbset-active-bar">
                <div className="cbset-active-info">
                  <span>
                    当前激活：<strong>{activePref.name}</strong>
                  </span>
                  <span className={`cbset-badge${active.readonly ? " is-shared" : ""}`}>
                    {active.readonly ? "只读共享方案" : "我的方案"}
                  </span>
                </div>
                <button type="button" className="cbset-btn" disabled={schemeBusy} onClick={() => void handleDeactivate()}>
                  停用方案
                </button>
                {active.readonly ? (
                  <p className="cobrowser-settings-hint" style={{ width: "100%", margin: "4px 0 0" }}>
                    实时跟随所有者更新：所有者更新规则会影响本端；变更实际代理地址前须经你显式同意。不可修改原方案或转授。
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="cbset-alert is-warn" role="status">
                当前未激活代理方案。未激活时「自动切换」与「代理」不会暗中直连，也不会自动创建或激活方案；请在下方激活已有方案、新建方案，或切换至「直接连接」。
              </div>
            )}

            {online.syncError ? <p className="cobrowser-settings-hint cobrowser-settings-bad">同步提示：{online.syncError}</p> : null}

            {/* 顶部方案操作栏 */}
            <div className="cbset-row" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="cbset-btn"
                onClick={() => {
                  setShowCreateBox((v) => !v);
                  setShowShareImport(false);
                }}
              >
                + 新建方案
              </button>
              <button
                type="button"
                className="cbset-btn"
                onClick={() => {
                  setShowShareImport((v) => !v);
                  setShowCreateBox(false);
                  setShareImportError("");
                }}
              >
                导入共享方案…
              </button>
            </div>

            {/* 新建方案框 */}
            {showCreateBox ? (
              <div className="cbset-subcard">
                <p className="cobrowser-settings-hint" style={{ marginTop: 0 }}>
                  新建模板默认包含名为 <code>proxy</code>、地址 <code>http://127.0.0.1:7890</code> 的代理来源，且默认路由指向该来源。
                </p>
                <div className="cbset-row" style={{ marginBottom: 0 }}>
                  <input
                    className="cobrowser-settings-input cbset-grow"
                    value={newSchemeName}
                    onChange={(e) => setNewSchemeName(e.target.value)}
                    placeholder="新方案名称（如：日常分流）"
                  />
                  <button type="button" className="cbset-btn" disabled={schemeBusy} onClick={() => void handleCreateTemplate()}>
                    创建
                  </button>
                  <button type="button" className="cbset-btn" onClick={() => setShowCreateBox(false)}>
                    取消
                  </button>
                </div>
              </div>
            ) : null}

            {/* 导入共享方案（预览 + 显式激活） */}
            {showShareImport ? (
              <div className="cbset-subcard">
                <p className="cobrowser-settings-hint" style={{ marginTop: 0 }}>
                  输入分享方提供的<strong>方案 ID</strong> 与<strong>分享口令</strong>先预览来源和规则，再显式激活。口令仅通过请求体提交，不写入 URL。
                </p>
                <div className="cbset-row">
                  <input
                    className="cobrowser-settings-input cbset-grow cbset-mono"
                    value={shareInputId}
                    onChange={(e) => {
                      setShareInputId(e.target.value);
                      setSharePreview(null);
                    }}
                    placeholder="方案 ID（pxp_...）"
                  />
                </div>
                <div className="cbset-row">
                  <input
                    className="cobrowser-settings-input cbset-grow cbset-mono"
                    type="password"
                    value={shareInputToken}
                    onChange={(e) => {
                      setShareInputToken(e.target.value);
                      setSharePreview(null);
                    }}
                    placeholder="分享口令（Token）"
                  />
                  <button
                    type="button"
                    className="cbset-btn"
                    disabled={shareImportBusy || !shareInputId.trim() || !shareInputToken.trim()}
                    onClick={() => void handlePreviewShare()}
                  >
                    {shareImportBusy ? "校验中…" : "预览方案"}
                  </button>
                  <button
                    type="button"
                    className="cbset-btn"
                    onClick={() => {
                      setShowShareImport(false);
                      setSharePreview(null);
                      setShareImportError("");
                    }}
                  >
                    取消
                  </button>
                </div>
                {shareImportError ? <p className="cobrowser-settings-hint cobrowser-settings-bad">{shareImportError}</p> : null}
                {sharePreview?.preference ? (
                  <div className="cbset-preview-box">
                    <div className="cbset-row" style={{ justifyContent: "space-between" }}>
                      <strong>预览：{sharePreview.preference.name}</strong>
                      <span className="cbset-badge is-shared">实时只读</span>
                    </div>
                    <p className="cobrowser-settings-hint cobrowser-settings-warn" style={{ marginBottom: 8 }}>
                      {sharePreview.notice || "共享方案为实时只读方案：不能修改原方案或再次转授；方案所有者后续更新会影响已激活用户。激活不会切换当前运行模式。"}
                    </p>
                    <div className="cbset-preview-detail">
                      <div><strong>代理来源（{(sharePreview.preference.sources || []).length}）</strong>：</div>
                      <ul>
                        {(sharePreview.preference.sources || []).map((s) => (
                          <li key={s.id}><code>{s.name}</code> → <code>{s.address}</code></li>
                        ))}
                      </ul>
                      <div>
                        <strong>默认路由</strong>：{sourceDisplayName(sharePreview.preference.sources, sharePreview.preference.default_route)}
                      </div>
                      <div><strong>域名策略（{(sharePreview.preference.rules || []).length}）</strong>：</div>
                      {(sharePreview.preference.rules || []).length ? (
                        <ul>
                          {sharePreview.preference.rules.map((r, i) => (
                            <li key={i}>
                              <code>{r.pattern}</code> → {sourceDisplayName(sharePreview.preference.sources, r.target)}
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <div className="cobrowser-settings-hint">无自定义域名规则</div>
                      )}
                    </div>
                    <div className="cbset-row" style={{ marginTop: 8, marginBottom: 0 }}>
                      <button
                        type="button"
                        className="cbset-btn is-primary"
                        disabled={shareImportBusy}
                        onClick={() => void handleActivateShared()}
                      >
                        确认激活此共享方案
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 方案切换标签栏 */}
            {(online.owned.length > 0 || activeSharedPref) ? (
              <div className="cbset-scheme-tabs" role="tablist" aria-label="代理方案列表">
                {online.owned.map((p) => {
                  const isActive = active.status === "active" && active.preference_id === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      role="tab"
                      aria-selected={selectedId === p.id}
                      className={`cbset-scheme-tab${selectedId === p.id ? " is-selected" : ""}${isActive ? " is-active" : ""}`}
                      onClick={() => selectScheme(p.id)}
                    >
                      {isActive ? "● " : ""}
                      {p.name}
                    </button>
                  );
                })}
                {activeSharedPref ? (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={selectedId === "__active_shared__"}
                    className={`cbset-scheme-tab is-shared${selectedId === "__active_shared__" ? " is-selected" : ""} is-active`}
                    onClick={() => selectScheme("__active_shared__")}
                  >
                    ● 共享：{activeSharedPref.name}
                  </button>
                ) : null}
              </div>
            ) : null}

            {schemeError ? <p className="cobrowser-settings-hint cobrowser-settings-bad" role="alert">{schemeError}</p> : null}
            {schemeMsg ? <p className="cobrowser-settings-hint cbset-status is-saved" role="status">{schemeMsg}</p> : null}

            {/* 只读查看当前激活的共享方案 */}
            {selectedId === "__active_shared__" && activeSharedPref ? (
              <div className="cbset-subcard">
                <div className="cbset-row" style={{ justifyContent: "space-between" }}>
                  <strong>{activeSharedPref.name}</strong>
                  <span className="cbset-badge is-shared">只读共享 · 修订 v{activeSharedPref.revision}</span>
                </div>
                <p className="cobrowser-settings-hint cobrowser-settings-warn" style={{ marginBottom: 8 }}>
                  此方案由他人共享：不可修改原方案，也不可再次转授。所有者后续更新规则会实时同步；变更实际代理地址前须经你同意。
                </p>
                <div className="cbset-preview-detail">
                  <div><strong>命名代理来源</strong>：</div>
                  <ul>
                    {(activeSharedPref.sources || []).map((s) => (
                      <li key={s.id}><code>{s.name}</code> → <code>{s.address}</code></li>
                    ))}
                  </ul>
                  <div>
                    <strong>Auto 默认路由</strong>：{sourceDisplayName(activeSharedPref.sources, activeSharedPref.default_route)}
                  </div>
                  <div><strong>域名策略</strong>：</div>
                  {(activeSharedPref.rules || []).length ? (
                    <ul>
                      {activeSharedPref.rules.map((r, i) => (
                        <li key={i}>
                          <code>{r.pattern}</code> → {sourceDisplayName(activeSharedPref.sources, r.target)}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <div className="cobrowser-settings-hint">无自定义域名规则</div>
                  )}
                </div>
              </div>
            ) : null}

            {/* 所有者编辑区 */}
            {draft && selectedId !== "__active_shared__" ? (
              <div className="cbset-subcard">
                <div className="cbset-row">
                  <input
                    className="cobrowser-settings-input cbset-grow"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                    placeholder="方案名称"
                    aria-label="方案名称"
                  />
                  {!(active.status === "active" && active.preference_id === draft.id) ? (
                    <button
                      type="button"
                      className="cbset-btn"
                      disabled={schemeBusy}
                      onClick={() => void handleActivateOwned(draft.id)}
                    >
                      设为当前激活
                    </button>
                  ) : (
                    <span className="cbset-badge">当前激活</span>
                  )}
                  <button type="button" className="cbset-btn" onClick={toggleShareManager}>
                    {showShareMgr ? "收起分享" : "分享口令"}
                  </button>
                  <button
                    type="button"
                    className="cbset-btn"
                    disabled={schemeBusy}
                    onClick={() => void handleDeleteScheme(draft.id)}
                    title="删除此方案"
                  >
                    删除
                  </button>
                </div>

                {/* 所有者分享口令管理 */}
                {showShareMgr ? (
                  <div className="cbset-share-box">
                    <div className="cbset-row">
                      <span className="cobrowser-settings-hint" style={{ margin: 0 }}>方案 ID：</span>
                      <code className="cbset-mono" style={{ fontSize: 11 }}>{draft.id}</code>
                      <button type="button" className="cbset-btn" onClick={() => void copyText(draft.id, "方案 ID")}>
                        复制 ID
                      </button>
                      {copyHint ? <span className="cobrowser-settings-hint" style={{ margin: 0 }}>{copyHint}</span> : null}
                    </div>
                    <div className="cbset-row">
                      <input
                        className="cobrowser-settings-input cbset-grow"
                        value={tokenLabel}
                        onChange={(e) => setTokenLabel(e.target.value)}
                        placeholder="口令备注（可选，如：给同事A）"
                      />
                      <button type="button" className="cbset-btn" disabled={tokensBusy} onClick={() => void handleIssueToken()}>
                        + 签发新口令
                      </button>
                    </div>
                    {createdTokenOnce && createdTokenOnce.preferenceId === draft.id ? (
                      <div className="cbset-alert is-warn">
                        <div><strong>新口令已签发（仅本次显示，服务端只存散列，关闭后不可再查）：</strong></div>
                        <div className="cbset-row" style={{ marginTop: 4, marginBottom: 0 }}>
                          <code className="cbset-mono cbset-token-once">{createdTokenOnce.shareToken}</code>
                          <button
                            type="button"
                            className="cbset-btn"
                            onClick={() => void copyText(createdTokenOnce.shareToken, "分享口令")}
                          >
                            复制口令
                          </button>
                        </div>
                      </div>
                    ) : null}
                    <div className="cbset-token-list">
                      {tokens.length === 0 ? (
                        <p className="cobrowser-settings-hint" style={{ margin: 0 }}>尚未签发分享口令。同一方案可签发多个口令并独立撤销。</p>
                      ) : (
                        tokens.map((t) => (
                          <div key={t.id} className="cbset-row cbset-token-row">
                            <span className="cbset-grow">
                              <strong>{t.label || "未命名口令"}</strong>
                              <span className="cobrowser-settings-hint" style={{ marginLeft: 6 }}>
                                {formatTime(t.created_at)}
                              </span>
                            </span>
                            <span className={`cbset-badge${t.active ? "" : " is-revoked"}`}>
                              {t.active ? "有效" : "已撤销"}
                            </span>
                            {t.active ? (
                              <button
                                type="button"
                                className="cbset-btn"
                                disabled={tokensBusy}
                                onClick={() => void handleRevokeToken(t.id)}
                              >
                                撤销
                              </button>
                            ) : null}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                ) : null}

                {/* 命名代理来源 */}
                <h5 className="cbset-h5">命名代理来源（稳定 ID 引用，改名不破规则；不保存代理凭据）</h5>
                {(draft.sources || []).map((s, idx) => (
                  <div key={s.id} className="cbset-row cbset-source-row">
                    <input
                      className="cobrowser-settings-input cbset-src-name"
                      value={s.name || ""}
                      onChange={(e) => patchSource(idx, { name: e.target.value })}
                      placeholder="来源名"
                      aria-label={`代理来源名称 ${idx + 1}`}
                    />
                    <select
                      value={s.protocol || "http"}
                      onChange={(e) => patchSource(idx, { protocol: e.target.value })}
                      aria-label={`代理来源协议 ${idx + 1}`}
                    >
                      <option value="http">http</option>
                      <option value="socks5">socks5</option>
                    </select>
                    <input
                      className="cobrowser-settings-input cbset-grow cbset-mono"
                      value={s.host || ""}
                      onChange={(e) => patchSource(idx, { host: e.target.value })}
                      placeholder="127.0.0.1"
                      aria-label={`代理来源主机 ${idx + 1}`}
                    />
                    <span className="cbset-x">:</span>
                    <input
                      className="cobrowser-settings-input cbset-port cbset-mono"
                      value={s.port || ""}
                      onChange={(e) => patchSource(idx, { port: e.target.value })}
                      placeholder="7890"
                      aria-label={`代理来源端口 ${idx + 1}`}
                    />
                    <button type="button" className="cbset-btn" onClick={() => removeSource(idx)} title="删除来源">
                      ✕
                    </button>
                  </div>
                ))}
                <div className="cbset-row">
                  <button type="button" className="cbset-btn" onClick={addSource}>+ 新增代理来源</button>
                </div>

                {/* 域名策略与默认路由 */}
                <h5 className="cbset-h5">Auto 域名策略与默认路由</h5>
                {(draft.rules || []).map((r, i) => {
                  const t = RULE_TYPES.find((x) => x.id === r.type) || RULE_TYPES[0];
                  return (
                    <div key={i} className="cbset-row cbset-rule">
                      <select value={r.type || "host"} onChange={(e) => patchSchemeRule(i, { type: e.target.value })} title={t.tip}>
                        {RULE_TYPES.map((x) => (
                          <option key={x.id} value={x.id}>{x.label}</option>
                        ))}
                      </select>
                      <input
                        className="cobrowser-settings-input cbset-grow cbset-mono"
                        value={r.pattern || ""}
                        onChange={(e) => patchSchemeRule(i, { pattern: e.target.value })}
                        placeholder={t.placeholder}
                        title={t.tip}
                      />
                      <select
                        value={r.target || "direct"}
                        onChange={(e) => patchSchemeRule(i, { target: e.target.value })}
                        aria-label={`规则路由目标 ${i + 1}`}
                      >
                        <option value="direct">直连</option>
                        {(draft.sources || []).map((s) => (
                          <option key={s.id} value={s.id}>{s.name || s.id}</option>
                        ))}
                      </select>
                      <span className="cbset-btns">
                        <button type="button" className="cbset-btn" onClick={() => moveSchemeRule(i, -1)} title="上移">↑</button>
                        <button type="button" className="cbset-btn" onClick={() => moveSchemeRule(i, 1)} title="下移">↓</button>
                        <button type="button" className="cbset-btn" onClick={() => removeSchemeRule(i)} title="删除">✕</button>
                      </span>
                    </div>
                  );
                })}
                <div className="cbset-row">
                  <button type="button" className="cbset-btn" onClick={addSchemeRule}>+ 添加规则</button>
                  <span className="cbset-grow" />
                  <label className="cobrowser-settings-hint cbset-inline-check">
                    默认路由（都不命中时）
                    <select
                      value={draft.default_route || "direct"}
                      onChange={(e) => setDraft({ ...draft, default_route: e.target.value })}
                      style={{ marginLeft: 6 }}
                      aria-label="方案默认路由"
                    >
                      <option value="direct">直连</option>
                      {(draft.sources || []).map((s) => (
                        <option key={s.id} value={s.id}>{s.name || s.id}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className="cbset-row" style={{ marginTop: 8, marginBottom: 0 }}>
                  <button
                    type="button"
                    className="cbset-btn is-primary"
                    disabled={schemeBusy || !schemeDirty}
                    onClick={() => void saveOnlineScheme()}
                  >
                    {schemeBusy ? "保存中…" : schemeDirty ? "保存方案" : "方案已保存"}
                  </button>
                  <span className="cobrowser-settings-hint" style={{ margin: 0 }}>
                    修订 v{draft.revision || 1}
                  </span>
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* ── PAC / 路由诊断 ─────────────────────────────────────────────────── */}
      <div className="cobrowser-settings-actions" style={{ gap: 8, flexWrap: "wrap", marginTop: 12 }}>
        <span className="cbset-grow" />
        <button type="button" className="cbset-btn" onClick={loadPac}>查看生效的 PAC</button>
      </div>

      <div className="cbset-row" style={{ marginTop: 4 }}>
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
