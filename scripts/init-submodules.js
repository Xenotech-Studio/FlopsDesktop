/**
 * 拉取 FlopsDesktop 自带的子模块（flowdoc-editor-core、flops-chat-ui、userSystem）。
 * 仅克隆 Flops 父仓但未执行 recursive submodule 时，会出现
 * Can't resolve '../userSystem/index.js' 等 webpack 报错。
 */
const { execSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const marker = path.join(root, "src", "userSystem", "index.js");

function hasGitCheckout() {
  return fs.existsSync(path.join(root, ".git"));
}

if (fs.existsSync(marker)) {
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

if (!fs.existsSync(marker)) {
  console.error(
    "[FlopsDesktop] 仍缺少 src/userSystem/index.js。请确认已配置 submodule 访问权限后执行：\n" +
      "  cd " +
      root +
      "\n" +
      "  git submodule update --init --recursive",
  );
  process.exit(1);
}
