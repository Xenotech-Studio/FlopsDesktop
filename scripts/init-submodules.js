/**
 * 拉取 FlopsDesktop 自带的子模块（flowdoc-editor-core、flops-chat-ui、flowtask-core）。
 * 仅克隆 Flops 父仓但未执行 recursive submodule 时，会出现
 * Can't resolve '../flops-chat-ui/index.js' 等 webpack 报错。
 */
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
// 各子模块的入口文件，全部存在才视为已检出。
const markers = [
  path.join(root, "src", "flops-chat-ui", "index.js"),
  path.join(root, "src", "flowdoc-editor-core", "PaperEditor.jsx"),
  path.join(root, "src", "flowtask-core", "index.js"),
];

function allMarkersExist() {
  return markers.every((m) => fs.existsSync(m));
}

function hasGitCheckout() {
  return fs.existsSync(path.join(root, ".git"));
}

if (allMarkersExist()) {
  process.exit(0);
}

if (!hasGitCheckout()) {
  console.warn(
    "[FlopsDesktop] 未发现 git 仓库或子模块未检出：若从 Flops 父仓库使用，请在父仓库根目录执行：\n" +
      "  git submodule update --init --recursive\n" +
      "若直接克隆 FlopsDesktop 仓库，在本目录执行同上命令。",
  );
  process.exit(0);
}

try {
  execSync("git submodule update --init --recursive", {
    cwd: root,
    stdio: "inherit",
    encoding: "utf8",
  });
} catch (e) {
  console.error("[FlopsDesktop] git submodule update 失败:", e && e.message);
  process.exit(1);
}

if (!allMarkersExist()) {
  const missing = markers.filter((m) => !fs.existsSync(m));
  console.error(
    "[FlopsDesktop] 子模块仍未检出完整，缺少：\n" +
      missing.map((m) => "  " + path.relative(root, m)).join("\n") +
      "\n请确认已配置 submodule 访问权限后执行：\n" +
      "  cd " +
      root +
      "\n" +
      "  git submodule update --init --recursive",
  );
  process.exit(1);
}
