// Test-only setup. TTS WAVs must already exist; never opens an audio output.
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync, execSync} = require('node:child_process');
const dir = path.resolve(process.argv[2] || 'artifacts/aec-windows');
const locator = path.join(process.env['ProgramFiles(x86)'], 'Microsoft Visual Studio/Installer/vswhere.exe');
const install = execFileSync(locator, ['-latest','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'], {encoding:'utf8'}).trim();
const setup = path.join(install, 'VC/Auxiliary/Build/vcvars64.bat');
for (const line of execSync('call "'+setup+'" >nul && set', {encoding:'utf8',shell:'cmd.exe'}).split(/\r?\n/)) {
  const i=line.indexOf('='); if(i>0) process.env[line.slice(0,i)]=line.slice(i+1);
}
let source = fs.readFileSync(path.resolve('native/system-volume/windows.cc'),'utf8');
source = source.replace('if(argc==4 &&', `if(argc==3 && std::wstring(argv[1])==L"mute-all") {
      ComPtr<IMMDeviceCollection> devices; check(enumerator->EnumAudioEndpoints(eRender,DEVICE_STATE_ACTIVE,&devices));
      UINT count; check(devices->GetCount(&count));
      for(UINT i=0;i<count;i++) {
        ComPtr<IMMDevice> device; check(devices->Item(i,&device));
        ComPtr<IAudioEndpointVolume> volume; check(device->Activate(__uuidof(IAudioEndpointVolume),CLSCTX_INPROC_SERVER,nullptr,&volume));
        check(volume->SetMute(std::wstring(argv[2])==L"1",nullptr));
      }
    } else if(argc==4 && std::wstring(argv[1])==L"mute") {
      ComPtr<IMMDevice> device; check(enumerator->GetDevice(argv[2],&device));
      ComPtr<IAudioEndpointVolume> volume; check(device->Activate(__uuidof(IAudioEndpointVolume),CLSCTX_INPROC_SERVER,nullptr,&volume));
      check(volume->SetMute(std::wstring(argv[3])==L"1",nullptr));
    } else if(argc==4 &&`);
fs.writeFileSync(path.join(dir,'guard.cc'),source);
execFileSync('cl.exe',['/nologo','/std:c++17','/EHsc','/MT','/O2',path.join(dir,'guard.cc'),'/Fe:'+path.join(dir,'guard.exe'),'/Fo:'+path.join(dir,'guard.obj'),'/link','ole32.lib'],{stdio:'inherit',windowsHide:true});
console.log('Built test-only endpoint mute guard');
