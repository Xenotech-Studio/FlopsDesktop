import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2, RefreshCw, AlertTriangle, ChevronRight, Monitor } from "lucide-react";
import { cocoderReadFile, pathBasename } from "../lib/cocoderFs.js";

/** 把绝对路径拆成 breadcrumb 段（按 / 或 \ 切分、去空段）。末段为文件名。 */
function splitPathSegments(p) {
  return String(p || "").split(/[/\\]+/).filter(Boolean);
}

/** 固定行高（px）：绝对定位每行 top = 行号 × 本值，必须与 CSS .cocoder-view-line 的 height 一致。 */
const LINE_HEIGHT = 18;
/** 可视区上下各多渲染的缓冲行数，防快速滚动露白。 */
const OVERSCAN = 5;
/** 内容区上下留白（px），计入总高与每行 top 偏移。 */
const PAD_Y = 0;

/**
 * Cocoder 中间内容区：读取并展示打开文件的内容（只读，等宽 + 行号）。
 * 大文件用手写虚拟滚动：固定行高、按 scrollTop 只渲染可视行 + buffer、绝对定位。不引外部依赖。
 * 编辑器（Monaco/CodeMirror）到位前先用这个只读查看器占位。
 * @param {object} props { session, file:{ deviceId, path } | null }
 */
export default function CocoderFileView({ session, file, deviceName = "", workspaceRoot = "" }) {
  const [state, setState] = useState({ status: "idle" }); // idle|loading|ok|error
  const reqRef = useRef(0);

  const load = () => {
    if (!file) {
      setState({ status: "idle" });
      return;
    }
    const seq = ++reqRef.current;
    setState({ status: "loading" });
    cocoderReadFile({ session, deviceId: file.deviceId, path: file.path })
      .then(({ content, truncated }) => {
        if (reqRef.current !== seq) return;
        setState({ status: "ok", content, truncated });
      })
      .catch((e) => {
        if (reqRef.current !== seq) return;
        setState({ status: "error", error: String(e?.message || e) });
      });
  };

  useEffect(load, [session, file?.deviceId, file?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  const lines = useMemo(
    () => (state.status === "ok" ? state.content.split("\n") : []),
    [state],
  );

  // ── 虚拟滚动状态 ──
  const scrollRef = useRef(null);
  const rafRef = useRef(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const breadcrumbRef = useRef(null);

  // 切换文件：breadcrumb 横向滚到末尾，保证最相关的文件名/末级目录始终可见（长路径可向左滚看根）。
  useEffect(() => {
    const el = breadcrumbRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [file?.deviceId, file?.path]);

  // 可视高度：挂载/尺寸变化时测量滚动容器 clientHeight。useLayoutEffect 先量后绘，避免首帧只渲几行的闪。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const measure = () => setViewportH(el.clientHeight);
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(el);
    return () => ro && ro.disconnect();
  }, [state.status]);

  // 切换文件：滚回顶部。
  useEffect(() => {
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [file?.deviceId, file?.path]);

  useEffect(() => () => rafRef.current && cancelAnimationFrame(rafRef.current), []);

  const onScroll = () => {
    if (rafRef.current) return; // rAF 节流：一帧最多一次 setState
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
    });
  };

  const total = lines.length;
  const totalHeight = total * LINE_HEIGHT + PAD_Y * 2;
  const startIndex = Math.max(0, Math.floor((scrollTop - PAD_Y) / LINE_HEIGHT) - OVERSCAN);
  const endIndex = Math.min(total, Math.ceil((scrollTop + viewportH - PAD_Y) / LINE_HEIGHT) + OVERSCAN);
  const visible = [];
  for (let i = startIndex; i < endIndex; i += 1) visible.push(i);

  // 截断提示：从已收到的 content 现算显示了多少行 / 约多少 KB（读取端只给 content+truncated，无 size）。
  const truncInfo = useMemo(() => {
    if (state.status !== "ok" || !state.truncated) return null;
    let bytes = 0;
    try {
      bytes = typeof Blob !== "undefined" ? new Blob([state.content || ""]).size : (state.content || "").length;
    } catch {
      bytes = (state.content || "").length;
    }
    return { lineCount: lines.length, kb: Math.max(1, Math.round(bytes / 1024)) };
  }, [state, lines.length]);

  if (!file) {
    return (
      <div className="cocoder-view cocoder-view--empty">
        <FileText size={28} aria-hidden />
        <p>从左侧文件树点击一个文件查看内容</p>
      </div>
    );
  }

  return (
    <div className="cocoder-view">
      <div className="cocoder-view-header">
        {(() => {
          // 文件在工作区根下 → 切掉根前缀，只显示相对路径段（设备 crumb 始终在最前，不受影响）。
          const fullPath = String(file.path || "");
          const wr = String(workspaceRoot || "").replace(/[/\\]+$/, "");
          const relPath =
            wr && (fullPath === wr || fullPath.startsWith(wr + "/") || fullPath.startsWith(wr + "\\"))
              ? fullPath.slice(wr.length).replace(/^[/\\]+/, "")
              : fullPath;
          const segs = splitPathSegments(relPath);
          const fileSeg = segs.length ? segs[segs.length - 1] : pathBasename(file.path);
          const dirSegs = segs.slice(0, -1);
          return (
            <div className="cocoder-view-breadcrumb" ref={breadcrumbRef} title={file.path}
              onWheel={(e) => { const el = e.currentTarget; el.scrollLeft += e.deltaY; }}>
              {deviceName ? (
                <>
                  <span className="cocoder-view-crumb cocoder-view-crumb--device" title={`执行端：${deviceName}`}>
                    <Monitor size={12} aria-hidden />
                    {deviceName}
                  </span>
                  <ChevronRight className="cocoder-view-crumb-sep" size={12} aria-hidden />
                </>
              ) : null}
              {dirSegs.map((seg, i) => (
                <React.Fragment key={i}>
                  <span className="cocoder-view-crumb">{seg}</span>
                  <ChevronRight className="cocoder-view-crumb-sep" size={12} aria-hidden />
                </React.Fragment>
              ))}
              <span className="cocoder-view-crumb cocoder-view-crumb--file">{fileSeg}</span>
            </div>
          );
        })()}

      </div>
      <div className="cocoder-view-body" ref={scrollRef} onScroll={state.status === "ok" ? onScroll : undefined}>
        {state.status === "loading" ? (
          <div className="cocoder-view-hint"><Loader2 size={16} className="cocoder-add-spin" aria-hidden /> 读取中…</div>
        ) : state.status === "error" ? (
          <div className="cocoder-view-hint cocoder-view-hint--error">读取失败：{state.error}</div>
        ) : state.status === "ok" ? (
          <div className="cocoder-view-virt" style={{ height: totalHeight }}>
            {visible.map((i) => (
              <div className="cocoder-view-line" style={{ top: PAD_Y + i * LINE_HEIGHT }} key={i}>
                <span className="cocoder-view-lineno">{i + 1}</span>
                <span className="cocoder-view-linetext">{lines[i] || " "}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      {truncInfo ? (
        <div className="cocoder-view-truncated" role="status">
          <AlertTriangle size={14} aria-hidden />
          <span>文件过大，仅显示前 {truncInfo.lineCount.toLocaleString()} 行（约 {truncInfo.kb.toLocaleString()} KB）</span>
        </div>
      ) : null}
    </div>
  );
}
