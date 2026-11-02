'use strict';
// Read-only verification. Never launches the application or modifies signatures.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses');

async function verifyApp(appPath, { readFuses = getCurrentFuseWire, run = execFileSync, platform = process.platform } = {}) {
  const wire = await readFuses(appPath);
  if (wire[FuseV1Options.EnableCookieEncryption] !== 49) throw new Error('Cookie encryption fuse is not enabled');
  if (platform === 'darwin') {
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', appPath], { stdio: 'pipe' });
    run('/usr/sbin/spctl', ['--assess', '--type', 'execute', appPath], { stdio: 'pipe' });
    run('/usr/bin/xcrun', ['stapler', 'validate', appPath], { stdio: 'pipe' });
  } else if (platform === 'win32') {
    // An executable is accepted only after Authenticode verification by the caller's signing tool.
    throw new Error('Windows release signature verification must be configured before using this gate');
  }
}
async function main(args) {
  const [artifact, dmg] = args;
  if (!artifact) throw new Error('Usage: node scripts/verify-browser-release.cjs <app-or-zip> [dmg]');
  if (artifact.endsWith('.zip')) {
    if (process.platform !== 'darwin') throw new Error('Verify macOS artifacts on macOS');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-release-verification-'));
    try {
      execFileSync('/usr/bin/ditto', ['-x', '-k', path.resolve(artifact), directory], { stdio: 'pipe' });
      const apps = fs.readdirSync(directory).filter(name => name.endsWith('.app'));
      if (apps.length !== 1) throw new Error('Archive must contain exactly one application');
      await verifyApp(path.join(directory, apps[0]));
      if (!dmg) throw new Error('DMG is required for macOS publishing');
      execFileSync('/usr/bin/xcrun', ['stapler', 'validate', path.resolve(dmg)], { stdio: 'pipe' });
      execFileSync('/usr/sbin/spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', path.resolve(dmg)], { stdio: 'pipe' });
    } finally {
      // Only our newly created extraction directory, never an installed app/profile.
      fs.rmSync(directory, { recursive: true, force: true });
    }
  } else await verifyApp(path.resolve(artifact));
  console.log('PASS Cookie encryption fuse, signature and notarization');
}
module.exports = { verifyApp };
if (require.main === module) main(process.argv.slice(2)).catch(() => {
  console.error('Release security verification failed: check Cookie fuse, signature and notarization. No upload permitted.');
  process.exitCode = 1;
});
