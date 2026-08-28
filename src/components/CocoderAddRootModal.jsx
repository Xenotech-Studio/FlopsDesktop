import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X, Folder, Loader2 } from "lucide-react";
import { cocoderListDir, pathBasename, pathDirname, pathJoin } from "../cocoder-ui-core/lib/cocoderFs.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";
import { backdropDismiss } from "../utils/backdropDismiss.js";

/** 按优先级从 preferred（device_id 数组）里挑第一个「在线」命中；无命中回退首个在线设备、再回退首个设备。
 *  优先级由调用方给定（本机 > 会话默认 > 最近工具调用）；离线的偏好设备跳过。 */
function pickPreferredDevice(preferred, online, devices) {
  const onlineIds = new Set((Array.isArray(online) ? online : []).map((d) => d.deviceId));
  for (const d of Array.isArray(preferred) ? preferred : []) {
    const id = String(d || "").trim();
    if (id && onlineIds.has(id)) return id;
  }
  return online?.[0]?.deviceId || devices?.[0]?.deviceId || "";
}

/** 绝对路径判定：POSIX / \、家目录 ~、Windows 盘符（C:\ 或 C:/）。其余（含空串）视为相对工作区根。 */
function isAbsPath(p) {
  return /^([/\\~]|[a-zA-Z]:[/\\])/.test(String(p || ""));
}

/** 由相对目录 rel 与其绝对路径 abs 反推工作区根：abs 去掉尾部的 rel 段；rel 空则 abs 即根。 */
function deriveWorkspaceRoot(abs, rel) {
  const a = String(abs || "").replace(/[/\\]+$/, "");
  const r = String(rel || "").replace(/^[/\\]+/, "").replace(/[/\\]+$/, "");
  if (!r) return a;
  const aN = a.replace(/\\/g, "/").toLowerCase();
  const rN = r.replace(/\\/g, "/").toLowerCase();
  return aN.endsWith("/" + rN) ? a.slice(0, a.length - (rN.length + 1)) || a : a;
}

/** absPath 在 root 下 → 返回其相对段（去掉 root + 分隔符）；不在则 null。 */
function relUnderRoot(absPath, root) {
  const a = String(absPath || "");
  const r = String(root || "").replace(/[/\\]+$/, "");
  if (!r) return null;
  if (a === r) return "";
  if (a.startsWith(r + "/") || a.startsWith(r + "\\")) return a.slice(r.length + 1);
  return null;
}

/**
 * Cocoder「+ 添加文件夹」弹窗。
 * Step1：选执行端（当前在线设备）。Step2：输入目录路径，边打字边补全——
 * 每次按键 debounce 300ms → local_list_files(dirname(input)) 取子目录、按 basename 前缀过滤 → 下拉候选。
 * 确认后 onAdd(deviceId, absPath)。
 */
export default function CocoderAddRootModal({ session, devices = [], preferredDeviceIds = [], onAdd = () => {}, onClose = () => {} }) {
  const online = useMemo(() => devices.filter((d) => d.online), [devices]);
  // 打开时按优先级自动选中执行端（本机 > 会话默认 > 最近工具调用），匹配 online 首个命中。
  const [deviceId, setDeviceId] = useState(() => pickPreferredDevice(preferredDeviceIds, online, devices));
  const [path, setPath] = useState("");
  const [candidates, setCandidates] = useState([]); // [{name, absPath}]
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  // 工作区根绝对路径：相对模式的锚点。列目录时由执行端返回的 baseAbs 反推得到（见 fetchCandidates）。
  const [workspaceRootAbs, setWorkspaceRootAbs] = useState("");
  const timerRef = useRef(null);
  const abortRef = useRef(null);

  // 弹窗打开期间认领 Esc：ChatTab 的「Esc 开侧边栏」在有认领时让路（见 escClaimRegistry）。
  // 本组件只在 cocoderAddOpen 为真时挂载，故恒认领；卸载时释放（延迟一个宏任务，见注册表）。
  useEscClaim(true);
  // Esc 关闭弹窗自身。onClose 走 ref 镜像，避免父级（ChatConversationPanel）频繁重渲染时反复增删监听。
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onCloseRef.current?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 设备列表/偏好异步到达时补默认选中：仅当尚未选中（deviceId 为空）才填，用户手动改选后不覆盖。
  useEffect(() => {
    if (deviceId) return;
    const pick = pickPreferredDevice(preferredDeviceIds, online, devices);
    if (pick) setDeviceId(pick);
  }, [deviceId, preferredDeviceIds, online, devices]);

  const trimmedPath = path.trim();
  const pathIsAbs = isAbsPath(trimmedPath);
  // 相对模式确认需已知工作区根才能还原绝对路径；绝对模式随时可确认。
  const canConfirm = Boolean(deviceId && trimmedPath && (pathIsAbs || workspaceRootAbs));

  const fetchCandidates = useCallback(
    (deviceIdArg, rawInput) => {
      if (!deviceIdArg) {
        setCandidates([]);
        return;
      }
      const input = String(rawInput || "");
      // 两种写法：以 / \ ~ 或 Windows 盘符（C:\）开头 = 绝对路径，从系统根找；
      // 否则 = 相对路径，从该执行端「工作区根」找（后端把空/相对 path 映射到 workspace_root）。
      const absolute = isAbsPath(input);
      // 补全的「当前目录」dir + 过滤前缀 frag：以分隔符结尾就是目录本身、frag 空；否则拆 dirname/basename。
      const endsSep = /[/\\]$/.test(input);
      let dir;
      let frag;
      if (endsSep) {
        dir = input.replace(/[/\\]+$/, "");
        if (absolute && !dir) dir = "/"; // 输入恰为 "/"：列系统根
        frag = "";
      } else {
        dir = pathDirname(input); // 无分隔符时为 ""——相对模式即工作区根
        frag = pathBasename(input);
      }
      // 相对模式下 dir="" 合法（= 工作区根），不再提前 return；空输入亦会直接列出工作区根目录。
      if (abortRef.current) abortRef.current.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setLoading(true);
      setError("");
      cocoderListDir({ session, deviceId: deviceIdArg, path: dir, signal: ctrl.signal })
        .then(({ baseAbs, entries }) => {
          // 相对模式：由请求目录 dir 与其绝对 baseAbs 反推并记住工作区根（只记一次，保持锚点稳定）。
          if (!absolute && baseAbs) {
            setWorkspaceRootAbs((prev) => prev || deriveWorkspaceRoot(baseAbs, dir));
          }
          const dirs = entries
            .filter((e) => e.type === "dir")
            .filter((e) => !frag || e.name.toLowerCase().startsWith(frag.toLowerCase()))
            .slice(0, 50)
            .map((e) => ({ name: e.name, absPath: e.absPath }));
          setCandidates(dirs);
        })
        .catch((e) => {
          if (ctrl.signal.aborted) return;
          setCandidates([]);
          setError(String(e?.message || e));
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setLoading(false);
        });
    },
    [session],
  );

  // 输入/设备变化 → debounce 300ms 拉候选。空输入也拉（列工作区根目录），故只挡无执行端。
  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (!deviceId) {
      setCandidates([]);
      return;
    }
    timerRef.current = setTimeout(() => fetchCandidates(deviceId, path), 300);
    return () => timerRef.current && clearTimeout(timerRef.current);
  }, [deviceId, path, fetchCandidates]);

  useEffect(() => () => abortRef.current && abortRef.current.abort(), []);

  const pickCandidate = (absPath) => {
    // 相对模式且候选在工作区根下 → 填相对路径（切掉 root 前缀）；否则（绝对模式或越界）填绝对路径。
    // 追加分隔符，便于继续下钻。
    const rel = !pathIsAbs ? relUnderRoot(absPath, workspaceRootAbs) : null;
    const next = rel != null ? rel : absPath;
    const sep = next.includes("\\") && !next.includes("/") ? "\\" : "/";
    setPath(next.endsWith(sep) ? next : next + sep);
  };

  const confirm = () => {
    if (!canConfirm) return;
    // 创建始终用绝对路径：相对路径拼回工作区根还原，绝对路径直接用。
    const abs = pathIsAbs ? trimmedPath : pathJoin(workspaceRootAbs, trimmedPath);
    const clean = abs.replace(/[/\\]+$/, "") || abs;
    // 第三参：该执行端的工作区根（local_* 相对路径起点）。供 breadcrumb 省略工作区前缀。空则调用方回退。
    onAdd(deviceId, clean, workspaceRootAbs || "");
  };

  // portal 到 document.body：逃出会话面板的 stacking context / 任何 transform 祖先，
  // 让 position:fixed 真正相对 viewport（否则背景遮罩盖不住顶部对话 tab）。
  // 颜色不依赖 .ftc-root-only 的 --color-* —— 弹窗 CSS 里都带了 fallback。
  // 「常驻非激活面板」泄漏由渲染处 isActive 门控（见 ChatConversationPanel）。
  return createPortal(
    <div className="cocoder-add-backdrop" {...backdropDismiss(onClose)}>
      <div className="cocoder-add-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="添加文件夹">
        <div className="cocoder-add-header">
          <span className="cocoder-add-title">添加文件夹到工作区</span>
          <button type="button" className="cocoder-add-close" onClick={onClose} aria-label="关闭"><X size={16} aria-hidden /></button>
        </div>

        <label className="cocoder-add-label">执行端</label>
        <select className="cocoder-add-select" value={deviceId} onChange={(e) => setDeviceId(e.target.value)}>
          {devices.length === 0 ? <option value="">（无在线执行端）</option> : null}
          {devices.map((d) => (
            <option key={d.deviceId} value={d.deviceId} disabled={!d.online}>
              {d.name}{d.online ? "" : "（离线）"}
            </option>
          ))}
        </select>

        <label className="cocoder-add-label" style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ flexShrink: 0 }}>目录路径</span>
          {!pathIsAbs && workspaceRootAbs ? (
            <span
              title={`工作区根：${workspaceRootAbs}（相对路径以此为起点）`}
              style={{
                minWidth: 0,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                fontSize: 11,
                fontWeight: 400,
                color: "var(--color-text-subtle, #9ca3af)",
                direction: "rtl",
                textAlign: "left",
              }}
            >
              {workspaceRootAbs}
            </span>
          ) : null}
        </label>
        <div className="cocoder-add-pathwrap">
          <input
            className="cocoder-add-input"
            type="text"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") confirm(); }}
            placeholder="目录名（相对工作区，如 Flow）或 / 开头的绝对路径"
            spellCheck={false}
            autoFocus
          />
          {loading ? <Loader2 size={14} className="cocoder-add-spin" aria-hidden /> : null}
        </div>

        {error ? <div className="cocoder-add-error">{error}</div> : null}

        {candidates.length > 0 ? (
          <div className="cocoder-add-candidates" role="listbox">
            {candidates.map((c) => (
              <button type="button" key={c.absPath} className="cocoder-add-candidate" onClick={() => pickCandidate(c.absPath)} title={c.absPath}>
                <Folder size={13} aria-hidden />
                <span className="cocoder-add-candidate-name">{c.name}</span>
              </button>
            ))}
          </div>
        ) : null}

        <div className="cocoder-add-actions">
          <button type="button" className="cocoder-add-cancel" onClick={onClose}>取消</button>
          <button type="button" className="cocoder-add-confirm" onClick={confirm} disabled={!canConfirm}>添加</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
