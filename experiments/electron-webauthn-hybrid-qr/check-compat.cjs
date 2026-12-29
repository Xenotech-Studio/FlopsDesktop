#!/usr/bin/env node
'use strict';

/**
 * One-click standalone compatibility checker for the isolated experimental
 * Electron WebAuthn hybrid QR (caBLEv2) patch.
 *
 * Design guarantees:
 * - Never modifies node_modules, package.json, or the main repo working tree.
 * - Fetches ONLY the tiny upstream files listed in contract.json (~25 KB total)
 *   into an isolated temp directory, OR reads a local `--upstream-dir`.
 * - Verifies BOTH interface contract symbols AND real `git apply --check`.
 * - Clearly distinguishes "patch-apply + contract check" from compilation / real-device test.
 * - On failure: returns non-zero exit code + explicit fallback advice (disable ONLY the
 *   experimental hybrid QR switch; NEVER block normal official Electron upgrades!).
 *
 * Usage:
 *   node experiments/electron-webauthn-hybrid-qr/check-compat.cjs --electron-version v45.0.0
 *   node experiments/electron-webauthn-hybrid-qr/check-compat.cjs --electron-version main --json
 *   node experiments/electron-webauthn-hybrid-qr/check-compat.cjs --upstream-dir /path/to/electron --chromium-dir /path/to/chromium
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const EXP_DIR = __dirname;
const CONTRACT_PATH = path.join(EXP_DIR, 'contract.json');

function parseArgs(argv) {
  const opts = {
    electronVersion: 'v45.0.0',
    chromiumTag: '',
    upstreamDir: '',
    chromiumDir: '',
    json: false,
    skipChromium: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--electron-version' && argv[i + 1]) opts.electronVersion = argv[++i];
    else if (a === '--chromium-tag' && argv[i + 1]) opts.chromiumTag = argv[++i];
    else if (a === '--upstream-dir' && argv[i + 1]) opts.upstreamDir = path.resolve(argv[++i]);
    else if (a === '--chromium-dir' && argv[i + 1]) opts.chromiumDir = path.resolve(argv[++i]);
    else if (a === '--json') opts.json = true;
    else if (a === '--skip-chromium') opts.skipChromium = true;
  }
  return opts;
}

function fetchText(url) {
  return execFileSync('curl', ['-fsSL', '--max-time', '20', url], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseChromiumVersionFromDeps(depsText) {
  const m = String(depsText || '').match(/'chromium_version'\s*:\s*\n?\s*'([^']+)'/);
  return m ? m[1].trim() : '';
}

function checkSymbols(content, requiredSymbols) {
  const missing = [];
  for (const sym of requiredSymbols || []) {
    if (!content.includes(sym)) missing.push(sym);
  }
  return missing;
}

function runCompatCheck(opts = parseArgs(process.argv.slice(2))) {
  const contract = JSON.parse(fs.readFileSync(CONTRACT_PATH, 'utf8'));
  const patchPath = path.resolve(EXP_DIR, contract.patchFile);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-hybrid-qr-compat-'));

  const report = {
    experiment: contract.experiment,
    target: opts.upstreamDir
      ? { mode: 'local-dir', upstreamDir: opts.upstreamDir }
      : { mode: 'upstream-ref', electronRef: opts.electronVersion },
    resolvedChromiumTag: opts.chromiumTag || '',
    contractCheck: { ok: true, electronFiles: [], chromiumHeaders: [] },
    patchApplyCheck: { ok: false, error: '' },
    overallStatus: 'INCOMPATIBLE',
    verificationBoundary:
      'NOTE: patch-apply and header-symbol compatibility ONLY. Does NOT verify full C++ compilation, linking, or real iPhone BLE/caBLEv2 handshake.',
    fallbackGuidance:
      'On any incompatibility, keep FLOPS_EXPERIMENTAL_WEBAUTHN_HYBRID_QR disabled (default OFF) and upgrade official Electron normally. All other authenticators remain unaffected.',
  };

  try {
    // 1. Acquire exact Electron files into isolated git sandbox.
    const gitRoot = path.join(workDir, 'electron');
    fs.mkdirSync(gitRoot, { recursive: true });

    for (const entry of contract.electronFiles) {
      let content = '';
      let fetchError = '';
      try {
        if (opts.upstreamDir) {
          const src = path.join(opts.upstreamDir, entry.path);
          if (!fs.existsSync(src)) throw new Error(`missing_file:${entry.path}`);
          content = fs.readFileSync(src, 'utf8');
        } else {
          const url = `https://raw.githubusercontent.com/electron/electron/${encodeURIComponent(opts.electronVersion)}/${entry.path}`;
          content = fetchText(url);
        }
      } catch (err) {
        fetchError = err?.message || 'fetch_failed';
      }

      if (fetchError) {
        report.contractCheck.ok = false;
        report.contractCheck.electronFiles.push({ path: entry.path, ok: false, error: fetchError });
        continue;
      }

      const dest = path.join(gitRoot, entry.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content, 'utf8');
      const missingSymbols = checkSymbols(content, entry.requiredSymbols);
      const ok = missingSymbols.length === 0;
      if (!ok) report.contractCheck.ok = false;
      report.contractCheck.electronFiles.push({ path: entry.path, ok, missingSymbols });
    }

    // 2. Optionally resolve Chromium version from DEPS and verify Chromium header contract.
    if (!opts.skipChromium) {
      let chromiumTag = opts.chromiumTag;
      if (!chromiumTag && !opts.chromiumDir) {
        try {
          const depsText = opts.upstreamDir
            ? fs.readFileSync(path.join(opts.upstreamDir, 'DEPS'), 'utf8')
            : fetchText(`https://raw.githubusercontent.com/electron/electron/${encodeURIComponent(opts.electronVersion)}/DEPS`);
          chromiumTag = parseChromiumVersionFromDeps(depsText);
        } catch {}
      }
      report.resolvedChromiumTag = chromiumTag || (opts.chromiumDir ? 'local-chromium-dir' : '');

      if (opts.chromiumDir || chromiumTag) {
        for (const entry of contract.chromiumHeaders) {
          let content = '';
          let errMsg = '';
          try {
            if (opts.chromiumDir) {
              const src = path.join(opts.chromiumDir, entry.path);
              if (!fs.existsSync(src)) throw new Error(`missing_file:${entry.path}`);
              content = fs.readFileSync(src, 'utf8');
            } else {
              const url = `https://chromium.googlesource.com/chromium/src/+/refs/tags/${encodeURIComponent(chromiumTag)}/${entry.path}?format=TEXT`;
              content = Buffer.from(fetchText(url).trim(), 'base64').toString('utf8');
            }
          } catch (err) {
            errMsg = err?.message || 'chromium_fetch_failed';
          }
          if (errMsg) {
            report.contractCheck.ok = false;
            report.contractCheck.chromiumHeaders.push({ path: entry.path, ok: false, error: errMsg });
            continue;
          }
          const missingSymbols = checkSymbols(content, entry.requiredSymbols);
          const ok = missingSymbols.length === 0;
          if (!ok) report.contractCheck.ok = false;
          report.contractCheck.chromiumHeaders.push({ path: entry.path, ok, missingSymbols });
        }
      }
    }

    // 3. Run real `git apply --check` against the isolated upstream files.
    if (report.contractCheck.electronFiles.every((f) => !f.error)) {
      execFileSync('git', ['init', '-q'], { cwd: gitRoot, stdio: 'pipe' });
      try {
        execFileSync('git', ['apply', '--check', patchPath], { cwd: gitRoot, encoding: 'utf8', stdio: 'pipe' });
        report.patchApplyCheck = { ok: true, error: '' };
      } catch (err) {
        report.patchApplyCheck = {
          ok: false,
          error: String(err?.stderr || err?.message || 'git_apply_failed').trim(),
        };
      }
    } else {
      report.patchApplyCheck = { ok: false, error: 'skipped_missing_upstream_files' };
    }

    if (report.contractCheck.ok && report.patchApplyCheck.ok) {
      report.overallStatus = 'COMPATIBLE';
    } else if (report.contractCheck.ok && !report.patchApplyCheck.ok) {
      report.overallStatus = 'NEEDS_REBASE';
    } else {
      report.overallStatus = 'INCOMPATIBLE';
    }

    return report;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  const opts = parseArgs(process.argv.slice(2));
  const report = runCompatCheck(opts);
  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    console.log(`=== Electron WebAuthn Hybrid QR Compat Check: ${report.overallStatus} ===`);
    console.log('Target:', JSON.stringify(report.target), '| Chromium:', report.resolvedChromiumTag || '(skipped)');
    console.log('Contract check:', report.contractCheck.ok ? 'PASS' : 'FAIL');
    for (const f of [...report.contractCheck.electronFiles, ...report.contractCheck.chromiumHeaders]) {
      console.log(`  - ${f.path}: ${f.ok ? 'OK' : 'FAIL'} ${f.error || (f.missingSymbols?.length ? `missing=${f.missingSymbols.join(',')}` : '')}`);
    }
    console.log('git apply --check:', report.patchApplyCheck.ok ? 'PASS' : `FAIL (${report.patchApplyCheck.error})`);
    console.log(report.verificationBoundary);
    if (report.overallStatus !== 'COMPATIBLE') {
      console.log('Fallback:', report.fallbackGuidance);
    }
  }
  if (report.overallStatus !== 'COMPATIBLE') {
    process.exitCode = 1;
  }
}

module.exports = { runCompatCheck, parseChromiumVersionFromDeps };
