'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

// Never follow directory links while walking. Check both lexical and resolved
// targets, so an internal link cannot escape through another link in its chain.
function verifyLinks(directory) {
  const root = fs.realpathSync(directory);
  function walk(current) {
    for (const name of fs.readdirSync(current)) {
      const file = path.join(current, name);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        if (path.isAbsolute(target) || !inside(root, path.resolve(path.dirname(file), target))) {
          throw new Error(`Non-portable symlink: ${file} -> ${target}`);
        }
        let resolved;
        try { resolved = fs.realpathSync(file); }
        catch (_) { throw new Error(`Dangling or cyclic symlink: ${file} -> ${target}`); }
        if (!inside(root, resolved)) throw new Error(`Escaping symlink: ${file} -> ${target}`);
      } else if (stat.isDirectory()) walk(file);
    }
  }
  walk(root);
}

function copyBundle(source, destination) {
  verifyLinks(source);
  fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
  verifyLinks(destination);
}

function verifyMacArchitecture(bundle, arch, run = execFileSync) {
  const binary = path.join(bundle, 'flops-core');
  const slices = String(run('/usr/bin/lipo', ['-archs', binary], { encoding: 'utf8' })).trim().split(/\s+/);
  const expected = arch === 'x64' ? 'x86_64' : arch;
  if (!slices.includes(expected)) throw new Error(`Core architecture mismatch: need ${expected}, got ${slices.join(', ')}`);
}

function verifyCertifiBundle(bundle) {
  const root = fs.realpathSync(bundle);
  const caPath = path.join(root, '_internal', 'certifi', 'cacert.pem');
  if (!fs.existsSync(caPath)) {
    throw new Error(`Missing bundled certifi CA file: ${caPath}`);
  }
  const resolved = fs.realpathSync(caPath);
  if (!inside(root, resolved)) {
    throw new Error(`Bundled certifi CA file escapes bundle: ${caPath} -> ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size < 1024) {
    throw new Error(`Invalid bundled certifi CA file (size=${stat.size}): ${resolved}`);
  }
  const content = fs.readFileSync(resolved, 'utf8');
  if (!content.includes('-----BEGIN CERTIFICATE-----') || !content.includes('-----END CERTIFICATE-----')) {
    throw new Error(`Bundled certifi CA file does not contain PEM certificates: ${resolved}`);
  }
  return resolved;
}

module.exports = { verifyLinks, copyBundle, verifyMacArchitecture, verifyCertifiBundle };
