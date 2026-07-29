/**
 * git 命令输出 → git-util-ui-core 数据形状的纯解析函数。
 * 逐一移植自 VSCodeGitUtil extension.ts（loadCommits / loadRefsForGraph / loadLocalChanges 等），
 * 形状字段与 core 契约（README）严格对齐；改动解析规则前先对照参考实现。
 */

import { FIELD_SEP } from "./gitBatch.js";

/** commits：log --all --format=%H<US>%P<US>%h<US>%an<US>%ad<US>%s 的输出 + onCurrentBranch sha 集合。 */
export function parseCommits(logOut, headShaSet) {
  const text = String(logOut || "").trim();
  if (!text) return [];
  return text.split("\n").map((line) => {
    const parts = line.split(FIELD_SEP);
    const sha = parts[0] || "";
    const parentStr = (parts[1] || "").trim();
    const shortSha = parts[2] || sha.slice(0, 7);
    const author = parts[3] || "";
    const date = parts[4] || "";
    const message = parts.slice(5).join(FIELD_SEP) || "(no message)";
    const parentShas = parentStr ? parentStr.split(/\s+/).filter(Boolean) : [];
    return {
      sha,
      shortSha,
      author,
      date,
      message,
      authorLine: `${author} <->`,
      committerLine: `${author} <->`,
      refs: "—",
      parents: parentShas.length ? parentShas.map((p) => p.slice(0, 7)).join(", ") : "—",
      parentShas,
      files: [],
      onCurrentBranch: headShaSet ? headShaSet.has(sha.toLowerCase()) : false,
    };
  });
}

/** onCurrentBranch 集合：comm -12 输出（窗口内且在 HEAD 祖先链上的 sha，每行一个）。 */
export function parseShaSet(out) {
  const set = new Set();
  String(out || "")
    .split(/\r?\n/)
    .forEach((s) => {
      const t = s.trim().toLowerCase();
      if (/^[0-9a-f]{40}$/.test(t)) set.add(t);
    });
  return set;
}

/** `git branch` 输出 → { branches, currentBranch }。 */
export function parseBranches(out) {
  const text = String(out || "").trim();
  if (!text) return { branches: [], currentBranch: "main" };
  const branches = [];
  let currentBranch = "";
  for (const line of text.split("\n")) {
    const name = line.replace(/^\*\s*/, "").trim();
    if (!name) continue;
    branches.push(name);
    if (line.startsWith("*")) currentBranch = name;
  }
  if (!currentBranch && branches.length > 0) currentBranch = branches[0];
  return { branches, currentBranch: currentBranch || "main" };
}

export function parseLines(out) {
  const text = String(out || "").trim();
  return text ? text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
}

/** tags：refname:short 列表，按名称降序（数值感知，新版本在前）。 */
export function parseTags(out) {
  return parseLines(out).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/** `git submodule status` → [{ path, name }]；行格式 " [±]<sha> <path> [(describe)]"。 */
export function parseSubmodules(out) {
  const text = String(out || "").trim();
  if (!text) return [];
  return text.split("\n").map((line) => {
    const trimmed = line.trim();
    const match = trimmed.match(/^.[0-9a-f]+\s+(.+?)(?:\s*\(|$)/);
    const path = (match ? match[1].trim() : trimmed) || trimmed;
    const name = path.split("/").pop() || path;
    return { path, name };
  });
}

const REFS_DELIM = "|||";

/** refsForGraph：四段 for-each-ref/rev-parse/symbolic-ref 输出的合成（与参考实现同构）。 */
export function parseRefsForGraph({ headsRemotesOut, tagsOut, headOut, symRefOut, upstreamOut }) {
  const refsBySha = {};
  for (const line of parseLines(headsRemotesOut)) {
    const parts = line.split(REFS_DELIM);
    if (parts.length < 3) continue;
    const sha = (parts[0] || "").trim().toLowerCase();
    const shortName = (parts[1] || "").trim();
    const refname = (parts[2] || "").trim();
    if (!sha) continue;
    if (!refsBySha[sha]) refsBySha[sha] = { local: [], remote: [], tags: [] };
    if (refname.startsWith("refs/heads/")) refsBySha[sha].local.push(shortName);
    else if (refname.startsWith("refs/remotes/")) refsBySha[sha].remote.push(shortName);
  }
  for (const line of parseLines(tagsOut)) {
    const parts = line.split(REFS_DELIM);
    if (parts.length < 2) continue;
    const tagName = (parts[0] || "").trim();
    const peeled = (parts[1] || "").trim().toLowerCase();
    const raw = (parts[2] || "").trim().toLowerCase();
    const sha = peeled || raw;
    if (!sha || !tagName) continue;
    if (!refsBySha[sha]) refsBySha[sha] = { local: [], remote: [], tags: [] };
    refsBySha[sha].tags.push(tagName);
  }
  const headSha = String(headOut || "").trim();
  let headRef = null;
  const m = String(symRefOut || "").trim().match(/refs\/heads\/(.+)/);
  if (m) headRef = m[1].trim();
  if (Object.keys(refsBySha).length === 0 && headSha && headRef) {
    refsBySha[headSha.toLowerCase()] = { local: [headRef], remote: [], tags: [] };
  }
  const branchUpstream = {};
  for (const line of parseLines(upstreamOut)) {
    const parts = line.split(REFS_DELIM);
    if (parts.length >= 2 && parts[1]) branchUpstream[(parts[0] || "").trim()] = parts[1].trim();
  }
  return { refsBySha, headSha, headRef, branchUpstream };
}

/* ── local changes（status --porcelain 解析，口径逐字对齐参考实现）── */

const UNSTAGED_CODES = "MACDRU?";

function isFirstColumnStaged(c) {
  if (!c || c.length !== 1) return false;
  const code = c.charCodeAt(0);
  return code === 77 || code === 65 || code === 67 || code === 68 || code === 82 || code === 85; // M A C D R U
}

/** `status --porcelain -u` → { unstaged, staged }（每项 { path, status }）。 */
export function parseLocalChanges(out) {
  const unstaged = [];
  const staged = [];
  let text = String(out || "").trimEnd();
  if (!text.trim()) return { unstaged, staged };
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const SPACE = 0x20;
  for (const line of text.split(/\r?\n/)) {
    const raw = line.replace(/\r$/, "");
    if (raw.length < 4 || raw.startsWith("##")) continue;
    const firstColCode = raw.length > 0 ? raw.charCodeAt(0) : SPACE;
    const firstColIsStaged = firstColCode !== SPACE && isFirstColumnStaged(raw[0]);
    const y = raw.length > 1 && UNSTAGED_CODES.includes(raw[1]) ? (raw[1] === "?" ? "??" : raw[1]) : "";
    const pathPart = raw.slice(2).trim();
    const isRenameOrCopy = raw[0] === "R" || raw[0] === "C" || y === "R" || y === "C";
    const path = (isRenameOrCopy ? pathPart.split(/\s+/).pop() || pathPart : pathPart).trim();
    if (!path) continue;
    const statusStaged = firstColIsStaged ? (raw[0] === "R" || raw[0] === "C" ? "M" : raw[0]) : "";
    if (y) unstaged.push({ path, status: y });
    if (statusStaged) staged.push({ path, status: statusStaged });
  }
  return { unstaged, staged };
}

/** localChangesCount：status 输出的非空行数（与参考的 status --short -u 行数同口径）。 */
export function countStatusLines(out) {
  const text = String(out || "").trim();
  return text ? text.split("\n").length : 0;
}

/** name-status（diff-tree / diff --cached）输出 → [{ path, status }]（R/C 归并为 M）。 */
export function parseNameStatus(out) {
  const items = [];
  const text = String(out || "").trim();
  if (!text) return items;
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(/\t/);
    if (parts.length < 2) continue;
    const statusRaw = parts[0];
    const filePath = (parts[parts.length - 1] || "").trim();
    if (!filePath) continue;
    // R100/C75 等带相似度分数的形态也归并为 M
    const status = /^[RC]/.test(statusRaw) ? "M" : statusRaw;
    items.push({ path: filePath, status });
  }
  return items;
}

/**
 * `status --porcelain -z` 输出 → 涉及的全部路径（去重保序；R/C 的新旧路径都收）。
 * 文件读取链路可能吞 NUL：没有 \0 时退化按行解析（路径含特殊字符时 git 会加引号，剥掉）。
 */
export function parsePorcelainZPaths(zOutput) {
  const text = String(zOutput || "");
  const paths = [];
  const seen = new Set();
  const push = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      paths.push(p);
    }
  };
  if (text.includes("\0")) {
    let i = 0;
    while (i < text.length) {
      const nul = text.indexOf("\0", i);
      if (nul < 0) break;
      const chunk = text.slice(i, nul);
      i = nul + 1;
      if (chunk.length < 3) continue;
      const xy = chunk.slice(0, 2);
      push(chunk.slice(3));
      if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
        const nul2 = text.indexOf("\0", i);
        if (nul2 < 0) break;
        push(text.slice(i, nul2));
        i = nul2 + 1;
      }
    }
    return paths;
  }
  // NUL 丢失兜底：按行解析（-z 输出本无换行，NUL 被替换成什么都可能——尽力而为）。
  for (const line of text.split(/[\r\n�]+/)) {
    const raw = line.trimEnd();
    if (raw.length < 4) continue;
    let p = raw.slice(3).trim();
    if (p.startsWith('"') && p.endsWith('"')) {
      try {
        p = JSON.parse(p);
      } catch {
        p = p.slice(1, -1);
      }
    }
    push(p);
  }
  return paths;
}

/** `ls-tree HEAD -- <path>` 首行 → 子模块 commit SHA（160000 commit 条目），无则 null。 */
export function parseSubmoduleShaFromLsTree(out) {
  const line = String(out || "").trim().split(/\r?\n/)[0] || "";
  const tab = line.indexOf("\t");
  const head = tab >= 0 ? line.slice(0, tab) : line;
  const m = head.match(/160000\s+commit\s+([0-9a-f]+)/i);
  return m ? m[1] : null;
}

/** `log --format="%H %h %s"` 输出 → [{ sha, shortSha, describe }]。 */
export function parseShaShortSubjectLog(out) {
  const list = [];
  const text = String(out || "").trim();
  if (!text) return list;
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(" ");
    if (parts.length >= 2) {
      const describe = parts.slice(2).join(" ").trim();
      list.push({ sha: parts[0], shortSha: parts[1], describe: describe || undefined });
    }
  }
  return list;
}
