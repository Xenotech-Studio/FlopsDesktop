/**
 * Cocoder Git 批量命令传输层：一次 exec_command 在执行端顺序跑 N 条 git 命令，
 * 每条命令的输出各写一个临时文件，退出码经 exec stdout 以 `GUCODE:i:code` 行带回，
 * 然后并行 read_file 把输出读回来。
 *
 * 为什么不用 exec 返回值带输出：执行端把 stdout/stderr 各截尾 12000 字符（[-12000:]），
 * 且 Unix 侧经 `$SHELL -il` + PTY 跑（回显/rc 噪声/CRLF），返回值只适合带极短的结构化行；
 * 文件通道不经 PTY，内容干净。read_file 整文件模式 ≤200KB 完整返回，超出走 head-tail
 * 省略（truncated:true）——单条 git 命令输出超 200KB 的（超大 diff / 深分页 rev-list）
 * 在尾部标注截断，不做分页（行区间模式同样只能触及头部 200KB，分页无意义）。
 *
 * 本文件是 POSIX 执行端（macOS/Linux；脚本对 bash/zsh 双兼容、shlex 可解析）的实现；
 * Windows 执行端见同目录 gitBatchPs.js（同协议、同返回形状的 PowerShell 版），
 * 由调用方（provider）按路径形态二选一。
 */

import { cocoderExecCommand, cocoderReadFilesBatch } from "../../cocoder-ui-core/lib/cocoderFs.js";

/** git log 等结构化输出的字段分隔符：ASCII 0x1F（unit separator）。
 *  不用 %x00：NUL 经 PTY/JSON/文本读取链路易被吞或替换，0x1F 全链路安全且不会出现在提交信息里。 */
export const FIELD_SEP = "\x1f";

/** POSIX 单引号 quoting：无任何展开（含 bash/zsh 交互态的 history `!` 展开），内嵌 ' → '\'' 。 */
export function shq(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

let seq = 0;
function newNonce() {
  seq += 1;
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${seq}`;
}

/**
 * 跑一批 git 命令。cmds 每项：
 *   { args: string[] }            → `git -C <cwd||repoPath> <args...>`（逐 token 单引号，绝对安全）
 *   { args, cwd }                 → 覆盖该条命令的仓库目录（子模块场景）
 *   { ancestry: { logIdx } }      → 取批内第 logIdx 条命令输出（log 窗口）的首字段 sha，与
 *                                   `rev-list HEAD` 求交集，即「窗口内且在 HEAD 祖先链上」的 sha。
 *                                   membership 在执行端全量算（rev-list HEAD 可能几十万行，只回传
 *                                   交集），避开 200KB 读取上限。这条是唯一需要 shell 管道能力的命令，
 *                                   故做成结构化命令而非裸 shell 片段——PowerShell 后端才有等价实现。
 *   { showFirstFile: { sha, filesIdx } } → 取批内第 filesIdx 条命令输出（diff-tree 文件列表）的首行文件名，
 *                                   对它跑 `git show --format= <sha> -- <file>`，输出写本条 i.out。用于把
 *                                   getCommitFiles + 首文件 getCommitFileDiff 两趟 exec 合成一趟。
 * 每条命令统一被 `{ ...; } > "$GUD/i.out" 2>&1` 包裹，互不影响、逐条给退出码。
 *
 * @param {object} p { session, deviceId, repoPath, cmds, signal }
 * @returns {Promise<Array<{ out: string, code: number, truncated: boolean }>>}
 *   code：该条命令退出码；-1 = 未执行到（脚本前置失败）。truncated：输出超 200KB 被省略。
 */
export async function runGitBatch({ session, deviceId, repoPath, cmds, signal }) {
  const list = Array.isArray(cmds) ? cmds : [];
  if (!list.length) return [];
  const nonce = newNonce();
  const dir = `/tmp/.cocoder-git-${nonce}`;
  // set +m：关监视器（job control）模式，抑制交互登录 shell（$SHELL -il）在后台任务启动/结束时
  // 往流里打的 `[1] 12345` / `[1]+ Done` 通知——否则会混进 exec stdout（GUCODE 解析靠它，虽因
  // 正则锚定不会误匹配，但保持干净）。zsh 下 set +m == unsetopt monitor，语义一致。
  const lines = [`GUD=${shq(dir)}`, `mkdir -p "$GUD" || exit 9`, "set +m"];

  // 普通命令体（无数据依赖）：与依赖命令（ancestry/showFirstFile）的 body 构造保持原样。
  const plainBody = (c) => `git -C ${shq(c.cwd || repoPath)} ${(c.args || []).map(shq).join(" ")}`;

  // 两相：普通命令全部 `&` 后台并发起（git 各自独立进程，串行只是逐条等），再逐个 `wait <pid>`
  // 收退出码作 barrier；依赖命令（读别条 .out）在 barrier 之后串行跑，那时输入 .out 已写齐。
  // 重定向 `>"$GUD/i.out" 2>&1` 与串行版逐字节一致，只是调度从顺序变并发，输出形状不变。
  list.forEach((c, i) => {
    if (c.ancestry || c.showFirstFile) return;
    lines.push(`{ ${plainBody(c)} ; } >"$GUD/${i}.out" 2>&1 &`);
    lines.push(`GuP${i}=$!`); // 紧跟 & 抓 PID，供 barrier 处 wait 取该任务退出码
  });
  list.forEach((c, i) => {
    if (c.ancestry || c.showFirstFile) return;
    lines.push(`wait "$GuP${i}"; printf 'GUCODE:${i}:%s\\n' "$?"`); // barrier：wait <pid> 返回该任务退出码
  });
  list.forEach((c, i) => {
    let body;
    if (c.ancestry) {
      body =
        `git -C ${shq(repoPath)} rev-list HEAD 2>/dev/null | sort >"$GUD/rl.tmp"; ` +
        `cut -d "$(printf '\\037')" -f1 "$GUD/${Number(c.ancestry.logIdx) || 0}.out" | sort | comm -12 "$GUD/rl.tmp" -`;
    } else if (c.showFirstFile) {
      // 读第 filesIdx 条命令输出（diff-tree 文件列表）首行，对它跑 show——与文件列表同一趟 batch，
      // 省掉点开提交后第二趟 exec_command。空列表（合并提交等）→ if 不进、输出为空，与「无首文件」一致。
      const fi = Number(c.showFirstFile.filesIdx) || 0;
      body =
        `f=$(sed -n '1p' "$GUD/${fi}.out"); ` +
        `if [ -n "$f" ]; then git -C ${shq(repoPath)} show --format= ${shq(String(c.showFirstFile.sha || ""))} -- "$f"; fi`;
    } else {
      return; // 普通命令已在上面并发跑完
    }
    lines.push(`{ ${body} ; } >"$GUD/${i}.out" 2>&1`);
    lines.push(`printf 'GUCODE:${i}:%s\\n' "$?"`);
  });
  const script = lines.join("\n");

  const resp = await cocoderExecCommand({ session, deviceId, command: script, signal });
  if (resp.ok === false) throw new Error(resp.error || "git exec failed");

  // 退出码：从混着 PTY 噪声/回显的 stdout 里按行号提取（回显的脚本源码行是
  // `printf 'GUCODE:0:%s\n' "$?"`，不会匹配到 ^GUCODE:\d+:\d+$）。
  const codes = new Map();
  for (const line of String(resp.stdout || "").split(/\r?\n/)) {
    const m = /^GUCODE:(\d+):(\d+)\s*$/.exec(line.trim());
    if (m) codes.set(Number(m[1]), Number(m[2]));
  }
  if (codes.size === 0) {
    throw new Error("执行端未返回命令退出码（GUCODE 缺失）——执行端 shell 异常或临时目录不可写");
  }

  // 一次批量读回各输出文件（服务端并发跑 local_read_file），把 N 次 read_file 往返折成 1 次。
  // 文件缺失（前置失败没执行到）由服务端按单文件 error 降级为空输出，与旧逐文件兜底同口径。
  let reads;
  try {
    reads = await cocoderReadFilesBatch(session, deviceId, list.map((_c, i) => `${dir}/${i}.out`), undefined, {
      signal,
    });
  } catch {
    reads = list.map(() => ({ content: "", truncated: false }));
  }
  const results = list.map((_c, i) => {
    const code = codes.has(i) ? codes.get(i) : -1;
    const r = reads[i] || { content: "", truncated: false };
    let out = r.content || "";
    if (r.truncated) out += "\n\n（输出过大，中段已被执行端省略）";
    return { out, code, truncated: Boolean(r.truncated) };
  });

  // 清理临时目录：fire-and-forget（失败无害；目录名是本模块生成的固定前缀+nonce）。
  cocoderExecCommand({ session, deviceId, command: `rm -rf ${shq(dir)}` }).catch(() => {});

  return results;
}

/** 从路径形态推断 Windows 执行端（与 cocoderFs.looksLikeWindowsPath 同口径）：
 *  devices 接口不上报 OS，路径形态是这一层唯一的信号，provider 据此在两个批量后端之间选一个。 */
export function isWindowsPath(p) {
  const s = String(p || "");
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (/^\\\\/.test(s)) return true;
  if (s.includes("\\") && !s.includes("/")) return true;
  return false;
}
