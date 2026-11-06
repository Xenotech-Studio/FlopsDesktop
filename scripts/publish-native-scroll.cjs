'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Never overwrite an existing mapped Mach-O inode. macOS may retain its old
// page-signature state even when codesign verifies the new bytes on disk.
// Sign a fresh sibling, verify it, then atomically replace the pathname.
// This is a build-time ad-hoc signature only. electron-builder signs the copied
// release module again with the same Developer ID as the application.
function publishNativeScroll(source, target, run = execFileSync) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), '.scroll-stage-'));
  const stagedFile = path.join(stage, 'scroll_monitor.node');
  try {
    fs.copyFileSync(source, stagedFile, fs.constants.COPYFILE_EXCL);
    run('/usr/bin/codesign', ['--force', '--sign', '-', '--timestamp=none', stagedFile], { stdio: 'inherit' });
    run('/usr/bin/codesign', ['--verify', '--strict', '--verbose=2', stagedFile], { stdio: 'inherit' });
    fs.renameSync(stagedFile, target);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
module.exports = { publishNativeScroll };
