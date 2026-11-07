#include <node_api.h>
#include <CoreAudio/CoreAudio.h>
#include <CoreFoundation/CoreFoundation.h>
#include <vector>
#include <cmath>
#include <thread>
#include <chrono>

static AudioObjectPropertyAddress addr(AudioObjectPropertySelector s, UInt32 channel=0,
    AudioObjectPropertyScope scope=kAudioDevicePropertyScopeOutput) { return {s,scope,channel}; }
template<class T> static bool read(AudioObjectID id, AudioObjectPropertyAddress a, T &v) {
  UInt32 size=sizeof(v); return AudioObjectGetPropertyData(id,&a,0,nullptr,&size,&v)==noErr;
}
static napi_value num(napi_env e,double n) { napi_value v; napi_create_double(e,n,&v); return v; }
static void put(napi_env e,napi_value o,const char* k,napi_value v) { napi_set_named_property(e,o,k,v); }
static napi_value Snapshot(napi_env e,napi_callback_info) {
  auto a=addr(kAudioHardwarePropertyDevices,0,kAudioObjectPropertyScopeGlobal); UInt32 size=0;
  if(AudioObjectGetPropertyDataSize(kAudioObjectSystemObject,&a,0,nullptr,&size)!=noErr) { napi_throw_error(e,nullptr,"device-list"); return nullptr; }
  std::vector<AudioDeviceID> ids(size/sizeof(AudioDeviceID));
  if(AudioObjectGetPropertyData(kAudioObjectSystemObject,&a,0,nullptr,&size,ids.data())!=noErr) { napi_throw_error(e,nullptr,"device-list"); return nullptr; }
  AudioDeviceID current=0; read(kAudioObjectSystemObject,addr(kAudioHardwarePropertyDefaultOutputDevice,0,kAudioObjectPropertyScopeGlobal),current);
  napi_value result; napi_create_array(e,&result); uint32_t index=0;
  for(auto id:ids) {
    CFStringRef uid=nullptr;
    if(!read(id,addr(kAudioDevicePropertyDeviceUID,0,kAudioObjectPropertyScopeGlobal),uid)||!uid) continue;
    char text[2048]; bool valid=CFStringGetCString(uid,text,sizeof(text),kCFStringEncodingUTF8); CFRelease(uid); if(!valid) continue;
    // Only master scalar devices are supported. Channel-only/fixed-volume outputs safely skip ducking.
    auto scalar=addr(kAudioDevicePropertyVolumeScalar); Boolean writable=false; Float32 value;
    if(!AudioObjectHasProperty(id,&scalar)||AudioObjectIsPropertySettable(id,&scalar,&writable)!=noErr||!writable||!read(id,scalar,value)) continue;
    UInt32 mute=0; if(!read(id,addr(kAudioDevicePropertyMute),mute)) continue; // unknown mute => skip
    napi_value o,u,b; napi_create_object(e,&o); napi_create_string_utf8(e,text,NAPI_AUTO_LENGTH,&u);
    put(e,o,"uid",u); put(e,o,"id",num(e,id)); put(e,o,"value",num(e,value));
    napi_get_boolean(e,mute!=0,&b); put(e,o,"muted",b);
    napi_get_boolean(e,id==current,&b); put(e,o,"default",b);
    napi_set_element(e,result,index++,o);
  }
  return result;
}
static napi_value Set(napi_env e,napi_callback_info info) {
  size_t argc=2; napi_value argv[2]; napi_get_cb_info(e,info,&argc,argv,nullptr,nullptr);
  uint32_t id; double value;
  if(argc!=2||napi_get_value_uint32(e,argv[0],&id)!=napi_ok||napi_get_value_double(e,argv[1],&value)!=napi_ok||!std::isfinite(value)||value<0||value>1) {
    napi_throw_type_error(e,nullptr,"invalid-volume"); return nullptr;
  }
  Float32 scalar=value; auto a=addr(kAudioDevicePropertyVolumeScalar);
  if(AudioObjectSetPropertyData(id,&a,0,nullptr,sizeof(scalar),&scalar)!=noErr) { napi_throw_error(e,nullptr,"set-volume"); return nullptr; }
  // HAL setters may complete asynchronously and scalar/dB conversion can round
  // by a few Float32 ULPs. Match the controller tolerance, not bitwise equality.
  for (int attempt=0; attempt<50; ++attempt) {
    Float32 actual;
    if(read(id,a,actual) && std::fabs(actual-scalar)<=1e-6f) { napi_value v; napi_get_undefined(e,&v); return v; }
    std::this_thread::sleep_for(std::chrono::milliseconds(2));
  }
  napi_throw_error(e,nullptr,"volume-readback-unconfirmed"); return nullptr;
}
static napi_value Init(napi_env e,napi_value exports) {
  napi_property_descriptor p[]={{"snapshot",nullptr,Snapshot,nullptr,nullptr,nullptr,napi_default,nullptr},
    {"set",nullptr,Set,nullptr,nullptr,nullptr,napi_default,nullptr}};
  napi_define_properties(e,exports,2,p); return exports;
}
NAPI_MODULE(NODE_GYP_MODULE_NAME,Init)
