const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { verifyCertifiBundle, verifyLinks } = require("./bundle-portability.cjs");

const root = path.resolve(__dirname, "..");
const forbidden = /^(torch|torchaudio|torchvision|xformers|matplotlib|scipy|sympy|imageio_ffmpeg|pandas|networkx|onnxruntime|nvidia)([._-]|$)/i;
for (const [kind, name] of [["runtime", "flops-core"], ["cli", "flops-cli"]]) {
  const bundle = path.join(root, "build", kind, process.platform, name);
  const internal = path.join(bundle, "_internal");
  const unexpected = fs.readdirSync(internal).filter(name => forbidden.test(name));
  assert.deepEqual(unexpected, [], `${kind} contains unexpected packages`);
  verifyLinks(bundle);
  verifyCertifiBundle(bundle);
  const binary = path.join(bundle, name + (process.platform === "win32" ? ".exe" : ""));
  const result = spawnSync(binary, ["--help"], { encoding: "utf8", timeout: 30000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /usage:/i);
  console.log(`${name}: clean bundle, certifi CA present, --help passed`);
}
