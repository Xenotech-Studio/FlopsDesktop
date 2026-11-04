'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { verifyApp } = require('./verify-browser-release.cjs');

const PROFILE = 'flops-notarize';
const gate = path.join(__dirname, 'verify-browser-release.cjs');
const isMac = context => context.electronPlatformName === 'darwin';
const isUnsigned = config => config.mac?.notarize === false;

// 凭据按整组选择，避免混用不同账号的字段；本地文件优先于环境变量。
function credentials() {
  const configPath = path.join(__dirname, '..', 'upload-config.json');
  let local = {};
  if (fs.existsSync(configPath)) {
    try {
      local = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (!local || typeof local !== 'object' || Array.isArray(local)) throw Error();
    } catch (_) {
      throw new Error('[notarization] Invalid upload-config.json; fix the local JSON file. Values are not logged.');
    }
  }
  const fields = ['APPLE_ID', 'APPLE_TEAM_ID', 'APPLE_APP_SPECIFIC_PASSWORD'];
  for (const [source, values] of [['upload-config.json', local], ['environment', process.env]]) {
    if (!fields.some(key => Object.hasOwn(values, key))) continue;
    if (!fields.every(key => typeof values[key] === 'string' && values[key].trim() && !values[key].includes('<'))) {
      throw new Error(`[notarization] ${source} requires all of APPLE_ID, APPLE_TEAM_ID, APPLE_APP_SPECIFIC_PASSWORD. See docs/build-mac.md.`);
    }
    return { source, values: Object.fromEntries(fields.map(key => [key, values[key].trim()])) };
  }
  return { source: 'keychain fallback', profile: local.APPLE_KEYCHAIN_PROFILE || process.env.APPLE_KEYCHAIN_PROFILE || PROFILE,
    keychain: local.APPLE_KEYCHAIN || process.env.APPLE_KEYCHAIN };
}
let selected;
function authArgs() {
  const auth = selected || credentials();
  if (auth.values) return ['--apple-id', auth.values.APPLE_ID, '--team-id', auth.values.APPLE_TEAM_ID, '--password', auth.values.APPLE_APP_SPECIFIC_PASSWORD];
  return ['--keychain-profile', auth.profile, ...(auth.keychain ? ['--keychain', auth.keychain] : [])];
}
function runNotary(args, timeout) {
  try {
    return execFileSync('/usr/bin/xcrun', ['notarytool', ...args, ...authArgs(), '--output-format', 'json'],
      { encoding: 'utf8', stdio: 'pipe', timeout });
  } catch (_) {
    // execFileSync 的原始异常含完整 argv（密码），绝不能作为 cause 或打印。
    throw new Error('[notarization] Apple notarization command failed or timed out. Check local credentials, network and Apple service; no releasable package produced.');
  }
}
function beforePack(context) {
  if (!isMac(context)) return;
  if (isUnsigned(context.packager.config)) {
    console.warn('[notarization] WARNING: explicitly unsigned local build; NOT notarized, NOT releasable.');
    return;
  }
  selected = credentials();
  // 同时应用到 builder 内置的 App 公证；DMG 使用完全相同的一组凭据。
  for (const name of ['APPLE_ID','APPLE_TEAM_ID','APPLE_APP_SPECIFIC_PASSWORD','APPLE_API_KEY','APPLE_API_KEY_ID','APPLE_API_ISSUER','APPLE_KEYCHAIN_PROFILE','APPLE_KEYCHAIN']) delete process.env[name];
  if (selected.values) Object.assign(process.env, selected.values);
  else {
    process.env.APPLE_KEYCHAIN_PROFILE = selected.profile;
    if (selected.keychain) process.env.APPLE_KEYCHAIN = selected.keychain;
  }
  runNotary(['history'], 60000);
  console.log(`[notarization] Credentials verified from ${selected.source}; notarization is required.`);
}

async function afterSign(context) {
  if (!isMac(context) || isUnsigned(context.packager.config)) return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  await verifyApp(app);
  console.log('[notarization] PASS app: Cookie encryption fuse, signature, Gatekeeper and stapled ticket');
}

function artifactBuildCompleted(event) {
  if (process.platform !== 'darwin' || !event.file?.endsWith('.dmg') || isUnsigned(event.packager.config)) return;
  // DMGs are separate downloads. Only ZIPs carry updater metadata; stapling changes DMG bytes.
  if (event.packager.config.dmg?.writeUpdateInfo !== false) {
    throw new Error('[notarization] dmg.writeUpdateInfo must be false to avoid stale hashes after stapling.');
  }
  console.log(`[notarization] Submitting DMG: ${path.basename(event.file)}`);
  const result = JSON.parse(runNotary(['submit', event.file, '--wait', '--timeout', '30m'], 35 * 60 * 1000));
  console.log(`[notarization] DMG submission ${result.id}: ${result.status}`);
  if (result.status !== 'Accepted') throw new Error(`[notarization] DMG rejected: ${result.id} (${result.status})`);
  execFileSync('/usr/bin/xcrun', ['stapler', 'staple', event.file], { stdio: 'inherit' });
  execFileSync('/usr/bin/xcrun', ['stapler', 'validate', event.file], { stdio: 'inherit' });
  execFileSync('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', '--verbose=2', event.file], { stdio: 'inherit' });
}

function afterAllArtifactBuild(result) {
  if (process.platform !== 'darwin' || isUnsigned(result.configuration)) return [];
  const dmgs = result.artifactPaths.filter(file => file.endsWith('.dmg'));
  const zips = result.artifactPaths.filter(file => file.endsWith('.zip'));
  // Use this build's artifacts, never stale files left in release/ by another architecture/version.
  for (const zip of zips) {
    const dmg = dmgs.find(file => file === zip.replace(/-mac\.zip$/, '.dmg'));
    if (!dmg) throw new Error(`[notarization] Missing matching DMG for ${zip}`);
    execFileSync(process.execPath, [gate, zip, dmg], { stdio: 'inherit' });
  }
  return [];
}

module.exports = { beforePack, afterSign, artifactBuildCompleted, afterAllArtifactBuild };
