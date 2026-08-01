/**
 * HostBridge 的 Cocoder 实现：宿主环境能力，全部 fire-and-forget。
 * 对应 VSCodeGitUtil vscodeHostBridge.js —— 那边 postMessage 给 extension，
 * 这边直接用 Cocoder 已有能力（openCocoderRef / openCocoderTerminal / clipboard / localSettings）。
 */

const PREF_LAYOUT = "cocoderGit.layoutState";

const readPref = (key, fallback) => {
  try {
    const v = window.localSettings?.get(key, fallback);
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
};
const writePref = (key, value) => {
  try {
    window.localSettings?.set(key, value);
  } catch {
    /* ignore */
  }
};

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
}

async function copyText(value) {
  const text = String(value ?? "");
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // clipboard API 需要焦点/权限；退化到隐藏 textarea + execCommand
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    } catch {
      /* ignore */
    }
  }
}

/* ── 「引用给 AI」正文上限 ─────────────────────────────────────────────────────
 * 引用是 excerpt 模式（content_md 非空 → 整段进模型上下文），一条巨型 diff 能把一轮的预算吃光。
 * 超限时截断并在尾部注明——服务端投影会附「重新获取」提示（local_exec_command 跑对应 git 命令），
 * 模型要完整版自己去取即可，不必把全文塞进这一轮。 */
const REF_DIFF_MAX_CHARS = 12000;
const REF_STAT_MAX_LINES = 80;

/** 截断到 max 字符，尾部加一行说明（附上取全量的 git 命令，模型可直接照抄）。 */
function clipForRef(text, max, hintCmd) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const tail = hintCmd
    ? `\n\n…（已截断，原文 ${s.length} 字符；完整内容请跑 \`${hintCmd}\`）`
    : `\n\n…（已截断，原文 ${s.length} 字符）`;
  return s.slice(0, max) + tail;
}

/** 取路径的 basename（引用标题用，不依赖 node path）。 */
function baseName(p) {
  const parts = String(p || "").split("/");
  return parts[parts.length - 1] || String(p || "");
}

/**
 * 创建绑定到当前 git 视图的 HostBridge。
 * @param {object} opts
 *   getRepoRoot()            → 解析后的仓库根绝对路径（provider._getResolvedRoot）
 *   deviceId | getDeviceId() 执行端 id；给函数形式则每次调用时现取——bridge 身份对「切执行端」
 *                            保持稳定，切 git tab 不重建 bridge、不重挂 <GitApp>
 *   onOpenFileAtLine({deviceId,path,lineStart,lineEnd,preview})   宿主 openCocoderRef
 *   onOpenTerminal(deviceId, cwd)                                 宿主 openCocoderTerminal
 *   onOpenRepo(absPath)      在本视图内切换到子模块仓库
 *   getGitProvider()         → 本实例的 GitProvider（referenceToAi 现取 diff/stat 用）
 *   onInsertRef(ref)         宿主把一条 flops_refs 引用插进 composer（ChatConversationPanel
 *                            的 insertRefIntoComposer）。缺省 = 不提供「引用给 AI」能力
 */
export function createCocoderGitHostBridge(opts) {
  const joinPath = (a, b) => `${String(a).replace(/\/+$/, "")}/${String(b).replace(/^\/+/, "")}`;
  const root = () => String(opts.getRepoRoot?.() || "");
  const deviceId = () => (typeof opts.getDeviceId === "function" ? opts.getDeviceId() : opts.deviceId);
  const provider = () => opts.getGitProvider?.() || null;

  // 布局持久化 debounce：拖拽 onUp 高频触发，合并落一次 localSettings（同 VS Code 版 150ms）
  const saveLayout = debounce((partial) => {
    const cur = readPref(PREF_LAYOUT, null) || {};
    writePref(PREF_LAYOUT, { ...cur, ...(partial || {}) });
  }, 150);

  /* ── 「引用给 AI」──────────────────────────────────────────────────────────
   * core 的右键菜单只发意图（{type, sha, relPath, …}），拼 flops_refs 引用在这里做：现取 diff/stat
   * 作 content_md（excerpt 模式，发送时即带正文，模型不必再跑一趟工具），source 里带齐
   * device_id / repo_path / sha / rel_path，服务端 message_normalize 据此投影出「如何重新获取」
   * 的 local_exec_command 提示。
   * 全程 fire-and-forget：取 diff 失败也照样插一条（content_md 退化成一行说明），绝不抛给 core。
   */
  const nowSec = () => Math.floor(Date.now() / 1000);
  const emitRef = (ref) => {
    try {
      opts.onInsertRef?.(ref);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[CocoderGit] 插入引用失败", e);
    }
  };

  /** 一条提交 → git_commit 引用（正文 = 完整 message + diffstat）。 */
  async function refCommit({ sha, shortSha, subject }) {
    const s = String(sha || "").trim();
    if (!s) return;
    const short = String(shortSha || "").trim() || s.slice(0, 7);
    const repo = root();
    const ov = (await provider()?._getCommitOverview?.(s)) || { message: "", stat: "" };
    const message = (ov.message || String(subject || "")).trim();
    // stat 也可能很长（一次几百文件的大提交）：按行截，尾行注明总数
    const statLines = String(ov.stat || "").split("\n");
    const stat =
      statLines.length > REF_STAT_MAX_LINES
        ? `${statLines.slice(0, REF_STAT_MAX_LINES).join("\n")}\n…（共 ${statLines.length} 行，已截断）`
        : statLines.join("\n");
    const body = [`## 提交 ${short}`, "", message || "（无提交信息）"];
    if (stat.trim()) body.push("", "```", stat.trim(), "```");
    const content = body.join("\n");
    emitRef({
      key: `git_commit:${deviceId()}:${repo}:${s}`,
      kind: "git_commit",
      title: `${short} ${message.split("\n")[0] || ""}`.trim(),
      content_md: content,
      char_count: content.length,
      captured_at: nowSec(),
      source: {
        device_id: deviceId(),
        repo_path: repo,
        repo_name: baseName(repo),
        sha: s,
        short_sha: short,
      },
    });
  }

  /** 提交里的单个文件 → git_commit_file 引用（正文 = 该文件在此提交中的 patch）。 */
  async function refCommitFile({ sha, shortSha, relPath }) {
    const s = String(sha || "").trim();
    const rel = String(relPath || "").trim();
    if (!s || !rel) return;
    const short = String(shortSha || "").trim() || s.slice(0, 7);
    const repo = root();
    const res = await provider()?.getCommitFileDiff?.(s, rel);
    const raw = res && typeof res.content === "string" ? res.content : "";
    const diff = clipForRef(raw, REF_DIFF_MAX_CHARS, `git show ${short} -- ${rel}`);
    const content = diff.trim() ? `\`\`\`diff\n${diff}\n\`\`\`` : "（无法读取该文件在此提交中的差异）";
    emitRef({
      key: `git_commit_file:${deviceId()}:${repo}:${s}:${rel}`,
      kind: "git_commit_file",
      title: `${baseName(rel)} @ ${short}`,
      content_md: content,
      char_count: content.length,
      captured_at: nowSec(),
      source: {
        device_id: deviceId(),
        repo_path: repo,
        repo_name: baseName(repo),
        sha: s,
        short_sha: short,
        rel_path: rel,
      },
    });
  }

  /** 工作区/暂存区里的单个文件 → git_working_file 引用（正文 = git diff [--cached] -- path）。 */
  async function refWorkingFile({ relPath, staged, status }) {
    const rel = String(relPath || "").trim();
    if (!rel) return;
    const isStaged = !!staged;
    const repo = root();
    // status 透传给 provider：未跟踪文件（??）没有 index 版本，provider 会读工作区内容合成「新文件」diff
    const res = await provider()?.getFileDiff?.({ path: rel, staged: isStaged, status });
    const raw = res && typeof res.content === "string" ? res.content : "";
    const cmd = `git diff${isStaged ? " --cached" : ""} -- ${rel}`;
    const diff = clipForRef(raw, REF_DIFF_MAX_CHARS, cmd);
    const content = diff.trim() ? `\`\`\`diff\n${diff}\n\`\`\`` : "（该文件当前无差异内容）";
    emitRef({
      key: `git_working_file:${deviceId()}:${repo}:${isStaged ? "s" : "w"}:${rel}`,
      kind: "git_working_file",
      title: `${baseName(rel)}（${isStaged ? "已暂存" : "工作区"}）`,
      content_md: content,
      char_count: content.length,
      captured_at: nowSec(),
      source: {
        device_id: deviceId(),
        repo_path: repo,
        repo_name: baseName(repo),
        rel_path: rel,
        staged: isStaged,
        ...(status ? { git_status: String(status) } : {}),
      },
    });
  }

  /** core 右键菜单的统一入口。多选（workingFile.files 多项）→ 逐个发一条独立引用（串行，避免
   *  一次点开十几个文件时并发把执行端的 git batch 队列灌满）。 */
  async function referenceToAi(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    try {
      if (p.type === "commit") {
        await refCommit(p);
      } else if (p.type === "commitFile") {
        await refCommitFile(p);
      } else if (p.type === "workingFile") {
        const files = Array.isArray(p.files) ? p.files : [p];
        for (const f of files) await refWorkingFile(f || {});
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn("[CocoderGit] referenceToAi 失败", p?.type, e);
    }
  }

  return {
    copyToClipboard: (value) => {
      void copyText(value);
    },
    copyFilePath: ({ path, mode } = {}) => {
      const rel = String(path || "").trim();
      if (!rel) return;
      void copyText(mode === "absolute" ? joinPath(root(), rel) : rel);
    },
    openFileInEditor: ({ path, line } = {}) => {
      const rel = String(path || "").trim();
      if (!rel || typeof opts.onOpenFileAtLine !== "function") return;
      const ln = Math.max(1, Number(line) || 1);
      opts.onOpenFileAtLine({
        deviceId: deviceId(),
        path: joinPath(root(), rel),
        lineStart: ln,
        lineEnd: ln,
        preview: true,
      });
    },
    openSubmodule: (path) => {
      const rel = String(path || "").trim();
      if (!rel || typeof opts.onOpenRepo !== "function") return;
      opts.onOpenRepo(joinPath(root(), rel));
    },
    openTerminal: () => {
      if (typeof opts.onOpenTerminal !== "function") return;
      opts.onOpenTerminal(deviceId(), root());
    },
    openExtensionSettings: () => {}, // Cocoder 宿主无对应设置页
    saveLayoutState: (partial) => saveLayout(partial),
    // 「引用给 AI」：只在宿主给了 onInsertRef 时才挂上这个方法——core 靠「宿主对象上有没有自有的
    // referenceToAi」决定右键菜单里出不出这一项（见 hostContext.referenceToAiMenuItem），
    // 无脑挂一个空实现会让菜单项出现却点了没反应。
    ...(typeof opts.onInsertRef === "function" ? { referenceToAi: (payload) => void referenceToAi(payload) } : {}),
    // 同步读已持久化的布局（saveLayoutState 的对偶）。core 不消费此方法——它只从
    // 异步 panelData 拿 layoutState；这里供 CocoderGitView 在 mount 时抢先落 DOM，
    // 绕开「等整批 git 命令跑完才恢复布局」的可见延迟。
    getLayoutState: () => readPref(PREF_LAYOUT, null) || {},
  };
}
