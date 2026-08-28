import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FileText, Loader2, RefreshCw, AlertTriangle, ChevronRight, ChevronUp, ChevronDown, Monitor, Circle, Check, X, WrapText, AlignLeft, Palette, Shield, ShieldCheck, CaseSensitive, Regex, Replace, ReplaceAll, WifiOff, Maximize2, Eye, Code2, FileQuestion, ArrowUpCircle, Play, Info, Download } from "lucide-react";
import { EditorState, Compartment, StateField, StateEffect } from "@codemirror/state";
import {
  EditorView,
  Decoration,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  search,
  searchKeymap,
  highlightSelectionMatches,
  SearchQuery,
  setSearchQuery,
  getSearchQuery,
  findNext,
  findPrevious,
  replaceNext,
  replaceAll,
  openSearchPanel,
  closeSearchPanel,
  searchPanelOpen,
} from "@codemirror/search";
import { bracketMatching, indentOnInput } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { css as cssLang } from "@codemirror/lang-css";
import { json as jsonLang } from "@codemirror/lang-json";
import { html as htmlLang } from "@codemirror/lang-html";
import { markdown as markdownLang } from "@codemirror/lang-markdown";
import {
  cocoderReadFile,
  cocoderWriteFile,
  cocoderProbeFile,
  cocoderStatFile,
  cocoderPreviewUrlCached,
  cocoderMediaInfo,
  invalidatePreviewUrl,
  isMissingPreviewCapability,
  pathBasename,
} from "../cocoder-ui-core/lib/cocoderFs.js";
import { cocoderFileKind, isInlineMediaKind, formatBytes } from "../cocoder-ui-core/lib/cocoderFileKind.js";
// 全屏图片预览复用全局那一套（文档内嵌图片 / 论文视图 / 附件预览弹窗同款）：滚轮与双指缩放、
// 拖拽平移、双击 2.5×、Esc 关闭（自带 __flopsEscClaim 认领）。只 import 不改，子模块零改动。
import PaperImagePreview from "../flowdoc-editor-core/PaperImagePreview.jsx";
import { detectPreviewTopOffset } from "../flowdoc-editor-core/previewTopOffset.js";
import { pickCocoderTheme } from "../cocoder-ui-core/lib/cocoderThemes.js";
import { UsageHoverTooltip } from "../flops-chat-ui";

/** 把绝对路径拆成 breadcrumb 段（按 / 或 \ 切分、去空段）。末段为文件名。 */
function splitPathSegments(p) {
  return String(p || "").split(/[/\\]+/).filter(Boolean);
}

/** 固定行高（px）：只读虚拟滚动每行 top = 行号 × 本值，必须与 CSS .cocoder-view-line 的 height 一致。 */
const LINE_HEIGHT = 18;
const OVERSCAN = 5;
const PAD_Y = 0;

/** 超过此字节数（或被后端截断）的文件走只读虚拟滚动 fallback，不进 CodeMirror（保存会截断毁文件）。 */
const EDITOR_MAX_BYTES = 512 * 1024;

/** 媒体预览的大小门槛。取 URL = 执行端把整个文件流式传到 COS，所以不能像读文本那样无脑自动。
 *  ≤ AUTO：打开即预览；AUTO~MANUAL：出「加载预览」按钮由用户决定；> MANUAL：只出信息卡。 */
const MEDIA_AUTO_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const MEDIA_MANUAL_MAX_BYTES = 500 * 1024 * 1024; // 500 MB
/** 编辑后防抖自动保存延时（ms）。 */
const AUTOSAVE_DEBOUNCE_MS = 1000;
/** 外部改动轮询间隔（ms）。stat 探测极轻（只 stat + 512B crc32），可高频。 */
const POLL_INTERVAL_MS = 500;
/** 执行端不支持 local_stat_file 时的轮询间隔（ms）：此时每次探测是一个 read_file（头 48 行），
 *  必须降频——与刷新按钮 tooltip 的「每 4 秒自动检查更新」承诺一致。 */
const POLL_INTERVAL_FALLBACK_MS = 4000;
/** 搜索匹配计数上限：达到后停止遍历显示 999+，防超大文件 + 单字符 query 全量数完卡顿。 */
const MATCH_COUNT_CAP = 999;

/** 执行端离线时塞进 editable 分区的扩展：既禁编辑（editable=false 去光标/不可键入）又置只读
 *  （readOnly=true 让 CM 命令/键位一并失效）。空数组 = 在线可编辑态。 */
const OFFLINE_EDIT_LOCK = [EditorState.readOnly.of(true), EditorView.editable.of(false)];

/** 按扩展名挑 CodeMirror 语言扩展；无匹配返回 null（纯文本）。 */
function languageExtFor(name) {
  const ext = (String(name || "").split(".").pop() || "").toLowerCase();
  switch (ext) {
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return javascript({ jsx: true });
    case "ts":
      return javascript({ typescript: true });
    case "tsx":
      return javascript({ jsx: true, typescript: true });
    case "py":
    case "pyw":
      return python();
    case "css":
    case "scss":
    case "less":
      return cssLang();
    case "json":
    case "jsonc":
    case "json5":
      return jsonLang();
    case "html":
    case "htm":
    case "xml":
    case "vue":
    case "svelte":
      return htmlLang();
    case "md":
    case "markdown":
    case "mdx":
      return markdownLang();
    default:
      return null;
  }
}

/* ── 媒体信息面板「默认展开与否」：客户端级偏好 ─────────────────────────────────
 * 层级选客户端（localSettings）而非对话级：这是「我默认爱看详情」的个人看图习惯，
 * 与同组件里的 cocoder.wordWrap / cocoder.themeMode 同类；同一张图在不同对话里表现
 * 不一致反而像 bug。（对话级要往 cowriter_layout 桶加字段，而那个桶服务端按白名单
 * 重建，新字段不改服务端会被静默丢弃——为一个开关不值当。）
 *
 * 为什么不照抄 wordWrap 那样「各实例各自 useState 初值读一次」：文件 tab 是 keep-alive
 * 池，进对话就把本对话所有 tab 都挂上了。各读各的初值，先挂载的实例会永远停在旧值——
 * 用户在 A 里点开详情、切到 B 还是收起的，正是这次要消灭的那个抱怨。
 * 所以用模块级单一真相 + 订阅：一处翻转，所有已挂载实例同步。
 *
 * window.localSettings 不存在时（Web / 测试）：读到 false、写入是 no-op，但模块级变量
 * 仍在，于是退化为「本次会话内有效、不跨重启」，行为不炸。
 */
const MEDIA_INFO_PREF_KEY = "cocoder.mediaInfoOpen";
let mediaInfoOpenPref = null; // null = 尚未从 localSettings 读过
const mediaInfoPrefSubs = new Set();

function readMediaInfoPref() {
  if (mediaInfoOpenPref === null) {
    let v;
    try {
      v = window.localSettings?.get?.(MEDIA_INFO_PREF_KEY, false);
    } catch {
      v = false;
    }
    mediaInfoOpenPref = v === null || v === undefined ? false : !!v;
  }
  return mediaInfoOpenPref;
}

function writeMediaInfoPref(next) {
  mediaInfoOpenPref = !!next;
  try {
    window.localSettings?.set?.(MEDIA_INFO_PREF_KEY, mediaInfoOpenPref);
  } catch {
    /* noop */
  }
  mediaInfoPrefSubs.forEach((fn) => {
    try {
      fn(mediaInfoOpenPref);
    } catch {
      /* noop */
    }
  });
}

/** 返回 [open, setOpen]；setOpen 收布尔值（不是 updater），写偏好并广播给所有实例。 */
function useMediaInfoOpenPref() {
  const [open, setOpen] = useState(readMediaInfoPref);
  useEffect(() => {
    mediaInfoPrefSubs.add(setOpen);
    setOpen(readMediaInfoPref()); // 挂载时对齐：本实例挂得晚，期间别处可能已翻过
    return () => {
      mediaInfoPrefSubs.delete(setOpen);
    };
  }, []);
  return [open, writeMediaInfoPref];
}

/** 秒 → `1:23` / `1:02:03`（媒体信息面板的时长）。 */
function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

function isDarkTheme() {
  try {
    return document.documentElement.getAttribute("data-theme") === "dark";
  } catch {
    return false;
  }
}

/** 行高亮脉冲：setReveal 塞入 [fromLine,toLine] 整行 decoration，clearReveal 清空。CSS 里 .cocoder-reveal-line 做淡出动画。 */
const setRevealEffect = StateEffect.define();
const clearRevealEffect = StateEffect.define();
const revealField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setRevealEffect)) {
        const { fromLine, toLine } = e.value;
        const ranges = [];
        const total = tr.state.doc.lines;
        for (let ln = Math.max(1, fromLine); ln <= Math.min(total, toLine); ln += 1) {
          ranges.push(Decoration.line({ class: "cocoder-reveal-line" }).range(tr.state.doc.line(ln).from));
        }
        deco = Decoration.set(ranges, true);
      } else if (e.is(clearRevealEffect)) {
        deco = Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** CM6 内置 UI 中文文案：经 state.phrase 查表，键为源码里的英文原文。搜索面板已自绘（悬浮 widget），
 *  本表仍服务 Mod-Alt-G 跳行 dialog 与搜索命中的 aria 播报（"current match"/"on line"）。 */
const cmSearchPhrases = EditorState.phrases.of({
  "Find": "查找",
  "Replace": "替换",
  "next": "下一个",
  "previous": "上一个",
  "all": "全部",
  "match case": "区分大小写",
  "by word": "全词匹配",
  "regexp": "正则",
  "replace": "替换",
  "replace all": "全部替换",
  "close": "关闭",
  "current match": "当前匹配",
  "on line": "于第",
  "replaced $ matches": "已替换 $ 处匹配",
  "replaced match on line $": "已替换第 $ 行的匹配",
  "Go to line": "跳转到行",
  "go": "跳转",
});

/** CodeMirror 基础布局主题：只管字号/等宽字体/内边距，颜色（底色/前景/行号/选区）交由四套配色主题控制。 */
const cmBaseTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "11.5px" },
  ".cm-scroller": {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    lineHeight: "1.5",
  },
  ".cm-content": { padding: "6px 0" },
  ".cm-gutters": { border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 12px 0 8px", opacity: "0.55" },
  "&.cm-focused": { outline: "none" },
  // 选区态（.cm-content 挂了 cm-hide-active-line）隐藏行高亮底色；特指性 0,3,0 > 主题的 .cm-activeLine。
  ".cm-content.cm-hide-active-line .cm-activeLine": { backgroundColor: "transparent" },
});

/**
 * Cocoder 中间内容区：CodeMirror 6 编辑器（可编辑 + 防抖自动保存 + 外部改动轮询刷新）。
 * 大文件（> 512KB 或被后端截断）自动退回只读虚拟滚动视图，避免保存时截断毁文件。
 * @param {object} props { session, file:{ deviceId, path } | null, deviceName, workspaceRoot, active, hidden }
 *   active：本文件 tab 是否为当前激活项（且所属面板激活）。false 时停外部改动轮询。
 *   hidden：keep-alive tab 池里非激活实例常驻挂载但隐藏（display:none）——保住已读内容/滚动/光标/未存改动，
 *   切回秒显不重读；见 CocoderPane 的 mountedFileKeys 池（对齐底部终端面板常驻）。
 */
export default function CocoderFileView({ session, file, deviceName = "", workspaceRoot = "", executorSupportsStat = null, onInsertSelectionRef, onUserEdit = null, safeMode = false, onToggleSafeMode, revealTarget = null, active = true, hidden = false, offline = false }) {
  const [state, setState] = useState({ status: "idle" }); // idle|loading|ok|error
  const [dark, setDark] = useState(isDarkTheme);
  const [wordWrap, setWordWrap] = useState(() => {
    const v = window.localSettings?.get?.("cocoder.wordWrap", false);
    return v === null || v === undefined ? false : !!v;
  });
  const wrapRef = useRef(wordWrap);
  wrapRef.current = wordWrap;
  // 保护模式镜像 ref：CodeMirror 回调（onDocChanged）里读最新值决定是否跳过自动保存。
  const safeModeRef = useRef(safeMode);
  safeModeRef.current = safeMode;
  // 执行端离线镜像 ref：保存/自动保存闭包里读最新值直接空转（离线期不写盘、不排保存）。
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  // 配色档："modern"（VS Code 彩色）| "gray"（纯灰阶）。× dark → 四套主题之一。
  const [themeMode, setThemeMode] = useState(() => {
    const v = window.localSettings?.get?.("cocoder.themeMode", "modern");
    return v === "gray" ? "gray" : "modern";
  });
  const themeModeRef = useRef(themeMode);
  themeModeRef.current = themeMode;
  const [saveStatus, setSaveStatus] = useState("idle"); // idle|dirty|saving|saved|error
  const [extChanged, setExtChanged] = useState(false); // 外部已改动且本地有未保存改动

  // ── 悬浮查找/替换 widget（自绘，替代 @codemirror/search 内置面板；开合以 CM panel 态为准）──
  const [findOpen, setFindOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regexFlag, setRegexFlag] = useState(false);
  const [matchInfo, setMatchInfo] = useState(null); // null | { current, total, overflow }
  const findOpenRef = useRef(false);
  findOpenRef.current = findOpen;
  const findInputRef = useRef(null);
  const pendingFindFocusRef = useRef(false); // widget 尚未渲染时收到聚焦请求 → 渲染后补
  const recountRafRef = useRef(0);

  // ── 命令式 CodeMirror 句柄 & 状态镜像（供闭包/回调读最新值，避开 stale closure）──
  const reqRef = useRef(0);
  const viewRef = useRef(null);
  const hostRef = useRef(null);
  const langCompRef = useRef(null);
  const themeCompRef = useRef(null);
  const wrapCompRef = useRef(null);
  const editableCompRef = useRef(null); // 执行端离线时锁编辑（readOnly + non-editable），恢复时解锁
  if (!langCompRef.current) langCompRef.current = new Compartment();
  if (!themeCompRef.current) themeCompRef.current = new Compartment();
  if (!wrapCompRef.current) wrapCompRef.current = new Compartment();
  if (!editableCompRef.current) editableCompRef.current = new Compartment();
  const applyingRemoteRef = useRef(false); // 程序化换文时置真：updateListener 借此忽略「非用户」变更
  const saveTimerRef = useRef(0);
  const savedFadeRef = useRef(0);
  const dirtyRef = useRef(false);
  const saveStatusRef = useRef("idle");
  const baselineRef = useRef(null); // { totalBytes, totalLines, headHash } 外部改动比对基线
  const baselinePendingRef = useRef(false);
  const revealTimerRef = useRef(0); // 高亮淡出定时器
  const pendingRevealRef = useRef(null); // 待执行 reveal 目标（{nonce,fileKey,lineStart,lineEnd}）
  const loadedFileKeyRef = useRef(""); // 当前 CM 视图里装的文件（deviceId:path）；runReveal 判内容是否已就位、防串台
  const handlersRef = useRef({});
  const sessionRef = useRef(session);
  const fileRef = useRef(file);
  sessionRef.current = session;
  fileRef.current = file;

  const setDirty = (v) => {
    dirtyRef.current = v;
  };
  const setSave = (v) => {
    saveStatusRef.current = v;
    setSaveStatus(v);
  };

  const fileName = file ? pathBasename(file.path) : "";

  /**
   * 文件类型：**只看扩展名，且必须在读之前定**。
   * 判定不能像 mode 那样从 state 派生——等 state 就位时，执行端已经把这个文件按文本读过一遍了
   * （一个 4GB 的 mp4 就是一次 4GB 的读）。所以 kind 只依赖 file.path，load() 据它分流。
   */
  const kind = useMemo(() => cocoderFileKind(file?.path), [file?.path]);
  const isMedia = isInlineMediaKind(kind);

  // 渲染模式。text/svg 沿用原逻辑（截断/超阈值 → 只读虚拟滚动）；媒体与二进制各走自己的分支。
  // 下游三处消费它：CM 生命周期 effect（非 editor 即销毁视图）、外部改动轮询（仅 editor 轮询）、
  // showEditorHost（仅 editor 挂 CM host）。
  const mode = useMemo(() => {
    if (isMedia) return "media";
    if (kind === "binary") return "binary";
    if (state.status !== "ok") return "editor";
    const big =
      state.truncated ||
      (Number.isFinite(state.totalBytes) && state.totalBytes > EDITOR_MAX_BYTES) ||
      (typeof state.content === "string" && state.content.length > EDITOR_MAX_BYTES);
    return big ? "readonly" : "editor";
  }, [state, isMedia, kind]);

  /* ───────────────────────── 读取 ───────────────────────── */

  /** 媒体/二进制分支：只 stat（拿大小做门槛与缓存键），绝不读内容。 */
  const loadNonText = (seq) => {
    setState({ status: "loading" });
    cocoderStatFile({ session: sessionRef.current, deviceId: file.deviceId, path: file.path })
      .then(({ sizeBytes, mtime }) => {
        if (reqRef.current !== seq) return;
        setState({ status: "ok", content: "", truncated: false, totalBytes: sizeBytes, totalLines: null, mtime });
      })
      .catch((e) => {
        if (reqRef.current !== seq) return;
        // 执行端不支持 stat（老 core）：媒体分支刻意不退化成 read_file——那正是乱码 + 大文件全读的老路。
        setState({ status: "error", error: String(e?.message || e) });
      });
  };

  const load = () => {
    if (!file) {
      setState({ status: "idle" });
      return;
    }
    const seq = ++reqRef.current;
    setDirty(false);
    setSave("idle");
    setExtChanged(false);
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = 0;
    }
    if (isMedia || kind === "binary") {
      loadNonText(seq);
      return;
    }
    setState({ status: "loading" });
    cocoderReadFile({ session, deviceId: file.deviceId, path: file.path })
      .then(({ content, truncated, totalBytes, totalLines }) => {
        if (reqRef.current !== seq) return;
        setState({ status: "ok", content, truncated, totalBytes, totalLines });
      })
      .catch((e) => {
        if (reqRef.current !== seq) return;
        setState({ status: "error", error: String(e?.message || e) });
      });
  };

  // 切换文件：重读。cleanup 里 flush 上一个文件的未保存改动（防抖未落地时不丢）。
  useEffect(() => {
    load();
    return () => {
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = 0;
      }
      // 此 cleanup 闭包捕获的是「上一个」file —— 若离开时仍脏，尽力补一次写。
      // 保护模式下这算「自动保存」，同样跳过：切走时不落盘，未存改动丢弃（脏态指示器已提示）。
      if (!safeModeRef.current && dirtyRef.current && file && viewRef.current) {
        const txt = viewRef.current.state.doc.toString();
        cocoderWriteFile({ session: sessionRef.current, deviceId: file.deviceId, path: file.path, content: txt }).catch(() => {});
      }
    };
  }, [file?.deviceId, file?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  // session 不进 deps：重读只应由「文件身份变化」驱动，session 上游身份变化不应触发重读
  // （请求时从闭包/sessionRef 取即可）。注意：曾怀疑 read_file 洪泛源于 session 引用抖动，
  // 实际根因在轮询链路（cocoderProbeFile 误判 stat 不可用退化为 read_file + 隐藏面板也在轮询）。

  /* ───────────────────────── 媒体预览（图片 / 视频 / PDF） ─────────────────────────
   * 取 URL 的代价不是一次网络请求，而是**执行端把文件流式上传到 COS**。所以门槛比文本读严得多：
   *   · 只在本 tab 真正激活时才取（后台预取的实例一律不取——CocoderPane 会把本对话所有 tab
   *     都挂上，不设这道门，恢复一个开了 5 个视频的会话就是 5 个并发上传）
   *   · 小文件自动取，中等文件要用户点一下，超大文件只出信息卡
   *   · URL 按 (device,path,size,mtime) 缓存 + 在途去重，切来切去不重复上传
   */
  const [media, setMedia] = useState({ status: "idle" }); // idle|loading|ok|error|upgrade
  const mediaReqRef = useRef(0);
  const [manualLoad, setManualLoad] = useState(false); // 用户点了「加载预览」
  // 全屏预览开关（图片专用）。内联态刻意不自带缩放控件：细看就进全屏，那里的滚轮/拖拽/双击
  // 比顶栏三个按钮好用，也和文档内嵌图片、附件弹窗的体验一致。
  const [fullscreen, setFullscreen] = useState(false);
  // 视频编码不被 Chromium 支持时 <video> 会静默黑屏 + onError；给一句人话而不是空白。
  const [videoError, setVideoError] = useState(false);
  // ── 媒体信息面板 ───────────────────────────────────────────────────────────
  // 两个来源，分层：
  //   natural —— 浏览器自己就知道的（<img>.naturalWidth / <video>.videoWidth + duration），
  //              零网络、随元素加载即得，面板一打开就有内容。
  //   probe   —— 服务端 ffprobe 补的深层字段（编码 / 帧率 / 像素格式 / 码率 / 容器）。
  //              浏览器不暴露这些，而执行端没有 ffprobe（也不能假设用户机器装了），
  //              服务端本来就用它跑转码流水线，且文件此刻已在 COS 有公网 URL。
  // 展开与否是**客户端级偏好**（见 useMediaInfoOpenPref），不是每个文件的临时状态：
  // 开过一次，之后打开任何媒体文件都默认展开，直到手动收起。
  const [infoOpen, setInfoOpen] = useMediaInfoOpenPref();
  const [natural, setNatural] = useState(null); // { width, height, duration? }
  const [probe, setProbe] = useState({ status: "idle" }); // idle|loading|ok|error
  const mediaBytes = Number.isFinite(state.totalBytes) ? state.totalBytes : null;
  const sizeTier = useMemo(() => {
    if (!Number.isFinite(mediaBytes)) return "auto"; // 大小未知：按自动处理（stat 已成功，通常有值）
    if (mediaBytes <= MEDIA_AUTO_MAX_BYTES) return "auto";
    if (mediaBytes <= MEDIA_MANUAL_MAX_BYTES) return "manual";
    return "toolarge";
  }, [mediaBytes]);
  const shouldFetchMedia =
    mode === "media" && state.status === "ok" && active && !offline &&
    (sizeTier === "auto" || (sizeTier === "manual" && manualLoad));

  // 换文件 → 清掉上一份预览态（否则切到新图会先闪出旧图）
  useEffect(() => {
    mediaReqRef.current += 1;
    setMedia({ status: "idle" });
    setManualLoad(false);
    setFullscreen(false); // 全屏开着时切文件：连同关掉，否则遮罩会指向已经换掉的 URL
    setNatural(null);
    setProbe({ status: "idle" });
  }, [file?.deviceId, file?.path]);

  useEffect(() => {
    if (!shouldFetchMedia || !file) return;
    if (media.status === "ok" || media.status === "loading") return;
    const seq = ++mediaReqRef.current;
    setMedia({ status: "loading" });
    cocoderPreviewUrlCached({
      session: sessionRef.current,
      deviceId: file.deviceId,
      path: file.path,
      sizeBytes: mediaBytes,
      mtime: state.mtime ?? null,
    })
      .then((res) => {
        if (mediaReqRef.current !== seq) return;
        setMedia({ status: "ok", ...res });
      })
      .catch((e) => {
        if (mediaReqRef.current !== seq) return;
        if (isMissingPreviewCapability(e)) {
          setMedia({ status: "upgrade" });
          return;
        }
        setMedia({ status: "error", error: String(e?.message || e) });
      });
  }, [shouldFetchMedia, file?.deviceId, file?.path, mediaBytes, state.mtime]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 媒体分支的「重新读取」：丢缓存 + 重新 stat（文件在执行端被替换后拿新画面）。 */
  const reloadMedia = () => {
    if (file) invalidatePreviewUrl(file.deviceId, file.path);
    mediaReqRef.current += 1;
    setMedia({ status: "idle" });
    load();
  };

  useEffect(() => setVideoError(false), [media.status, media.url]);

  /* ── 下载到本机 ──────────────────────────────────────────────────────────────
   * 走全 app 统一的那条路：主进程 downloadManager（原生保存对话框 + 主进程流式写盘，
   * 关窗/重载都不中断）。媒体文件此刻已经在预览桶有公网 URL，直接把 URL 交给它即可。
   *
   * 刻意不用 cobrowser 那套 will-download 静默落盘：那是给 **Agent 驱动** 的下载用的
   * （不能阻塞在对话框上，所以存进 app 私有目录）。用户手点的下载存到那儿等于找不到。
   * 成功不提示——保存位置是用户自己在系统对话框里选的，没什么可通知的；只有失败才出声。
   *
   * 下载的是「远端设备上的那个文件」的副本：Cocoder 可以开远程执行端的文件，预览 URL 是
   * 它上传到 COS 的那一份，所以下载落到的是**运行 Desktop 的这台机器**——正是「下载到本地」。
   */
  const [downloadError, setDownloadError] = useState("");
  const downloadErrTimerRef = useRef(0);
  const showDownloadError = (msg) => {
    setDownloadError(msg);
    if (downloadErrTimerRef.current) clearTimeout(downloadErrTimerRef.current);
    downloadErrTimerRef.current = setTimeout(() => setDownloadError(""), 4000);
  };
  useEffect(() => () => downloadErrTimerRef.current && clearTimeout(downloadErrTimerRef.current), []);

  const downloadMedia = () => {
    const url = media.status === "ok" ? media.url : "";
    if (!url) return;
    const api = typeof window !== "undefined" && window.flopsCore ? window.flopsCore.fileDownload : null;
    if (api && typeof api.start === "function") {
      Promise.resolve(api.start({ url, filename: fileName }))
        .then((r) => {
          // canceled = 用户在保存对话框里点了取消，不算失败，不出声。
          if (r && r.ok === false) showDownloadError(String(r.error || "下载失败"));
        })
        .catch((e) => showDownloadError(String(e?.message || e)));
      return;
    }
    // 没有主进程门面（非 Electron）：退回一个真 <a download>，让全局拦截器/浏览器各自处理。
    try {
      const a = document.createElement("a");
      a.href = url;
      a.download = fileName || "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      showDownloadError(String(e?.message || e));
    }
  };

  // 面板打开且 URL 就位时才探（ffprobe 是服务端子进程，不该在用户没要看信息时白跑）。
  useEffect(() => {
    if (!infoOpen || media.status !== "ok" || !media.url) return;
    if (probe.status === "ok" || probe.status === "loading") return;
    let cancelled = false;
    setProbe({ status: "loading" });
    cocoderMediaInfo({ session: sessionRef.current, url: media.url })
      .then((info) => {
        if (!cancelled) setProbe({ status: "ok", info });
      })
      .catch((e) => {
        if (!cancelled) setProbe({ status: "error", error: String(e?.message || e) });
      });
    return () => {
      cancelled = true;
    };
  }, [infoOpen, media.status, media.url]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * 信息面板的行数据：前端即时可得的在前，ffprobe 补的在后；值为空的行整条不渲染。
   *
   * 【门控分两档，不是「video 流有就全显示」也不是「非视频就全藏」】
   * ffprobe 对**静态图片也返回 codec_type=video 的流**——一张 JPG 会报 codec=mjpeg、
   * pix_fmt=yuvj444p、container=image2。早先按「v 是否存在」渲染，图片就摆出一副视频的
   * 样子（用户反馈「JPG 其实能承载视频？？」）；之后一刀切按 is_motion 全藏，图片又只
   * 剩三行、信息量还不如没做。两个极端都不对，真正的分界是**字段本身的语义**：
   *
   *   A. 动态媒体才有的 —— 时长 / 帧率 / 码率 / 容器 / 音频轨。
   *      静态图上这些要么不存在，要么是 ffprobe 编出来的假值（image2 会给单帧 JPG
   *      编一个 duration=0.04 = 1 帧 × 假的 25fps，码率也跟着这个假时长算）。→ 门控 is_motion。
   *   B. 编码与像素层面的 —— 编码 / 像素格式 / 色彩空间 / 色彩范围 / 位深。
   *      这些对静态图同样是真实信息（JPEG 的 yuvj444p、8bit 就是这张图的事实）。→ 不门控。
   *
   * 各格式给的字段并不齐（PNG 没有 color_space、H.264 没有 color_range…），缺的是 null，
   * 由最后那道 filter 整行丢掉，所以不会出现一排「—」。
   */
  const infoRows = useMemo(() => {
    if (!file) return [];
    const v = probe.status === "ok" ? probe.info?.video : null;
    const p = probe.status === "ok" ? probe.info : null;
    const motion = probe.status === "ok" ? !!probe.info?.is_motion : false;
    const ext = (String(file.path).split(".").pop() || "").toUpperCase();
    const w = natural?.width || v?.width;
    const h = natural?.height || v?.height;
    // 时长有两个来源，可信度不同：
    //   natural.duration 来自 <video> 元素，只有真视频才有，直接可信（且不必等探测回来）；
    //   ffprobe 的 duration 对静态图会被 image2 demuxer 编造出来（单帧 JPG = 0.04s），
    //   所以只有在 is_motion 确认后才采信。
    const dur = natural?.duration ?? (motion ? p?.duration : null);
    // color_range 的 pc/tv 是 ffmpeg 黑话，给个人话；未知值原样带出。
    const rangeLabel = { pc: "全范围 (pc)", tv: "有限范围 (tv)" }[v?.color_range] || v?.color_range || null;
    const rows = [
      ["格式", ext || "—"],
      ["尺寸", w && h ? `${w} × ${h}` : null],
      ["文件大小", Number.isFinite(mediaBytes) ? formatBytes(mediaBytes) : null],
      // ── A 档：动态媒体专属，静态图一律不给 ──
      ["时长", Number.isFinite(dur) && dur > 0 ? formatDuration(dur) : null],
      ["帧率", motion && v?.fps ? `${v.fps} fps` : null],
      // ── B 档：编码/像素层面，静态图同样有意义，不门控 ──
      ["编码", v?.codec_long || v?.codec ? `${v.codec_long || v.codec}${v.profile ? ` · ${v.profile}` : ""}` : null],
      ["像素格式", v?.pix_fmt || null],
      ["色彩空间", v?.color_space || null],
      ["色彩范围", rangeLabel],
      ["位深", v?.bits_per_raw_sample ? `${v.bits_per_raw_sample} bit` : null],
      // ── A 档（续）──
      ["码率", motion && Number.isFinite(p?.bit_rate) && p.bit_rate > 0 ? `${Math.round(p.bit_rate / 1000)} kbps` : null],
      ["容器", motion ? p?.container || null : null],
      ["音频", motion && p?.audio?.codec ? `${p.audio.codec}${p.audio.channels ? ` · ${p.audio.channels}ch` : ""}${p.audio.sample_rate ? ` · ${p.audio.sample_rate}Hz` : ""}` : null],
    ];
    return rows.filter(([, val]) => val !== null && val !== undefined && val !== "");
  }, [file, natural, probe, mediaBytes]);

  /* ── SVG：文本 + 本地预览开关 ──────────────────────────────────────────────
   * SVG 是文本，既该能编辑也该能看。刻意**不走上传通道**：内容已经在手里了，
   * 直接在渲染进程做一个 blob object URL 就行——零网络、不产生任何 COS 对象。 */
  const [svgPreview, setSvgPreview] = useState(false);
  useEffect(() => setSvgPreview(false), [file?.deviceId, file?.path]);
  const svgUrl = useMemo(() => {
    if (kind !== "svg" || !svgPreview || state.status !== "ok") return "";
    try {
      return URL.createObjectURL(new Blob([state.content || ""], { type: "image/svg+xml" }));
    } catch {
      return "";
    }
  }, [kind, svgPreview, state.status, state.content]);
  useEffect(() => {
    if (!svgUrl) return undefined;
    return () => {
      try {
        URL.revokeObjectURL(svgUrl);
      } catch {
        /* noop */
      }
    };
  }, [svgUrl]);

  /* ───────────────────────── 保存 ───────────────────────── */

  const refreshBaseline = () => {
    const f = fileRef.current;
    if (!f) return;
    baselinePendingRef.current = true;
    cocoderProbeFile({ session: sessionRef.current, deviceId: f.deviceId, path: f.path })
      .then((p) => {
        baselineRef.current = p;
      })
      .catch(() => {})
      .finally(() => {
        baselinePendingRef.current = false;
      });
  };

  const doSave = () => {
    const view = viewRef.current;
    const f = fileRef.current;
    if (!view || !f) return;
    // 执行端离线：不写盘（写必失败/超时）。脏态保留在内存，恢复连接后由 offline effect 补 flush。
    if (offlineRef.current) return;
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = 0;
    }
    if (!dirtyRef.current) return; // 无改动不写
    const content = view.state.doc.toString();
    setSave("saving");
    cocoderWriteFile({ session: sessionRef.current, deviceId: f.deviceId, path: f.path, content })
      .then(() => {
        setDirty(false);
        setSave("saved");
        setExtChanged(false);
        refreshBaseline(); // 用自己写后的新基线，避免下一轮轮询把自己的写当成外部改动
        if (savedFadeRef.current) clearTimeout(savedFadeRef.current);
        savedFadeRef.current = setTimeout(() => {
          if (saveStatusRef.current === "saved") setSave("idle");
        }, 2000);
      })
      .catch(() => {
        setSave("error");
      });
  };

  const scheduleSave = () => {
    if (offlineRef.current) return; // 离线期不排自动保存（doSave 也会兜底空转）
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(doSave, AUTOSAVE_DEBOUNCE_MS);
  };

  // 每帧更新 handlers，让 CodeMirror 里注册的 updateListener / Ctrl+S 键位始终调到最新闭包。
  handlersRef.current.onDocChanged = () => {
    if (applyingRemoteRef.current) return;
    setDirty(true);
    setSave("dirty");
    setExtChanged(false);
    // 用户真实编辑（applyingRemote 已滤掉程序化换文）上报：预览 tab 被编辑 → 转常驻。
    if (typeof onUserEdit === "function") onUserEdit();
    // 保护模式：只标脏（供指示器 + 冲突横幅），不排自动保存；用户按 Cmd+S 手动 doSave。
    if (!safeModeRef.current) scheduleSave();
  };
  handlersRef.current.saveNow = doSave;
  // Cmd+L / Ctrl+L：把当前选中代码作为 local_file_lines 引用（excerpt）抛给上层插入 composer。无选中不触发。
  handlersRef.current.insertSelectionRef = () => {
    const view = viewRef.current;
    const f = fileRef.current;
    if (!view || !f || typeof onInsertSelectionRef !== "function") return;
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const text = view.state.sliceDoc(sel.from, sel.to);
    if (!text) return;
    const lineStart = view.state.doc.lineAt(sel.from).number;
    const lineEnd = view.state.doc.lineAt(sel.to).number;
    onInsertSelectionRef({
      text,
      lineStart,
      lineEnd,
      path: f.path,
      name: pathBasename(f.path) || f.path,
      deviceId: f.deviceId,
    });
  };

  /* ───────────────────────── 文件内搜索（悬浮 widget）─────────────────────────
   * @codemirror/search 的命中高亮（cm-searchMatch）只在其内部「panel 打开」态渲染，
   * 因此不脱离 panel 状态机：createPanel 返回隐藏占位（见 buildState），mount/destroy 桥回
   * React 开合 widget；query/导航/替换全走官方 API（setSearchQuery/findNext/replaceAll…）。 */

  /** 用 React 态（可被 over 覆写）组一个 SearchQuery dispatch 进 CM。返回 query 供调用方判 valid。 */
  const commitSearchQuery = (over = {}) => {
    const view = viewRef.current;
    if (!view) return null;
    const q = new SearchQuery({
      search: over.search !== undefined ? over.search : findText,
      replace: over.replace !== undefined ? over.replace : replaceText,
      caseSensitive: over.caseSensitive !== undefined ? over.caseSensitive : caseSensitive,
      regexp: over.regexp !== undefined ? over.regexp : regexFlag,
      literal: true, // 对齐 VS Code：非正则模式按字面匹配，不把 \n\t 当转义
    });
    view.dispatch({ effects: setSearchQuery.of(q) });
    return q;
  };

  /** rAF 合并计数重算：一次操作常触发多个 CM update（setSearchQuery + findNext 两次 dispatch）。 */
  const scheduleRecount = () => {
    if (recountRafRef.current) return;
    recountRafRef.current = requestAnimationFrame(() => {
      recountRafRef.current = 0;
      handlersRef.current.recountMatches?.();
    });
  };

  // 遍历全文数命中 + 当前序号（≤ 选区起点的命中数）。上限 MATCH_COUNT_CAP 处截断显示 999+。
  handlersRef.current.recountMatches = () => {
    const view = viewRef.current;
    if (!view) return;
    const q = getSearchQuery(view.state);
    if (!q.search) {
      setMatchInfo(null);
      return;
    }
    if (!q.valid) {
      setMatchInfo({ current: 0, total: 0, overflow: false }); // 非法正则视同无结果
      return;
    }
    const sel = view.state.selection.main;
    let total = 0;
    let current = 0;
    let overflow = false;
    const cursor = q.getCursor(view.state);
    for (let m = cursor.next(); !m.done; m = cursor.next()) {
      if (total >= MATCH_COUNT_CAP) {
        overflow = true;
        break;
      }
      total += 1;
      if (m.value.from <= sel.from) current = total;
    }
    setMatchInfo({ current, total, overflow });
  };

  // CM updateListener 转发：widget 开着时，文档/选区/搜索词变化都会改变计数或当前序号。
  handlersRef.current.onSearchUpdate = (u) => {
    if (!findOpenRef.current) return;
    const touched =
      u.docChanged ||
      u.selectionSet ||
      u.transactions.some((tr) => tr.effects.some((e) => e.is(setSearchQuery)));
    if (touched) scheduleRecount();
  };

  // 隐藏占位 panel mount/destroy → React 开合。开：从 CM 回读 query（openSearchPanel 已按
  // 「选区优先、否则上次搜索词」种好），同步到受控输入框。
  handlersRef.current.onSearchPanelOpened = () => {
    const view = viewRef.current;
    if (view) {
      const q = getSearchQuery(view.state);
      setFindText(q.search || "");
      setCaseSensitive(!!q.caseSensitive);
      setRegexFlag(!!q.regexp);
      if (q.replace) setReplaceText(q.replace);
    }
    setFindOpen(true);
    scheduleRecount();
  };
  handlersRef.current.onSearchPanelClosed = () => {
    setFindOpen(false);
    setReplaceOpen(false);
    setMatchInfo(null);
  };

  const focusFindInput = () => {
    const el = findInputRef.current;
    if (el) {
      el.focus();
      el.select();
    } else {
      pendingFindFocusRef.current = true; // 本次 render 尚无 widget，交给下方 effect 补聚焦
    }
  };
  useEffect(() => {
    if (findOpen && pendingFindFocusRef.current) {
      pendingFindFocusRef.current = false;
      const el = findInputRef.current;
      if (el) {
        el.focus();
        el.select();
      }
    }
  }, [findOpen]);

  // Mod-F（编辑器焦点内）：首开走 openSearchPanel（种词 + mount 桥回）；已开时它查不到
  // [main-field] 会静默返回，自行补 VS Code 行为——有单行选区则用选区换词，然后聚焦全选输入框。
  handlersRef.current.openFind = () => {
    const view = viewRef.current;
    if (!view) return;
    const wasOpen = searchPanelOpen(view.state);
    openSearchPanel(view);
    if (wasOpen) {
      const sel = view.state.selection.main;
      if (!sel.empty && sel.to - sel.from <= 100) {
        const text = view.state.sliceDoc(sel.from, sel.to);
        if (text && !text.includes("\n")) {
          setFindText(text);
          commitSearchQuery({ search: text });
        }
      }
    }
    focusFindInput();
  };

  const closeFind = () => {
    const view = viewRef.current;
    if (view) {
      closeSearchPanel(view); // → 占位 panel destroy → onSearchPanelClosed 收 React 态
      view.focus(); // 焦点在 widget 输入框（panel dom 之外），closeSearchPanel 不会代还
    } else {
      setFindOpen(false);
    }
  };

  const onFindInputChange = (e) => {
    const v = e.target.value;
    setFindText(v);
    const q = commitSearchQuery({ search: v });
    const view = viewRef.current;
    if (view && q && q.valid) {
      // VS Code 式即输即跳。先把选区收拢到起点：findNext 从选区尾开始，否则加长搜索词
      // （con → conc）会跳过原位命中直奔下一处。
      const sel = view.state.selection.main;
      if (!sel.empty) view.dispatch({ selection: { anchor: sel.from } });
      findNext(view);
    }
  };
  const onFindInputKeyDown = (e) => {
    const view = viewRef.current;
    if (e.key === "Enter") {
      e.preventDefault();
      if (view) (e.shiftKey ? findPrevious : findNext)(view);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    } else if ((e.metaKey || e.ctrlKey) && (e.key === "f" || e.key === "F")) {
      e.preventDefault();
      e.currentTarget.select();
    }
  };
  const onReplaceInputChange = (e) => {
    const v = e.target.value;
    setReplaceText(v);
    commitSearchQuery({ replace: v });
  };
  const onReplaceInputKeyDown = (e) => {
    const view = viewRef.current;
    if (e.key === "Enter") {
      e.preventDefault();
      if (view) replaceNext(view);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeFind();
    }
  };

  /* ───────────────────────── CodeMirror 生命周期 ───────────────────────── */

  const buildState = (content) =>
    EditorState.create({
      doc: content,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightSpecialChars(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        // 有选区时给 .cm-content 挂 class；配 cmBaseTheme 里的规则把 .cm-activeLine 底色置透明——
        // 即「仅光标（空选区）态显示行高亮，选区态隐藏视觉」，highlightActiveLine 的内部 tracking 不动。
        EditorView.contentAttributes.compute(["selection"], (st) =>
          st.selection.main.empty ? {} : { class: "cm-hide-active-line" },
        ),
        langCompRef.current.of(languageExtFor(fileName) || []),
        themeCompRef.current.of(pickCocoderTheme(themeModeRef.current, dark)),
        wrapCompRef.current.of(wrapRef.current ? [EditorView.lineWrapping] : []),
        editableCompRef.current.of(offlineRef.current ? OFFLINE_EDIT_LOCK : []),
        // 文件内搜索（Cmd/Ctrl+F 查找 + 替换 + Cmd+D 选中下一个同词）：UI 为自绘悬浮 widget，
        // panel 系统只挂一个隐藏占位当「搜索态」开关（命中高亮/Esc 关闭/findNext 兜底均以其为准），
        // mount/destroy 桥回 React。.cm-panels-top 在 cocoder-desktop.css 里整体隐藏。
        search({
          top: true,
          literal: true,
          createPanel: () => {
            const dom = document.createElement("div");
            dom.style.display = "none";
            return {
              dom,
              top: true,
              mount: () => handlersRef.current.onSearchPanelOpened?.(),
              destroy: () => handlersRef.current.onSearchPanelClosed?.(),
            };
          },
        }),
        highlightSelectionMatches(),
        cmSearchPhrases,
        keymap.of([
          { key: "Mod-s", preventDefault: true, run: () => (handlersRef.current.saveNow?.(), true) },
          { key: "Mod-l", preventDefault: true, run: () => (handlersRef.current.insertSelectionRef?.(), true) },
          // 先于 searchKeymap 接管 Mod-F：openSearchPanel 对无 [main-field] 的自绘 panel 只会开态不聚焦
          { key: "Mod-f", preventDefault: true, run: () => (handlersRef.current.openFind?.(), true) },
          indentWithTab,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) handlersRef.current.onDocChanged?.();
          handlersRef.current.onSearchUpdate?.(u);
        }),
        revealField,
        cmBaseTheme,
      ],
    });

  const applyRemoteDoc = (view, content) => {
    applyingRemoteRef.current = true;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: content },
      selection: { anchor: 0 },
      scrollIntoView: false,
      effects: langCompRef.current.reconfigure(languageExtFor(fileName) || []),
    });
    applyingRemoteRef.current = false;
  };

  // 执行一次 reveal：滚到目标行居中 + 整行高亮脉冲（1.2s 后清）。仅当视图里装的正是目标文件时才跑（防串台）。
  const runReveal = () => {
    const rt = pendingRevealRef.current;
    const view = viewRef.current;
    if (!rt || !view) return;
    if (rt.fileKey && loadedFileKeyRef.current !== rt.fileKey) return; // 内容尚未是目标文件（还在加载）
    const doc = view.state.doc;
    const ls = Math.max(1, Math.min(Number(rt.lineStart) || 1, doc.lines));
    const le = Math.max(ls, Math.min(Number(rt.lineEnd) || ls, doc.lines));
    const from = doc.line(ls).from;
    const to = doc.line(le).to;
    view.dispatch({
      // 选中目标行段（anchor 在段首、head 在段尾）：高亮脉冲的同时那段代码也被 CM6 选中。
      selection: { anchor: from, head: to },
      effects: [EditorView.scrollIntoView(from, { y: "center" }), setRevealEffect.of({ fromLine: ls, toLine: le })],
    });
    pendingRevealRef.current = null;
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(() => {
      if (viewRef.current) viewRef.current.dispatch({ effects: clearRevealEffect.of(null) });
    }, 1200);
  };

  // 内容就位 → 建/更 CodeMirror。editor 模式：首次建视图、后续 dispatch 换文（不销毁重建）。readonly：销毁视图。
  useEffect(() => {
    if (state.status !== "ok") return; // loading/idle/error：保留既有视图，切文件不闪
    // 非 editor（只读虚拟滚动 / 媒体 / 二进制）一律销毁 CM 视图：媒体分支根本没有 host 节点可挂，
    // 留着上一个文件的实例会让 keep-alive 池里的旧文档跟着媒体 tab 一起活着。
    if (mode !== "editor") {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
      loadedFileKeyRef.current = "";
      return;
    }
    const host = hostRef.current;
    if (!host) return;
    if (!viewRef.current) {
      viewRef.current = new EditorView({ parent: host, state: buildState(state.content) });
    } else if (viewRef.current.state.doc.toString() !== state.content) {
      applyRemoteDoc(viewRef.current, state.content);
    }
    loadedFileKeyRef.current = file ? `${file.deviceId}:${file.path}` : "";
    refreshBaseline();
    runReveal(); // 文件刚加载完 → 若有待执行的 reveal（点引用打开新文件的情形），此刻兑现
  }, [state, mode]); // eslint-disable-line react-hooks/exhaustive-deps

  // 收到新的 reveal 目标（nonce 变）：暂存并尝试立即执行（目标文件已经打开且加载好的情形）。
  useEffect(() => {
    if (!revealTarget) return;
    pendingRevealRef.current = revealTarget;
    runReveal();
  }, [revealTarget?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // 执行端离线态切换：
  //  · 进离线 → 给 CM 装 OFFLINE_EDIT_LOCK（锁编辑 + 只读），内容留在内存不动；
  //  · 回在线 → 解锁；有未落盘的脏改动就补一次保存（flush），否则重读一遍拉最新
  //    （离线期文件可能被外部改过；读失败态的 tab 也借此自动恢复）。
  const prevOfflineRef = useRef(offline);
  useEffect(() => {
    const was = prevOfflineRef.current;
    prevOfflineRef.current = offline;
    if (viewRef.current) {
      viewRef.current.dispatch({ effects: editableCompRef.current.reconfigure(offline ? OFFLINE_EDIT_LOCK : []) });
    }
    if (was === offline) return; // 首挂：仅同步锁态，不触发保存/重读
    if (!offline) {
      if (dirtyRef.current) scheduleSave();
      else load();
    }
  }, [offline]); // eslint-disable-line react-hooks/exhaustive-deps

  // 主题切换：仅 reconfigure theme compartment，不重建。
  useEffect(() => {
    const el = document.documentElement;
    if (typeof MutationObserver === "undefined") return undefined;
    const obs = new MutationObserver(() => setDark(isDarkTheme()));
    obs.observe(el, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  useEffect(() => {
    if (viewRef.current) viewRef.current.dispatch({ effects: themeCompRef.current.reconfigure(pickCocoderTheme(themeMode, dark)) });
  }, [dark, themeMode]);
  useEffect(() => {
    if (viewRef.current) viewRef.current.dispatch({ effects: wrapCompRef.current.reconfigure(wordWrap ? [EditorView.lineWrapping] : []) });
  }, [wordWrap]);

  // keep-alive 池里从隐藏切回可见：CodeMirror 在 display:none 期间量不到行高/视口，切回补一次
  // requestMeasure 让它重排（否则出现空白/错位需滚动才刷新）。只读虚拟滚动的 viewportH 由 scrollRef
  // 上的 ResizeObserver 在 display:none→block 时自动重量，无需在此另处理。
  useEffect(() => {
    if (hidden) return undefined;
    const raf = requestAnimationFrame(() => {
      viewRef.current?.requestMeasure?.();
    });
    return () => cancelAnimationFrame(raf);
  }, [hidden]);

  // 卸载：销毁视图 + 清定时器。
  useEffect(
    () => () => {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (savedFadeRef.current) clearTimeout(savedFadeRef.current);
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
      if (recountRafRef.current) cancelAnimationFrame(recountRafRef.current);
    },
    [],
  );

  /* ───────────────────────── 外部改动轮询 ───────────────────────── */

  useEffect(() => {
    // 隐藏面板（对话常驻但未激活）不轮询：唯一 gating 是 document focus 的话，
    // N 个开着 cocoder 的后台面板会各自按间隔发探测请求。
    if (mode !== "editor" || state.status !== "ok" || !file || !active || offline) return undefined;
    // 探测走 stat（极轻）→ 0.5s；执行端不支持 stat、探测退化为 read_file → 4s。
    const pollMs = executorSupportsStat === false ? POLL_INTERVAL_FALLBACK_MS : POLL_INTERVAL_MS;
    let timer = 0;
    const gated = () =>
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      !dirtyRef.current &&
      !baselinePendingRef.current &&
      saveStatusRef.current !== "saving";
    const tick = () => {
      if (!gated() || !baselineRef.current) return;
      const f = fileRef.current;
      if (!f) return;
      cocoderProbeFile({ session: sessionRef.current, deviceId: f.deviceId, path: f.path })
        .then((p) => {
          const b = baselineRef.current;
          if (!b) return;
          const changed = p.totalBytes !== b.totalBytes || p.totalLines !== b.totalLines || p.headHash !== b.headHash;
          if (!changed) return;
          if (dirtyRef.current) {
            setExtChanged(true); // 本地有未保存改动：只提示，不覆盖
          } else {
            load(); // 非脏态：直接刷新到最新（load 成功后会重置基线）
          }
        })
        .catch(() => {});
    };
    const start = () => {
      if (!timer) timer = setInterval(tick, pollMs);
    };
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = 0;
      }
    };
    const onFocusVis = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) start();
      else stop();
    };
    onFocusVis();
    window.addEventListener("focus", onFocusVis);
    window.addEventListener("blur", onFocusVis);
    document.addEventListener("visibilitychange", onFocusVis);
    return () => {
      stop();
      window.removeEventListener("focus", onFocusVis);
      window.removeEventListener("blur", onFocusVis);
      document.removeEventListener("visibilitychange", onFocusVis);
    };
  }, [mode, state.status, file?.deviceId, file?.path, active, executorSupportsStat, offline]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ───────────────────────── 只读虚拟滚动（fallback）───────────────────────── */

  const scrollRef = useRef(null);
  const rafRef = useRef(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const breadcrumbRef = useRef(null);

  const lines = useMemo(
    () => (state.status === "ok" && mode === "readonly" ? state.content.split("\n") : []),
    [state, mode],
  );

  useEffect(() => {
    const el = breadcrumbRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [file?.deviceId, file?.path]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return undefined;
    const measure = () => setViewportH(el.clientHeight);
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    if (ro) ro.observe(el);
    return () => ro && ro.disconnect();
  }, [state.status, mode]);

  useEffect(() => {
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [file?.deviceId, file?.path]);

  useEffect(() => () => rafRef.current && cancelAnimationFrame(rafRef.current), []);

  const onScroll = () => {
    if (rafRef.current) return;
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

  const truncInfo = useMemo(() => {
    if (state.status !== "ok" || !state.truncated) return null;
    let bytes = 0;
    try {
      bytes = typeof Blob !== "undefined" ? new Blob([state.content || ""]).size : (state.content || "").length;
    } catch {
      bytes = (state.content || "").length;
    }
    return { lineCount: (state.content || "").split("\n").length, kb: Math.max(1, Math.round(bytes / 1024)) };
  }, [state]);

  /* ───────────────────────── 渲染 ───────────────────────── */

  if (!file) {
    return (
      <div className="cocoder-view cocoder-view--empty">
        <FileText size={28} aria-hidden />
        <p>从左侧文件树点击一个文件查看内容</p>
      </div>
    );
  }

  const showEditorHost = state.status !== "idle" && state.status !== "error" && mode === "editor";

  return (
    <div className={`cocoder-view${hidden ? " cocoder-view--hidden" : ""}${offline ? " cocoder-view--offline" : ""}`}>
      <div className="cocoder-view-header">
        {(() => {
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

        <span className="cocoder-view-toolbar">
          {/* 媒体/二进制模式：配色·换行·保存指示器都无意义，换成尺寸信息 + 图片缩放控件。 */}
          {mode === "media" || mode === "binary" ? (
            <>
              {Number.isFinite(mediaBytes) ? (
                <span className="cocoder-view-mediainfo" title={`${mediaBytes} 字节`}>
                  {formatBytes(mediaBytes)}
                </span>
              ) : null}
              {mode === "media" && kind === "image" && media.status === "ok" ? (
                <UsageHoverTooltip
                  content="全屏预览（也可点击图片）"
                  placement="below"
                  align="end"
                  showDelayMs={120}
                >
                  <button
                    type="button"
                    className="cocoder-view-reload"
                    aria-label="全屏预览"
                    onClick={() => setFullscreen(true)}
                  >
                    <Maximize2 size={13} aria-hidden />
                  </button>
                </UsageHoverTooltip>
              ) : null}
              {/* 媒体信息：只对图片/视频有意义（pdf 由阅读器自带信息，binary 没有可读元数据）。 */}
              {mode === "media" && (kind === "image" || kind === "video") && media.status === "ok" ? (
                <UsageHoverTooltip
                  content={infoOpen ? "收起媒体信息（设置会记住）" : "查看媒体信息 · 尺寸/编码/帧率等（设置会记住）"}
                  placement="below"
                  align="end"
                  showDelayMs={120}
                >
                  <button
                    type="button"
                    className={`cocoder-view-reload${infoOpen ? " cocoder-view-reload--active" : ""}`}
                    aria-label="媒体信息"
                    aria-pressed={infoOpen}
                    onClick={() => setInfoOpen(!infoOpen)}
                  >
                    <Info size={13} aria-hidden />
                  </button>
                </UsageHoverTooltip>
              ) : null}
              {/* 下载到本机：图片/视频/PDF 都有意义（二进制态没有预览 URL，拿不到可下载的东西）。 */}
              {mode === "media" && media.status === "ok" ? (
                <UsageHoverTooltip content="下载到本地" placement="below" align="end" showDelayMs={120}>
                  <button type="button" className="cocoder-view-reload" aria-label="下载到本地" onClick={downloadMedia}>
                    <Download size={13} aria-hidden />
                  </button>
                </UsageHoverTooltip>
              ) : null}
              <UsageHoverTooltip content="重新读取（丢弃已缓存的预览）" placement="below" align="end" showDelayMs={120}>
                <button type="button" className="cocoder-view-reload" aria-label="重新读取" onClick={reloadMedia}>
                  <RefreshCw size={13} aria-hidden />
                </button>
              </UsageHoverTooltip>
            </>
          ) : (
          <>
          {kind === "svg" ? (
            <UsageHoverTooltip
              content={svgPreview ? "正在预览渲染结果，点击回到源码编辑" : "正在编辑源码，点击预览渲染结果"}
              placement="below"
              align="end"
              showDelayMs={120}
            >
              <button
                type="button"
                className={`cocoder-view-reload${svgPreview ? " cocoder-view-reload--active" : ""}`}
                aria-label="切换 SVG 预览"
                aria-pressed={svgPreview}
                onClick={() => setSvgPreview((v) => !v)}
              >
                {svgPreview ? <Code2 size={13} aria-hidden /> : <Eye size={13} aria-hidden />}
              </button>
            </UsageHoverTooltip>
          ) : null}

          <UsageHoverTooltip
            content={themeMode === "gray" ? "纯灰阶配色，点击切换到 VS Code 彩色" : "VS Code 彩色配色，点击切换到纯灰阶"}
            placement="below"
            align="end"
            showDelayMs={120}
          >
            <button type="button" className="cocoder-view-reload" aria-label="切换配色" onClick={() => setThemeMode((m) => { const n = m === "modern" ? "gray" : "modern"; try { window.localSettings?.set?.("cocoder.themeMode", n); } catch {} return n; })}>
              <Palette size={13} aria-hidden />
            </button>
          </UsageHoverTooltip>

          <UsageHoverTooltip
            content={wordWrap ? "自动换行中，点击关闭" : "已关闭自动换行，点击开启"}
            placement="below"
            align="end"
            showDelayMs={120}
          >
            <button type="button" className="cocoder-view-reload" aria-label="切换自动换行" onClick={() => setWordWrap((w) => { const n = !w; try { window.localSettings?.set?.("cocoder.wordWrap", n); } catch {} return n; })}>
              {wordWrap ? <WrapText size={13} aria-hidden /> : <AlignLeft size={13} aria-hidden />}
            </button>
          </UsageHoverTooltip>

          {safeMode ? (
            <UsageHoverTooltip
              content="保护模式已开启 · 自动保存已关闭 · 按 Cmd/Ctrl+S 手动保存"
              placement="below"
              align="end"
              showDelayMs={120}
            >
              <span className="cocoder-view-reload cocoder-view-reload--active" aria-label="保护模式已开启">
                <ShieldCheck size={13} aria-hidden />
              </span>
            </UsageHoverTooltip>
          ) : null}

          <SaveIndicator status={saveStatus} readonly={mode === "readonly"} offline={offline} onRetry={doSave} />
          {/* 支持 stat（新版执行端，0.5s 自动同步）→ 按钮 invis 占位防抖动；不支持（4s 轮询）→ 显示+提示；探测中(null)→ 显示不带提示 */}
          {executorSupportsStat === true ? null : executorSupportsStat === false ? (
            <UsageHoverTooltip
              content="每 4 秒自动检查更新，点击可立即手动刷新。升级执行端到最新版即可开启 0.5 秒自动文件同步。"
              placement="below"
              align="end"
              showDelayMs={120}
            >
              <button type="button" className="cocoder-view-reload" aria-label="重新读取" onClick={load}>
                <RefreshCw size={13} aria-hidden />
              </button>
            </UsageHoverTooltip>
          ) : (
            <button type="button" className="cocoder-view-reload" title="重新读取" aria-label="重新读取" onClick={load}>
              <RefreshCw size={13} aria-hidden />
            </button>
          )}
          </>
          )}
        </span>
      </div>

      {offline ? (
        <div className="cocoder-view-offline" role="status" aria-live="polite">
          <WifiOff size={28} aria-hidden />
          <span>执行端离线</span>
          <span style={{ fontSize: 11, opacity: 0.55 }}>恢复连接后将自动回到之前的编辑状态</span>
        </div>
      ) : extChanged ? (
        <div className="cocoder-view-extbanner" role="status">
          <AlertTriangle size={13} aria-hidden />
          <span>文件已被外部修改，保存将覆盖外部改动。</span>
          <button type="button" onClick={load}>放弃本地改动并刷新</button>
        </div>
      ) : null}

      {/* 下载只在**失败**时出声：成功了保存位置是用户自己在系统对话框里选的，没什么可通知。 */}
      {downloadError ? (
        <div className="cocoder-view-extbanner" role="alert">
          <AlertTriangle size={13} aria-hidden />
          <span>下载失败：{downloadError}</span>
        </div>
      ) : null}

      <div
        className={`cocoder-view-body${mode === "readonly" || mode === "media" || mode === "binary" ? "" : " cocoder-view-body--editor"}${mode === "media" || mode === "binary" ? " cocoder-view-body--media" : ""}${kind === "svg" && svgPreview ? " cocoder-view-body--svgpreview" : ""}`}
        ref={scrollRef}
        onScroll={state.status === "ok" && mode === "readonly" ? onScroll : undefined}
      >
        {/* 离线且内容尚未就位（离线时打开 / 上次读失败）：出示柔和的离线占位，压掉刺眼的「读取失败」硬报错，
            恢复连接后 offline effect 会自动重读补上。已有内容（status ok）则保留内容、仅整体置灰。 */}
        {offline && state.status !== "ok" ? (
          <div className="cocoder-view-hint cocoder-view-hint--offline"><WifiOff size={16} aria-hidden /> 执行端已离线，暂时无法读取</div>
        ) : state.status === "loading" ? (
          <div className="cocoder-view-hint"><Loader2 size={16} className="cocoder-add-spin" aria-hidden /> 读取中…</div>
        ) : state.status === "error" ? (
          <div className="cocoder-view-hint cocoder-view-hint--error">读取失败：{state.error}</div>
        ) : null}

        {/* ── 二进制：不读内容、不可编辑，出一张信息卡（对齐 VS Code 的「无法显示二进制文件」）── */}
        {mode === "binary" && state.status === "ok" ? (
          <div className="cocoder-media-notice">
            <FileQuestion size={40} aria-hidden />
            <div className="cocoder-media-notice__title">{fileName}</div>
            <div className="cocoder-media-notice__sub">
              二进制文件，无法以文本显示{Number.isFinite(mediaBytes) ? ` · ${formatBytes(mediaBytes)}` : ""}
            </div>
          </div>
        ) : null}

        {/* ── 媒体：图片 / 视频 / PDF 内联渲染（VS Code 式，就在编辑区里，不弹窗）── */}
        {mode === "media" && state.status === "ok" ? (
          sizeTier === "toolarge" ? (
            <div className="cocoder-media-notice">
              <FileQuestion size={40} aria-hidden />
              <div className="cocoder-media-notice__title">{fileName}</div>
              <div className="cocoder-media-notice__sub">
                文件过大（{formatBytes(mediaBytes)}），不提供内联预览
              </div>
            </div>
          ) : media.status === "upgrade" ? (
            <div className="cocoder-media-notice">
              <ArrowUpCircle size={40} aria-hidden />
              <div className="cocoder-media-notice__title">该执行端还不支持文件预览</div>
              <div className="cocoder-media-notice__sub">
                升级执行端（{deviceName || file.deviceId}）到最新版即可在这里直接查看图片和视频。
              </div>
            </div>
          ) : media.status === "error" ? (
            <div className="cocoder-media-notice cocoder-media-notice--error">
              <AlertTriangle size={40} aria-hidden />
              <div className="cocoder-media-notice__title">预览失败</div>
              <div className="cocoder-media-notice__sub">{media.error}</div>
              <button type="button" className="cocoder-media-btn" onClick={reloadMedia}>重试</button>
            </div>
          ) : media.status === "loading" ? (
            <div className="cocoder-view-hint">
              <Loader2 size={16} className="cocoder-add-spin" aria-hidden />{" "}
              正在准备预览{Number.isFinite(mediaBytes) ? `（${formatBytes(mediaBytes)}）` : ""}…
            </div>
          ) : media.status !== "ok" ? (
            // idle：要么在等激活（后台 tab 不预取），要么是中等大小等用户点一下
            sizeTier === "manual" ? (
              <div className="cocoder-media-notice">
                <Play size={40} aria-hidden />
                <div className="cocoder-media-notice__title">{fileName}</div>
                <div className="cocoder-media-notice__sub">
                  {formatBytes(mediaBytes)} · 较大文件不自动加载
                </div>
                <button type="button" className="cocoder-media-btn" onClick={() => setManualLoad(true)}>
                  加载预览
                </button>
              </div>
            ) : (
              <div className="cocoder-view-hint">
                <Loader2 size={16} className="cocoder-add-spin" aria-hidden /> 准备中…
              </div>
            )
          ) : kind === "image" ? (
            <div className="cocoder-media-shell">
            <div className="cocoder-media-stage">
              {/* 内联态只负责「一眼看清是什么」：适应窗口显示，细看走全屏。
                  单击即进全屏——光标已经是 zoom-in（放大镜），只认双击会让「变成放大镜却点不动」。
                  双击一并保留（兼容文档内嵌图片的习惯）：双击时 onClick 先触发一次，
                  setFullscreen(true) 幂等，重复调用无副作用，不需要防抖。 */}
              <img
                className="cocoder-media-img"
                src={media.url}
                alt={fileName}
                title="点击全屏预览"
                onClick={() => setFullscreen(true)}
                onDoubleClick={() => setFullscreen(true)}
                /* 自然尺寸：浏览器加载完就知道，零成本。命中缓存时 load 可能早于 React 绑好
                   onLoad（同一 URL 已在别处载入过），所以 ref 回调里也补测一次。 */
                ref={(el) => {
                  if (el && el.complete && el.naturalWidth > 0) {
                    setNatural((prev) =>
                      prev && prev.width === el.naturalWidth ? prev : { width: el.naturalWidth, height: el.naturalHeight },
                    );
                  }
                }}
                onLoad={(e) =>
                  setNatural({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })
                }
                draggable={false}
              />
            </div>
            <MediaInfoPanel open={infoOpen} rows={infoRows} probe={probe} />
            </div>
          ) : kind === "video" ? (
            <div className="cocoder-media-shell">
            <div className="cocoder-media-stage">
              {videoError ? (
                <div className="cocoder-media-notice">
                  <AlertTriangle size={40} aria-hidden />
                  <div className="cocoder-media-notice__title">这个视频的编码浏览器放不了</div>
                  <div className="cocoder-media-notice__sub">
                    常见于 HEVC/H.265、ProRes 等（容器是 .mp4/.mov 也可能）。文件本身没问题。
                  </div>
                </div>
              ) : (
                <video
                  className="cocoder-media-video"
                  src={media.url}
                  controls
                  preload="metadata"
                  onError={() => setVideoError(true)}
                  /* 视频的自然尺寸与时长在 loadedmetadata 就位（preload="metadata" 已经会拉） */
                  onLoadedMetadata={(e) => {
                    const v = e.currentTarget;
                    setNatural({
                      width: v.videoWidth,
                      height: v.videoHeight,
                      duration: Number.isFinite(v.duration) ? v.duration : undefined,
                    });
                  }}
                  /* 原生控制条的焦点黑洞：点过控制条/退出全屏后 Esc 不再派发到页面，
                     唯一可观察信号是 retarget 到宿主的 focus 事件——在它上面把焦点拉回宿主。 */
                  onFocus={(e) => {
                    const host = e.currentTarget;
                    setTimeout(() => {
                      try {
                        host.focus({ preventScroll: true });
                      } catch {
                        /* noop */
                      }
                    }, 0);
                  }}
                />
              )}
            </div>
            <MediaInfoPanel open={infoOpen} rows={infoRows} probe={probe} />
            </div>
          ) : kind === "pdf" ? (
            <iframe className="cocoder-media-pdf" src={media.url} title={fileName} />
          ) : null
        ) : null}

        {/* ── SVG 预览：本地 blob，零网络 ── */}
        {kind === "svg" && svgPreview && svgUrl ? (
          <div className="cocoder-media-stage cocoder-media-stage--overlay">
            <img className="cocoder-media-img" src={svgUrl} alt={fileName} draggable={false} />
          </div>
        ) : null}

        {showEditorHost ? <div className="cocoder-cm-host" ref={hostRef} /> : null}

        {showEditorHost && findOpen ? (
          <div className="cocoder-find" role="search">
            <button
              type="button"
              className="cocoder-find-expander"
              title={replaceOpen ? "收起替换" : "展开替换"}
              aria-label="切换替换"
              aria-expanded={replaceOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setReplaceOpen((v) => !v)}
            >
              {replaceOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
            </button>
            <div className="cocoder-find-main">
              <div className="cocoder-find-row">
                <div className="cocoder-find-inputwrap">
                  <input
                    ref={findInputRef}
                    className="cocoder-find-input"
                    value={findText}
                    placeholder="查找"
                    spellCheck={false}
                    onChange={onFindInputChange}
                    onKeyDown={onFindInputKeyDown}
                    aria-label="查找"
                  />
                  <button
                    type="button"
                    className={`cocoder-find-ibtn${caseSensitive ? " is-active" : ""}`}
                    title="区分大小写"
                    aria-label="区分大小写"
                    aria-pressed={caseSensitive}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const n = !caseSensitive;
                      setCaseSensitive(n);
                      commitSearchQuery({ caseSensitive: n });
                    }}
                  >
                    <CaseSensitive size={16} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className={`cocoder-find-ibtn${regexFlag ? " is-active" : ""}`}
                    title="正则表达式"
                    aria-label="正则表达式"
                    aria-pressed={regexFlag}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      const n = !regexFlag;
                      setRegexFlag(n);
                      commitSearchQuery({ regexp: n });
                    }}
                  >
                    <Regex size={16} aria-hidden />
                  </button>
                </div>
                <span className={`cocoder-find-count${matchInfo && matchInfo.total === 0 ? " is-none" : ""}`} aria-live="polite">
                  {matchInfo
                    ? matchInfo.total === 0
                      ? "无结果"
                      : `${Math.min(Math.max(1, matchInfo.current), matchInfo.total)}/${matchInfo.total}${matchInfo.overflow ? "+" : ""}`
                    : ""}
                </span>
                <button
                  type="button"
                  className="cocoder-find-btn"
                  title="上一个匹配 (Shift+Enter)"
                  aria-label="上一个匹配"
                  disabled={!matchInfo || !matchInfo.total}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => viewRef.current && findPrevious(viewRef.current)}
                >
                  <ChevronUp size={14} aria-hidden />
                </button>
                <button
                  type="button"
                  className="cocoder-find-btn"
                  title="下一个匹配 (Enter)"
                  aria-label="下一个匹配"
                  disabled={!matchInfo || !matchInfo.total}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => viewRef.current && findNext(viewRef.current)}
                >
                  <ChevronDown size={14} aria-hidden />
                </button>
                <button
                  type="button"
                  className="cocoder-find-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭搜索"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={closeFind}
                >
                  <X size={14} aria-hidden />
                </button>
              </div>
              {replaceOpen ? (
                <div className="cocoder-find-row">
                  <div className="cocoder-find-inputwrap">
                    <input
                      className="cocoder-find-input"
                      value={replaceText}
                      placeholder="替换"
                      spellCheck={false}
                      onChange={onReplaceInputChange}
                      onKeyDown={onReplaceInputKeyDown}
                      aria-label="替换"
                    />
                  </div>
                  <button
                    type="button"
                    className="cocoder-find-btn"
                    data-tooltip="替换 (Enter)"
                    aria-label="替换"
                    disabled={!matchInfo || !matchInfo.total}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => viewRef.current && replaceNext(viewRef.current)}
                  >
                    <Replace size={14} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="cocoder-find-btn"
                    data-tooltip="全部替换"
                    aria-label="全部替换"
                    disabled={!matchInfo || !matchInfo.total}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => viewRef.current && replaceAll(viewRef.current)}
                  >
                    <ReplaceAll size={14} aria-hidden />
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {state.status === "ok" && mode === "readonly" ? (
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
          <span>文件过大，只读预览前 {truncInfo.lineCount.toLocaleString()} 行（约 {truncInfo.kb.toLocaleString()} KB）</span>
        </div>
      ) : null}

      {/* 全屏图片预览：Portal 到 body（自理 Esc / 点遮罩关闭 / 滚轮缩放 / 拖拽平移）。
          只喂当前这一张——喂「同目录所有图片」虽能左右切图，但每张都要各触发一次 COS 上传，
          代价远大于收益。单图时组件自动隐掉左右箭头。
          条件里带 media.url：隐藏的 keep-alive 实例（hidden）不该把遮罩挂到全局。 */}
      {fullscreen && kind === "image" && media.status === "ok" && media.url && !hidden ? (
        <PaperImagePreview
          images={[{ src: media.url, alt: fileName, title: fileName }]}
          initialIndex={0}
          onClose={() => setFullscreen(false)}
          topOffset={detectPreviewTopOffset()}
        />
      ) : null}
    </div>
  );
}

/**
 * 媒体信息面板：紧贴预览下方展开的键值表（顶栏 Info 按钮 toggle）。
 * rows 里前端即时可得的字段（格式/尺寸/大小/时长）一打开就在；ffprobe 补的深层字段
 * （编码/帧率/像素格式/码率/容器）随探测返回逐步填进来，所以 loading 只是行尾的一个细提示，
 * 不遮挡已有内容。
 */
function MediaInfoPanel({ open, rows, probe }) {
  if (!open) return null;
  return (
    <div className="cocoder-media-info" role="region" aria-label="媒体信息">
      <dl className="cocoder-media-info__grid">
        {rows.map(([k, v]) => (
          <React.Fragment key={k}>
            <dt className="cocoder-media-info__k">{k}</dt>
            <dd className="cocoder-media-info__v">{v}</dd>
          </React.Fragment>
        ))}
      </dl>
      {probe.status === "loading" ? (
        <div className="cocoder-media-info__note">
          <Loader2 size={11} className="cocoder-add-spin" aria-hidden /> 正在读取编码信息…
        </div>
      ) : probe.status === "error" ? (
        <div className="cocoder-media-info__note cocoder-media-info__note--err">
          编码信息读取失败：{probe.error}
        </div>
      ) : null}
    </div>
  );
}

/** 保存状态指示器：无改动不显示 / ● 已修改 / ⟳ 保存中 / ✓ 已保存 / ✗ 保存失败（可点重试）。 */
function SaveIndicator({ status, readonly, offline, onRetry }) {
  // 离线优先于其它态：编辑已锁、写盘暂停，指示器直说「离线」而非「只读/已修改」。
  if (offline) return <span className="cocoder-save-indi cocoder-save-indi--offline" title="执行端离线，暂为只读"><WifiOff size={11} aria-hidden /> 离线</span>;
  if (readonly) return <span className="cocoder-save-indi cocoder-save-indi--ro" title="文件过大，只读预览">只读</span>;
  if (status === "dirty") {
    return (
      <span className="cocoder-save-indi cocoder-save-indi--dirty" title="有未保存改动">
        <Circle size={8} fill="currentColor" strokeWidth={0} aria-hidden /> 已修改
      </span>
    );
  }
  if (status === "saving") {
    return (
      <span className="cocoder-save-indi cocoder-save-indi--saving" title="保存中">
        <Loader2 size={12} className="cocoder-add-spin" aria-hidden /> 保存中
      </span>
    );
  }
  if (status === "saved") {
    return (
      <span className="cocoder-save-indi cocoder-save-indi--saved" title="已保存">
        <Check size={12} aria-hidden /> 已保存
      </span>
    );
  }
  if (status === "error") {
    return (
      <button type="button" className="cocoder-save-indi cocoder-save-indi--error" title="保存失败，点击重试" onClick={onRetry}>
        <X size={12} aria-hidden /> 保存失败
      </button>
    );
  }
  return null;
}
