'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
function buildVoiceCapture() {
  if (process.platform !== 'darwin') throw new Error('Swift voice capture must be built on macOS');
  const root = path.resolve(__dirname, '..');
  const output = path.join(root, 'build', 'voice-capture');
  fs.mkdirSync(output, { recursive: true });
  const slices = ['arm64', 'x86_64'].map(arch => {
    const file = path.join(output, `capture-${arch}`);
    execFileSync('xcrun', ['swiftc', '-O', '-target', `${arch}-apple-macosx12.0`,
      path.join(root, 'native/voice-capture/main.swift'), '-o', file], { stdio: 'inherit' });
    return file;
  });
  const binary = path.join(output, 'flops-voice-capture');
  execFileSync('xcrun', ['lipo', '-create', ...slices, '-output', binary], { stdio: 'inherit' });
  const archs = execFileSync('xcrun', ['lipo', '-archs', binary], { encoding: 'utf8' }).trim().split(/\s+/);
  if (!['arm64', 'x86_64'].every(arch => archs.includes(arch))) throw new Error('Missing helper architecture');
  fs.chmodSync(binary, 0o755);
  return binary;
}
if (require.main === module && process.platform === 'darwin') buildVoiceCapture();
module.exports = { buildVoiceCapture };
