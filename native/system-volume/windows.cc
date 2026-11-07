#include <windows.h>
#include <mmdeviceapi.h>
#include <endpointvolume.h>
#include <wrl/client.h>
#include <iostream>
#include <iomanip>
#include <string>
#include <cmath>
using Microsoft::WRL::ComPtr;
static void check(HRESULT hr) { if(FAILED(hr)) throw hr; }
int wmain(int argc, wchar_t** argv) {
  HRESULT init=CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  if(FAILED(init)) return 1;
  int result=0;
  try {
    ComPtr<IMMDeviceEnumerator> enumerator;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator),nullptr,CLSCTX_INPROC_SERVER,IID_PPV_ARGS(&enumerator)));
    if(argc==4 && std::wstring(argv[1])==L"set") {
      wchar_t* end=nullptr; float value=wcstof(argv[3],&end);
      if(!end || *end || !std::isfinite(value) || value<0 || value>1) throw E_INVALIDARG;
      ComPtr<IMMDevice> device; check(enumerator->GetDevice(argv[2],&device));
      ComPtr<IAudioEndpointVolume> volume; check(device->Activate(__uuidof(IAudioEndpointVolume),CLSCTX_INPROC_SERVER,nullptr,&volume));
      check(volume->SetMasterVolumeLevelScalar(value,nullptr));
      float actual; check(volume->GetMasterVolumeLevelScalar(&actual));
      if(std::fabs(actual-value)>1e-6f) throw E_FAIL;
    } else if(argc==2 && std::wstring(argv[1])==L"snapshot") {
      ComPtr<IMMDevice> current; LPWSTR currentId=nullptr;
      if(SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender,eConsole,&current))) check(current->GetId(&currentId));
      std::wstring defaultId=currentId?currentId:L""; CoTaskMemFree(currentId);
      ComPtr<IMMDeviceCollection> devices; check(enumerator->EnumAudioEndpoints(eRender,DEVICE_STATE_ACTIVE,&devices));
      UINT count; check(devices->GetCount(&count));
      for(UINT i=0;i<count;i++) {
        ComPtr<IMMDevice> device; if(FAILED(devices->Item(i,&device))) continue;
        ComPtr<IAudioEndpointVolume> volume;
        if(FAILED(device->Activate(__uuidof(IAudioEndpointVolume),CLSCTX_INPROC_SERVER,nullptr,&volume))) continue;
        float value; BOOL muted;
        if(FAILED(volume->GetMasterVolumeLevelScalar(&value)) || FAILED(volume->GetMute(&muted))) continue;
        LPWSTR id=nullptr; if(FAILED(device->GetId(&id))) continue;
        // Encode UTF-16 endpoint IDs as hex: no locale or delimiter ambiguity.
        for(const wchar_t* p=id;*p;p++) std::cout<<std::hex<<std::setw(4)<<std::setfill('0')<<unsigned(*p);
        std::cout<<'\t'<<std::dec<<std::setprecision(9)<<value<<'\t'<<bool(muted)<<'\t'<<(defaultId==id)<<'\n';
        CoTaskMemFree(id);
      }
    } else throw E_INVALIDARG;
  } catch(...) { result=1; }
  CoUninitialize(); return result;
}
