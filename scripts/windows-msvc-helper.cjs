'use strict';

const { execFileSync, execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const PE_MACHINE = Object.freeze({
  x64: 0x8664,
  arm64: 0xaa64,
});

const WINDOWS_TOOLCHAIN_SPECS = Object.freeze({
  x64: Object.freeze({
    component: 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
    vcvarsCandidates: Object.freeze([
      { script: 'VC/Auxiliary/Build/vcvars64.bat', args: '' },
    ]),
  }),
  arm64: Object.freeze({
    component: 'Microsoft.VisualStudio.Component.VC.Tools.ARM64',
    vcvarsCandidates: Object.freeze([
      { script: 'VC/Auxiliary/Build/vcvarsall.bat', args: 'arm64' },
      { script: 'VC/Auxiliary/Build/vcvarsall.bat', args: 'amd64_arm64' },
      { script: 'VC/Auxiliary/Build/vcvarsall.bat', args: 'x86_arm64' },
    ]),
  }),
});

function readPeMachine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const dos = Buffer.alloc(64);
    if (fs.readSync(fd, dos, 0, 64, 0) < 64) return null;
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null; // 'MZ'
    const peOffset = dos.readUInt32LE(0x3c);
    const peHeader = Buffer.alloc(6);
    if (fs.readSync(fd, peHeader, 0, 6, peOffset) < 6) return null;
    if (peHeader[0] !== 0x50 || peHeader[1] !== 0x45 || peHeader[2] !== 0x00 || peHeader[3] !== 0x00) return null; // 'PE\0\0'
    return peHeader.readUInt16LE(4);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseWindowsEnvBlock(raw) {
  const parsed = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line || line[0] === '=') continue;
    const i = line.indexOf('=');
    if (i > 0) parsed[line.slice(0, i)] = line.slice(i + 1);
  }
  return parsed;
}

function getEnvInsensitive(env, name) {
  if (!env) return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) return env[key];
  }
  return undefined;
}

function findExistingMatchingEnv(arch, env) {
  const include = getEnvInsensitive(env, 'INCLUDE');
  if (!include) return null;
  const tgtArch = String(getEnvInsensitive(env, 'VSCMD_ARG_TGT_ARCH') || '').trim().toLowerCase();
  if (arch === 'x64') {
    if (!tgtArch || tgtArch === 'x64' || tgtArch === 'amd64') return env;
    return null;
  }
  if (arch === 'arm64') {
    return tgtArch === 'arm64' ? env : null;
  }
  return null;
}

function resolveMsvcEnv(arch, { env, execFileSyncFn, execSyncFn, existsSyncFn }) {
  const existing = findExistingMatchingEnv(arch, env);
  if (existing) return { ok: true, env: existing, source: 'existing-env' };

  const spec = WINDOWS_TOOLCHAIN_SPECS[arch];
  const pf86 = getEnvInsensitive(env, 'ProgramFiles(x86)') || '';
  const locator = pf86 ? path.win32.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe') : '';
  if (!locator || !existsSyncFn(locator)) {
    return { ok: false, reason: 'vswhere-missing', detail: 'Visual Studio Installer (vswhere.exe) not found' };
  }

  let install = '';
  try {
    install = String(
      execFileSyncFn(
        locator,
        ['-latest', '-products', '*', '-requires', spec.component, '-property', 'installationPath'],
        { encoding: 'utf8', windowsHide: true },
      ) || '',
    ).trim();
  } catch (error) {
    return { ok: false, reason: 'vswhere-failed', detail: `vswhere failed while querying ${spec.component}: ${error.message}` };
  }

  if (!install) {
    return { ok: false, reason: 'toolchain-missing', detail: `Visual Studio component ${spec.component} is not installed` };
  }

  const failures = [];
  for (const candidate of spec.vcvarsCandidates) {
    const setup = path.win32.join(install, ...candidate.script.split('/'));
    if (!existsSyncFn(setup)) {
      failures.push(`${candidate.script} missing`);
      continue;
    }
    const cmd = candidate.args ? `call "${setup}" ${candidate.args} >nul && set` : `call "${setup}" >nul && set`;
    try {
      const rawEnv = execSyncFn(cmd, { encoding: 'utf8', shell: 'cmd.exe', windowsHide: true });
      const parsed = parseWindowsEnvBlock(rawEnv);
      const parsedInclude = getEnvInsensitive(parsed, 'INCLUDE');
      const parsedTgt = String(getEnvInsensitive(parsed, 'VSCMD_ARG_TGT_ARCH') || '').trim().toLowerCase();
      if (!parsedInclude) {
        failures.push(`${candidate.script} ${candidate.args}`.trim() + ' did not populate INCLUDE');
        continue;
      }
      if (arch === 'arm64' && parsedTgt !== 'arm64') {
        failures.push(`${candidate.script} ${candidate.args}`.trim() + ` targeted '${parsedTgt || 'unknown'}' instead of arm64`);
        continue;
      }
      return { ok: true, env: parsed, source: `${candidate.script}${candidate.args ? ' ' + candidate.args : ''}` };
    } catch (error) {
      failures.push(`${candidate.script}${candidate.args ? ' ' + candidate.args : ''}: ${error.message}`);
    }
  }

  return {
    ok: false,
    reason: 'vcvars-unavailable',
    detail: `No usable MSVC environment for Windows ${arch} (${failures.join('; ') || 'no vcvars script found'})`,
  };
}

function buildWindowsNativeExe({
  name,
  archLabel,
  arch = process.arch,
  outDir,
  exeName,
  objName,
  sourceFile,
  compileFlags,
  linkLibs,
  strictEnvVar,
  degradedMessage,
  options = {},
}) {
  const {
    platform = process.platform,
    env = process.env,
    strict = arch === 'x64' || (strictEnvVar ? getEnvInsensitive(env, strictEnvVar) === '1' : false),
    execFileSyncFn = execFileSync,
    execSyncFn = execSync,
    existsSyncFn = fs.existsSync,
    readPeMachineFn = readPeMachine,
    warn = msg => console.warn(msg),
  } = options;

  if (platform !== 'win32') return { built: false, skipped: true, reason: 'non-win32' };
  if (!Object.prototype.hasOwnProperty.call(PE_MACHINE, arch)) {
    throw new Error(`Unsupported Windows ${archLabel || name} architecture: ${arch}`);
  }

  const targetExe = path.join(outDir, exeName);
  const expectedMachine = PE_MACHINE[arch];
  const resolved = resolveMsvcEnv(arch, { env, execFileSyncFn, execSyncFn, existsSyncFn });

  if (!resolved.ok) {
    if (strict) {
      throw new Error(`Cannot build Windows ${arch} ${name} helper: ${resolved.detail}`);
    }
    // Never delete an existing user binary when degrading in dev mode.
    if (existsSyncFn(targetExe)) {
      const existingMachine = readPeMachineFn(targetExe);
      if (existingMachine === expectedMachine) {
        warn(
          `[${name}] Windows ${arch} MSVC toolchain unavailable (${resolved.detail}); ` +
          `reusing existing verified ${arch} helper at ${targetExe}.`,
        );
        return {
          built: false,
          reused: true,
          arch,
          degraded: false,
          executable: targetExe,
          reason: resolved.reason,
        };
      }
      warn(
        `[${name}] Windows ${arch} MSVC toolchain unavailable (${resolved.detail}) and existing ${targetExe} ` +
        `does not match ${arch} PE (expected 0x${expectedMachine.toString(16)}, ` +
        `got ${existingMachine === null ? 'invalid-pe' : '0x' + existingMachine.toString(16)}); ` +
        'leaving file untouched on disk and runtime will reject it until rebuilt.',
      );
      return {
        built: false,
        reused: false,
        arch,
        degraded: true,
        existingMismatch: true,
        reason: 'existing-binary-arch-mismatch',
      };
    }
    warn(
      `[${name}] Windows ${arch} native helper skipped (${resolved.detail}); ${degradedMessage}`,
    );
    return { built: false, reused: false, arch, degraded: true, reason: resolved.reason };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const stagedExe = path.join(outDir, `.staging-${process.pid}-${exeName}`);
  const objFile = path.join(outDir, objName);
  let createdStaged = false;
  try {
    execFileSyncFn(
      'cl.exe',
      [
        ...compileFlags,
        sourceFile,
        '/Fe:' + stagedExe,
        '/Fo:' + objFile,
        '/link',
        ...linkLibs,
        '/SUBSYSTEM:CONSOLE',
      ],
      { stdio: 'inherit', windowsHide: true, env: resolved.env },
    );
    createdStaged = fs.existsSync(stagedExe);
    const actualMachine = readPeMachineFn(stagedExe);
    if (actualMachine !== expectedMachine) {
      throw new Error(
        `Windows ${name} PE architecture mismatch for ${arch}: ` +
        `expected 0x${expectedMachine.toString(16)}, got ${actualMachine === null ? 'invalid-pe' : '0x' + actualMachine.toString(16)}`,
      );
    }
    fs.renameSync(stagedExe, targetExe);
    createdStaged = false;
    return { built: true, reused: false, arch, degraded: false, executable: targetExe, toolchainSource: resolved.source };
  } catch (error) {
    if (createdStaged || fs.existsSync(stagedExe)) {
      fs.rmSync(stagedExe, { force: true });
    }
    throw error;
  }
}

module.exports = {
  PE_MACHINE,
  WINDOWS_TOOLCHAIN_SPECS,
  buildWindowsNativeExe,
  getEnvInsensitive,
  parseWindowsEnvBlock,
  readPeMachine,
  resolveMsvcEnv,
};
