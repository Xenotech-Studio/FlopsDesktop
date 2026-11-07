const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
function buildWindowsSystemVolume(arch = process.arch) {
  if (process.platform !== 'win32') return;
  if (arch !== 'x64') throw Error('Unsupported Windows volume architecture');
  const out = path.resolve(__dirname, '../native/system-volume/bin', arch);
  fs.mkdirSync(out, { recursive: true });
  if (!process.env.INCLUDE) {
    const locator = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
    const install = execFileSync(locator, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], {encoding:'utf8'}).trim();
    const setup = path.join(install, 'VC/Auxiliary/Build/vcvars64.bat');
    const env = require('node:child_process').execSync('call "' + setup + '" >nul && set', {encoding:'utf8', shell:'cmd.exe'});
    for (const line of env.split(/\r?\n/)) { const i=line.indexOf('='); if(i>0) process.env[line.slice(0,i)]=line.slice(i+1); }
  }
  execFileSync('cl.exe', ['/nologo', '/std:c++17', '/EHsc', '/MT', '/O2', path.resolve(__dirname, '../native/system-volume/windows.cc'), '/Fe:' + path.join(out, 'system-volume.exe'), '/Fo:' + path.join(out, 'volume.obj'), '/link', 'ole32.lib', '/SUBSYSTEM:CONSOLE'], { stdio: 'inherit', windowsHide: true });
}
module.exports = { buildWindowsSystemVolume };
if (require.main === module) buildWindowsSystemVolume(process.argv[2]);
