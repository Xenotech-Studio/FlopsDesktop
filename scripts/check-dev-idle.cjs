'use strict';
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { createInterface } = require('node:readline/promises');
const { readCoreLockFile, waitForPidExit } = require('../main/coreProcess');
const { fetchRuntimeHealth } = require('../bridge/runtimeClient');

function inspect(command, args, allowEmpty = false) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15000 });
  if (result.error || result.stderr?.trim() || (result.status !== 0 && !(allowEmpty && result.status === 1))) {
    throw Error(`无法检查 ${command}，已取消启动。`);
  }
  return result.stdout.trim();
}

function listeners(port) {
  const output = inspect('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], true);
  return [...new Set(output.split(/\s+/).filter(Boolean).map(Number))];
}

function listProcesses() {
  const output = inspect('/bin/ps', ['-axww', '-o', 'pid=,uid=,lstart=,ucomm=,command=']);
  return output.split('\n').map(line => {
    const [pid, uid, day, month, date, time, year, executable, ...args] = line.trim().split(/\s+/);
    return {
      pid: Number(pid), owned: Number(uid) === process.getuid(),
      executable, started: [day, month, date, time, year].join(' '), command: args.join(' '),
    };
  });
}

function isDesktop({ executable, command }) {
  if (executable === 'FlopsDesktop') {
    return /^\/.*\/FlopsDesktop\.app\/Contents\/MacOS\/FlopsDesktop(?: |$)/.test(command);
  }
  if (executable !== 'Electron') return false;
  // The repository Electron binary also runs isolated probes and test scripts.
  // Only the application directory itself is a Desktop launch target.
  const launch = command.match(/^\/.*?(?:\/FlopsDesktop\.app|\/FlopsDesktop\/node_modules\/electron\/dist\/Electron\.app)\/Contents\/MacOS\/Electron (\S+)/);
  if (!launch) return false;
  const target = launch[1];
  return target === '.' || target === './' || /^\/.*\/FlopsDesktop\/?$/.test(target);
}

function isCore({ executable, command }) {
  if (!/^(?:[Pp]ython[\d.]*|flops-core|flops-runtime)$/.test(executable)) return false;
  return /^(?:\/.*\/)?[Pp]ython[\d.]* \/.*\/FlopsDesktop\/python_core\/runtime\.py(?: |$)/.test(command) ||
    /^\/.*\/FlopsDesktop\.app\/Contents\/Resources\/runtime\/.*flops-(?:core|runtime)(?: |$)/.test(command);
}

function isProjectWebpack({ pid, executable, command }) {
  if (executable !== 'node' || !/^webpack(?: |$)/.test(command)) return false;
  const cwd = inspect('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], true);
  return cwd.split('\n').includes(`n${path.resolve(__dirname, '..')}`);
}

async function inspectStartup({
  processes = listProcesses, owners = listeners, getLock = readCoreLockFile,
  getHealth = fetchRuntimeHealth, webpack = isProjectWebpack, checkWebpack = false,
} = {}) {
  const all = processes();
  const conflicts = [];
  const desktop = all.filter(item => isDesktop(item) && !item.command.includes(' --type=') &&
    !item.command.includes('--flops-identity-probe'));
  for (const item of desktop) conflicts.push({ ...item, label: 'FlopsDesktop' });
  if (checkWebpack) {
    const webOwners = owners(4000);
    for (const item of all) {
      if (webOwners.includes(item.pid) && webpack(item)) conflicts.push({ ...item, label: '本仓库 webpack' });
    }
  }

  const endpoint = new URL(process.env.FLOPS_RUNTIME_URL || 'http://127.0.0.1:18300');
  const port = Number(endpoint.port || (endpoint.protocol === 'https:' ? 443 : 80));
  const pids = owners(port);
  const cores = all.filter(isCore);
  if (!pids.length && !cores.length) return { conflicts };
  const lock = getLock();
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname);
  const health = local && pids.length === 1 ? await getHealth() : null;
  const verified = health?.ok === true && health.pid === pids[0] && health.port === port &&
    lock?.pid === health.pid && lock.port === port && lock.exe && lock.exe === health.exe &&
    lock.launcher && lock.launcher === health.launcher;
  const reusable = verified && health.launcher === 'desktop-dev' &&
    all.some(item => item.pid === health.pid && item.owned);
  for (const pid of new Set([...cores.map(item => item.pid), ...pids])) {
    const item = all.find(entry => entry.pid === pid);
    if (reusable && pid === health.pid) continue;
    const known = item && (isCore(item) || (verified && pid === health.pid && item.command.startsWith(health.exe)));
    const label = verified && pid === health.pid ? `Core (${health.launcher})` : '未核实的 Core';
    conflicts.push({ ...item, pid, label: known ? label : `端口 ${port} 的未知进程`, owned: known && item.owned });
  }
  return { conflicts, reusablePid: reusable ? health.pid : undefined };
}

function describe(conflicts) {
  return conflicts.map(({ label, pid }) => `${label} (PID ${pid})`).join('\n');
}

async function assertNoSharedRuntime() {
  const { conflicts, reusablePid } = await inspectStartup();
  if (conflicts.length) throw Error(`检测到启动冲突，请重新运行 yarn dev 确认处理。\n${describe(conflicts)}`);
  return reusablePid;
}

async function confirm(question) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await terminal.question(question)).trim().toLowerCase() === 'y';
  } finally {
    terminal.close();
  }
}

async function stopProcess(target) {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    const current = listProcesses().find(item => item.pid === target.pid);
    if (!current) return;
    if (!current.owned || current.started !== target.started || current.command !== target.command ||
        current.executable !== target.executable) {
      throw Error(`PID ${target.pid} 已变化，已取消启动。`);
    }
    try {
      process.kill(target.pid, signal);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (await waitForPidExit(target.pid, signal === 'SIGTERM' ? 10000 : 3000)) return;
  }
  throw Error(`PID ${target.pid} 尚未退出，请检查后重试。`);
}

async function preflight({ scan = inspectStartup, ask = confirm, stop = stopProcess } = {}) {
  const check = () => scan({ checkWebpack: true });
  let { conflicts } = await check();
  while (conflicts.length) {
    const details = describe(conflicts);
    if (conflicts.some(item => !item.owned)) throw Error(`无法确认进程归属，请手动检查。\n${details}`);
    const question = `检测到旧实例。停止以下进程会中断相关窗口或后台任务。\n${details}\n停止并继续启动？超时将强制结束。[y/N] `;
    if (!await ask(question)) throw Error('已取消启动。');
    for (const target of conflicts) {
      const current = (await check()).conflicts.find(item => item.pid === target.pid);
      if (current?.owned && current.label === target.label) await stop(target);
    }
    // Electron can leave a short-lived process visible during shutdown.
    // Give it time to exit before asking about a different PID.
    ({ conflicts } = await check());
    if (conflicts.length) {
      await delay(500);
      ({ conflicts } = await check());
    }
  }
}

module.exports = { inspectStartup, assertNoSharedRuntime, preflight };
if (require.main === module && process.platform === 'darwin') {
  preflight().catch(error => { console.error(error.message); process.exitCode = 1; });
}
