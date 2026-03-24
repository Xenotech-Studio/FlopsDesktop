#!/usr/bin/env node
/**
 * yarn cli：为 flops_cli 设置 FLOPS_CLI_USE_RUNTIME_SOURCE=1，使本机 core 优先用
 * python_core/runtime.py（与仓库源码一致）。直接 python python_cli/flops_cli.py 不设此变量，
 * 则 CLI 会优先启动 flops-core 二进制。
 */
const { spawnSync } = require("child_process");
const path = require("path");

process.env.FLOPS_CLI_USE_RUNTIME_SOURCE = "1";

const root = path.join(__dirname, "..");
const cli = path.join(root, "python_cli", "flops_cli.py");
const py = process.env.PYTHON || "python";

const r = spawnSync(py, [cli], {
  stdio: "inherit",
  env: process.env,
  cwd: root,
});

if (r.error) {
  console.error(r.error.message);
  process.exit(1);
}
process.exit(r.status === null ? 1 : r.status);
