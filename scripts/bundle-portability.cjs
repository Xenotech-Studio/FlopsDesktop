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

module.exports = { verifyLinks, copyBundle, verifyMacArchitecture };
