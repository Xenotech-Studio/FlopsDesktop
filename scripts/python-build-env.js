const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const forbidden = ["torch", "xformers", "matplotlib", "scipy", "sympy",
  "imageio_ffmpeg", "pandas", "networkx", "onnxruntime"];

function cleanEnvironment(source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(PYTHON|PIP_|VIRTUAL_ENV|CONDA_PREFIX|CONDA_DEFAULT_ENV)/i.test(key)));
  env.PYTHONNOUSERSITE = "1";
  return env;
}

function createBuildEnvironment(kind, requirements) {
  const env = cleanEnvironment();
  function run(command, args, options = {}) {
    const result = spawnSync(command, args, { cwd: rootDir, env, stdio: "inherit", ...options });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${command} failed (${result.status})`);
    return result;
  }
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  const base = candidates.find(command => {
    const result = spawnSync(command, ["-I", "--version"], { env, stdio: "pipe" });
    return !result.error && result.status === 0;
  });
  if (!base) throw new Error("Could not find python or python3 on PATH");
  const parent = path.join(rootDir, "build", ".python-build-envs");
  fs.mkdirSync(parent, { recursive: true });
  // Unique directories prevent stale dependencies and simultaneous builds sharing a venv.
  const directory = fs.mkdtempSync(path.join(parent, `${kind}-`));
  process.once("exit", () => fs.rmSync(directory, { recursive: true, force: true }));
  run(base, ["-I", "-m", "venv", directory]);
  const bin = path.join(directory, process.platform === "win32" ? "Scripts" : "bin");
  const python = path.join(bin, process.platform === "win32" ? "python.exe" : "python");
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === "PATH") || "PATH";
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] || ""}`;
  env.VIRTUAL_ENV = directory;
  // --isolated ignores user pip configuration; never fall back to global packages on failure.
  run(python, ["-I", "-m", "pip", "--isolated", "install", "--require-virtualenv",
    "pyinstaller==6.19.0", ...requirements.flatMap(file => ["-r", file])]);
  run(python, ["-I", "-m", "pip", "--isolated", "check"]);
  run(python, ["-I", "-c", [
    "import sys, site, importlib.util, json",
    "assert sys.prefix != sys.base_prefix and not site.ENABLE_USER_SITE",
    `unexpected = [name for name in ${JSON.stringify(forbidden)} if importlib.util.find_spec(name) is not None]`,
    "assert not unexpected, 'Unexpected build dependencies: ' + repr(unexpected)",
    "print('Isolated build environment:', json.dumps(sys.path))",
  ].join("\n")]);
  return { python, env };
}

module.exports = { cleanEnvironment, createBuildEnvironment };
