/**
 * Cocoder Git 批量命令传输层「Windows / PowerShell 版」：与 gitBatch.js 同一份协议、同一种
 * 返回形状（{ out, code, truncated }[]），只是脚本体从 POSIX sh 换成 PowerShell。
 * 调用方（provider）按执行端路径形态在两者之间选一个，其余代码完全不感知。
 *
 * 为什么不用自己写 .ps1 临时文件：执行端本来就这么干——exec_command 的 command 串会被
 * 原样写进 `flops-exec-*.ps1`，再用 `pwsh -Login -File` / `powershell -File` 跑
 *（见 python_core/executor/shell_runner.py:_start_windows_powershell）。所以这里直接下发
 * 多行 PowerShell 脚本即可，自己再套一层 .ps1 只是白多一次往返。
 *
 * 三个 Windows 专属的坑，靠「[Diagnostics.Process] + BaseStream 原始字节对拷」一次绕开：
 *   1. PowerShell 5.1 的 `>` 重定向按 UTF-16LE 落盘（pwsh 7 才是 UTF-8），read_file 读回是乱码；
 *   2. `2>&1` 会把原生命令的 stderr 包成 ErrorRecord，Out-String 渲染时混进 CategoryInfo 噪声；
 *   3. PowerShell 解码原生命令输出用 [Console]::OutputEncoding（中文机常是 GBK），git 的 UTF-8
 *      提交信息会被解坏。
 * 直接抽 StandardOutput/StandardError 的 BaseStream 拷进文件：全程零解码、字节原样落盘，读回来才
 * 由 read_file 按 UTF-8 解，与 POSIX 侧 `>"$GUD/i.out" 2>&1` 等价。stderr 并发抽（CopyToAsync）
 * 避免大 diff 填满 64KB 管道缓冲时与 stdout 互锁。
 *（早先用 `Start-Process -Wait -RedirectStandardOutput`：每条命令 ~1s 固定 cmdlet 开销，一次面板
 * 刷新 ~20 条命令即 ~20s；换 [Diagnostics.Process] 后 ~90ms/条，实测 XENO-PC ~11x。）
 *
 * 参数也不交给 PowerShell 的原生参数传递：5.1 会重写内嵌引号（`commit -m 'a "b" c'` 直接废掉），
 * 这里自己按 CommandLineToArgvW 规则拼整条命令行（git.exe 是标准 argv 解析），行为跨 5.1/7 一致。
 *
 * 临时目录取 %TEMP%（GetTempPath），具体路径由脚本经 `GUDIR:<base64>` 行带回——中文用户名下
 * 路径含非 ASCII，而执行端管道解码不一定是 UTF-8，故 base64 成纯 ASCII 再回传。
 */

import { cocoderExecCommand, cocoderReadFilesBatch } from "../cocoderFs.js";

/** PowerShell 单引号字面量：内部无任何展开（$ ` \ 全字面），内嵌 ' → ''。 */
export function psq(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** 单个参数按 CommandLineToArgvW 规则转义（引号前的反斜杠翻倍、" → \"，含空白/引号才加外层引号）。 */
function winArg(s) {
  const v = String(s);
  if (v !== "" && !/[\s"]/.test(v)) return v;
  let out = '"';
  let bs = 0; // 待决的连续反斜杠数：只有紧跟 " 时才需要翻倍
  for (const ch of v) {
    if (ch === "\\") {
      bs += 1;
      continue;
    }
    if (ch === '"') {
      out += "\\".repeat(bs * 2 + 1) + '"';
      bs = 0;
      continue;
    }
    out += "\\".repeat(bs) + ch;
    bs = 0;
  }
  return `${out}${"\\".repeat(bs * 2)}"`; // 结尾反斜杠翻倍，免得吃掉收尾引号
}

/** 一组参数 → 一条 Windows 命令行片段（不含 exe 本身）。 */
export function winCmdLine(argv) {
  return (argv || []).map(winArg).join(" ");
}

/** base64（ASCII 传输）→ UTF-8 字符串。 */
function b64ToUtf8(b64) {
  const bin = atob(String(b64 || ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder("utf-8").decode(bytes);
}

let seq = 0;
function newNonce() {
  seq += 1;
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${seq}`;
}

/** 脚本前言：UTF-8(无 BOM) writer + 单条 git 命令的执行/合流助手。 */
const PRELUDE = [
  "$ErrorActionPreference = 'Continue'",
  "$GuUtf8 = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList $false",
  "$GuCode = 0",
  "function GuRun([string]$argLine, [string]$outPath) {",
  "  try {",
  // Start-Process 换成 [Diagnostics.Process]：前者每条命令有 ~1s 固定开销（-Wait+重定向的 cmdlet
  // 机制），一次面板刷新 ~20 条命令就是 ~20s；后者 ~90ms/条（实测 XENO-PC，~11x）。参数照旧走
  // winCmdLine 自己拼的整条命令行（.Arguments 交 git.exe 的标准 argv 解析），不经 PowerShell 重写。
  "    $psi = New-Object System.Diagnostics.ProcessStartInfo",
  "    $psi.FileName = 'git'",
  "    $psi.Arguments = $argLine",
  "    $psi.UseShellExecute = $false",
  "    $psi.CreateNoWindow = $true",
  "    $psi.RedirectStandardOutput = $true",
  "    $psi.RedirectStandardError = $true",
  "    $proc = [System.Diagnostics.Process]::Start($psi)",
  // stdout 后接 stderr 合成一个文件：与 POSIX 侧 `2>&1` 同口径（顺序按流分组，非严格交错）。
  // 走 BaseStream 原始字节对拷、全程零解码：git 的 UTF-8 输出按字节落盘，读回来才由 read_file 按
  // UTF-8 解，与旧的文件重定向路径字节等价（含非 UTF-8 文件名/二进制 diff 也原样保留）。
  // stderr 必须并发抽（先 CopyToAsync 到内存）：若顺序 ReadToEnd/CopyTo，大 diff 把 stderr 的
  // 64KB 管道缓冲填满时会与 stdout 互锁死等。
  "    $fs = [System.IO.File]::Create($outPath)",
  "    try {",
  "      $errBuf = New-Object System.IO.MemoryStream",
  "      $errTask = $proc.StandardError.BaseStream.CopyToAsync($errBuf)",
  "      $proc.StandardOutput.BaseStream.CopyTo($fs)",
  // $null = ：GetResult() 在异步真等待时会把 VoidTaskResult 漏进管道，污染 exec stdout（GUDIR/GUCODE 解析靠它）
  "      $null = $errTask.GetAwaiter().GetResult()",
  "      $errBuf.Position = 0",
  "      $errBuf.CopyTo($fs)",
  "    } finally { $fs.Dispose() }",
  "    $proc.WaitForExit()",
  "    $script:GuCode = if ($null -eq $proc.ExitCode) { 0 } else { [int]$proc.ExitCode }",
  "  } catch {",
  // git 不在 PATH / 工作目录不存在等：把异常文案当命令输出交上去（provider 的 notify 会显示它）
  "    [System.IO.File]::WriteAllText($outPath, [string]$_.Exception.Message, $GuUtf8)",
  "    $script:GuCode = 127",
  "  }",
  "}",
];

/** { ancestry: { logIdx } } 的 PowerShell 实现：见 gitBatch.js 同名命令的语义说明。 */
function ancestryLines(repoPath, logIdx, i) {
  return [
    `GuRun ${psq(winCmdLine(["-C", String(repoPath), "rev-list", "HEAD"]))} "$GUD\\rl.tmp"`,
    "$GuSet = New-Object -TypeName 'System.Collections.Generic.HashSet[string]'",
    // ReadLines 是惰性枚举：rev-list HEAD 在大仓库可能几十万行，不整包读进内存
    `if (Test-Path -LiteralPath "$GUD\\rl.tmp") { foreach ($ln in [System.IO.File]::ReadLines("$GUD\\rl.tmp")) { $t = $ln.Trim(); if ($t) { $null = $GuSet.Add($t) } } }`,
    "$GuKeep = New-Object -TypeName 'System.Collections.Generic.List[string]'",
    `if (Test-Path -LiteralPath "$GUD\\${logIdx}.out") { foreach ($ln in [System.IO.File]::ReadLines("$GUD\\${logIdx}.out")) { $s = $ln.Split([char]0x1F)[0].Trim(); if ($s -and $GuSet.Contains($s)) { $null = $GuKeep.Add($s) } } }`,
    `[System.IO.File]::WriteAllText("$GUD\\${i}.out", [string]::Join("\`n", $GuKeep.ToArray()), $GuUtf8)`,
    "$GuCode = 0",
  ];
}

/**
 * 跑一批 git 命令（Windows 执行端）。cmds 每项与 gitBatch.runGitBatch 完全一致：
 *   { args, cwd? } / { ancestry: { logIdx } }。
 * @param {object} p { session, deviceId, repoPath, cmds, signal }
 * @returns {Promise<Array<{ out: string, code: number, truncated: boolean }>>}
 */
export async function runGitBatchPs({ session, deviceId, repoPath, cmds, signal }) {
  const list = Array.isArray(cmds) ? cmds : [];
  if (!list.length) return [];
  const dirName = `.cocoder-git-${newNonce()}`;

  const lines = [
    ...PRELUDE,
    `$GUD = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ${psq(dirName)})`,
    // 用 .NET 建目录而不是 New-Item -Path：后者会把 %TEMP% 里可能出现的 [ ] 当通配符解析。
    "$null = [System.IO.Directory]::CreateDirectory($GUD)",
    "$GuDirTag = 'GUDIR:' + [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($GUD))",
    "Write-Output $GuDirTag",
  ];
  list.forEach((c, i) => {
    if (c.ancestry) {
      lines.push(...ancestryLines(repoPath, Number(c.ancestry.logIdx) || 0, i));
    } else {
      const argv = ["-C", String(c.cwd || repoPath), ...(c.args || []).map(String)];
      lines.push(`GuRun ${psq(winCmdLine(argv))} "$GUD\\${i}.out"`);
    }
    lines.push(`Write-Output ('GUCODE:${i}:' + $GuCode)`);
  });
  // 目录标记首尾各发一次：执行端只保留 stdout 末尾 12000 字符，profile 噪声大时头部会被切掉。
  lines.push("Write-Output $GuDirTag");
  const script = lines.join("\n");

  const resp = await cocoderExecCommand({ session, deviceId, command: script, signal });
  if (resp.ok === false) throw new Error(resp.error || "git exec failed");

  let dir = "";
  const codes = new Map();
  for (const line of String(resp.stdout || "").split(/\r?\n/)) {
    const t = line.trim();
    const md = /^GUDIR:([A-Za-z0-9+/=]+)$/.exec(t);
    if (md) {
      try {
        dir = b64ToUtf8(md[1]).replace(/\\+$/, "");
      } catch {
        /* 坏行忽略，另一端还有一次 */
      }
      continue;
    }
    const mc = /^GUCODE:(\d+):(-?\d+)\s*$/.exec(t);
    if (mc) codes.set(Number(mc[1]), Number(mc[2]));
  }
  if (!dir) {
    throw new Error("执行端未返回临时目录（GUDIR 缺失）——PowerShell 脚本未跑起来或 %TEMP% 不可写");
  }
  if (codes.size === 0) {
    throw new Error("执行端未返回命令退出码（GUCODE 缺失）——PowerShell 异常或临时目录不可写");
  }

  // 一次批量读回各输出文件（服务端并发跑 local_read_file），把 N 次 read_file 往返折成 1 次。
  // 文件缺失（前置失败没执行到）由服务端按单文件 error 降级为空输出，与旧逐文件兜底同口径。
  let reads;
  try {
    reads = await cocoderReadFilesBatch(session, deviceId, list.map((_c, i) => `${dir}\\${i}.out`), undefined, {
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
  cocoderExecCommand({
    session,
    deviceId,
    command: `Remove-Item -LiteralPath ${psq(dir)} -Recurse -Force -ErrorAction SilentlyContinue`,
  }).catch(() => {});

  return results;
}
