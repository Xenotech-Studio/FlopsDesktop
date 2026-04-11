{
  "version": 1,
  "locale_note": "zh-CN oriented; cmdlet names remain English as in PowerShell.",
  "quick_commands_cheat_sheet": [
    "Set-Location / cd",
    "Get-ChildItem / dir / ls",
    "Copy-Item / Move-Item / New-Item",
    "Test-Path -LiteralPath",
    "Get-Content -LiteralPath -Raw (small files only)",
    "Join-Path / Split-Path / Resolve-Path",
    "& 'C:\\full\\path\\tool.exe' arg1 arg2"
  ],
  "anti_patterns": [
    "cmd /c ...  (blocked on Windows executor)",
    "cmd /k ...  (blocked on Windows executor)",
    "Treating backslash as quote-escape inside double-quoted strings (cmd habit, not PowerShell)",
    "Remove-Item / del / erase / rmdir / rd for workspace deletes (use local_delete)"
  ]
}
---

# Flops · Windows 执行端 PowerShell 速查（local_powershell_help）

以下为 Flops **Windows 执行端**下编写 `local_exec_command` 的参考正文；与返回 JSON 中的 `sections` 对应。需要结构化字段时请用工具结果里的 `powershell_syntax_guide`。

## Flops 在 Windows 上如何执行你的 command <!-- id:execution_environment -->

整段 `command` 会作为 **单行或多行 PowerShell 脚本** 写入临时 `.ps1`，再用 `pwsh -Login -File`（若未安装 pwsh 则用 `WindowsPowerShell\v1.0\powershell.exe`）执行。

因此：**语法必须是 PowerShell**，不是 `cmd.exe` 批处理。

**禁止**在 command 里再包一层 `cmd /c` 或 `cmd /k`（执行端会拒绝，避免引号解析事故）。

不确定语法时，先调用 **`local_powershell_help`** 拉取本参考 JSON。

## 字符串与路径（防引号地狱） <!-- id:strings_and_paths -->

- **单引号字面量** `'C:\Projects\foo'`：里面几乎原样，**唯一转义**是单引号本身写成 `''`。
- **双引号** `"..."`：会展开 `$变量` 与 `` ` `` 转义；**不要用** `\"` 当成「给 cmd 的转义」——那是 cmd/C 的习惯，在 PowerShell 里常把引号截断。
- 路径含 `[]`、`*`、`?`、空格时，优先 **`Get-Item -LiteralPath '...'`** / **`-LiteralPath`** 参数，避免通配符误解析。
- **不要**在目录路径末尾多加 `\` 再紧跟闭合引号（`"...\\"`），在多种宿主下都容易引发解析问题。

## 目录与浏览 <!-- id:location_and_listing -->

- `Set-Location -Path '...'` 或别名 `cd`。
- `Get-ChildItem`（别名 `dir` / `ls`）：`-Force` 可看隐藏项；`-Recurse` 慎用，先缩小路径范围。
- `Resolve-Path`、`Join-Path`、`Split-Path`：拼路径、规范化。

## 复制、移动、新建（非删除） <!-- id:copy_move_create -->

- `Copy-Item -LiteralPath 'src' -Destination 'dst' -Recurse`：目录递归复制。
- `Move-Item -LiteralPath 'src' -Destination 'dst'`：移动或改名。
- `New-Item -ItemType Directory -Path '...'`、`New-Item -ItemType File`：新建。
- 覆盖行为受 `-Force` 影响；写入前可用 `Test-Path -LiteralPath`。

## 读取文本（小文件） <!-- id:read_small_files -->

- `Get-Content -LiteralPath '...' -Raw`：整段读入字符串（注意文件很大时不要用在 command 里灌进上下文）。
- 工作区内大文件请用 **`local_read_file`**（分页），不要 `Get-Content` 硬读巨型文件。

## 变量与管道 <!-- id:variables_and_pipeline -->

- 变量：`$name = 'value'`；环境：`$env:PATH`。
- 管道：`| Where-Object { $_.Name -like '*.ts' }`、`| Select-Object -First 20`。
- 对象属性：`.Length`、`.FullName`；数组：`@(...)`。

## 调用外部程序（git、npm 等） <!-- id:external_commands -->

- `& 'C:\Path\git.exe' status`：当可执行文件路径须用 `&` 调用运算符。
- 若在 PATH 中：`git status` 即可。
- 参数列表可用 **splatting**：`$a = @('clone', $url); git @a`。

## 错误与排错 <!-- id:errors_and_debug -->

- `$ErrorActionPreference = 'Stop'` 会让许多 cmdlet 遇错即停（按需使用）。
- `try { ... } catch { $_ | Out-String }`：捕获并输出异常文本。
- 先 `Write-Host` / `[Console]::Error.WriteLine` 做阶段标记，便于在 Flops 卡片 stdout/stderr 里对齐。

## 与 Flops 工具的配合（删除与安全） <!-- id:flops_policy -->

- **删除文件或目录**：不要用 `Remove-Item` / `del` / `rd` 等塞进 `local_exec_command`；请用 **`local_delete`**（预检体积与文件数 + 云端安全检察）。
- `local_exec_command` 命中敏感模式（如删改类）会触发 **云端安全检察员**；避免无意义的删盘命令。
- 需要温习本套语法：随时再调 **`local_powershell_help`**。
