#import <AppKit/AppKit.h>
#include <napi.h>
#include <memory>
#include <cstring>
#include <cstdlib>

// Main-process, application-local observation only. Never suppress NSEvents.
static id monitor = nil;
static __weak NSView* targetView = nil;
static Napi::ThreadSafeFunction callback;
static bool collectTiming = false;
struct Sample {
  bool magnify, precise, control, meta;
  NSUInteger phase, momentum;
  double dx, dy, wheelY, magnification, x, y, timestamp;
  NSInteger windowNumber;
};
static void Stop() {
  targetView = nil;
  if (monitor == nil) return;
  [NSEvent removeMonitor:monitor]; monitor = nil;
  callback.Release();
}
static Napi::Value SetWindow(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (![NSThread isMainThread] || info.Length() != 1 || !info[0].IsBuffer()) {
    Napi::TypeError::New(env, "Expected main-thread NSView handle").ThrowAsJavaScriptException(); return env.Undefined();
  }
  auto bytes = info[0].As<Napi::Buffer<uint8_t>>();
  if (bytes.Length() != sizeof(void*)) {
    Napi::TypeError::New(env, "Invalid NSView handle size").ThrowAsJavaScriptException(); return env.Undefined();
  }
  void* pointer = nullptr; std::memcpy(&pointer, bytes.Data(), sizeof(pointer));
  targetView = (__bridge NSView*)pointer;
  return Napi::Number::New(env, targetView.window.windowNumber);
}
static Napi::Value Start(const Napi::CallbackInfo& info) {
  auto env = info.Env();
  if (![NSThread isMainThread] || info.Length() != 1 || !info[0].IsFunction() || monitor != nil) {
    Napi::Error::New(env, "Expected one main-thread callback and no active monitor").ThrowAsJavaScriptException(); return env.Undefined();
  }
  callback = Napi::ThreadSafeFunction::New(env, info[0].As<Napi::Function>(), "Flops native scroll", 0, 1);
  collectTiming = std::getenv("FLOPS_SCROLL_PERF") != nullptr;
  monitor = [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskScrollWheel | NSEventMaskMagnify) handler:^NSEvent*(NSEvent* event) {
    NSView* view = targetView;
    if (!view || !view.window || event.window != view.window) return event;
    const bool magnify = event.type == NSEventTypeMagnify;
    NSPoint point = [view convertPoint:event.locationInWindow fromView:nil];
    const double clientY = view.isFlipped ? point.y : NSHeight(view.bounds) - point.y;
    CGEventRef cg = magnify ? nullptr : event.CGEvent;
    // Chromium's wheel normalization, NOT device detection: continuous point
    // deltas; discrete Cocoa deltaY * 40. DOM wheel uses the opposite sign.
    double wheelY = magnify ? 0 : cg && CGEventGetIntegerValueField(cg, kCGScrollWheelEventIsContinuous)
      ? CGEventGetIntegerValueField(cg, kCGScrollWheelEventPointDeltaAxis1) : event.deltaY * 40.0;
    auto* sample = new Sample{magnify, !magnify && event.hasPreciseScrollingDeltas,
      bool(event.modifierFlags & NSEventModifierFlagControl), bool(event.modifierFlags & NSEventModifierFlagCommand),
      event.phase, magnify ? 0 : event.momentumPhase,
      magnify ? 0 : event.scrollingDeltaX, magnify ? 0 : event.scrollingDeltaY,
      -wheelY, magnify ? event.magnification : 0, point.x, clientY, event.timestamp, event.windowNumber};
    auto status = callback.NonBlockingCall(sample, [](Napi::Env env, Napi::Function fn, Sample* raw) {
      std::unique_ptr<Sample> sample(raw);
      if (env == nullptr) return;
      auto value = Napi::Object::New(env);
      value.Set("kind", sample->magnify ? "magnify" : "wheel");
      value.Set("hasPrecise", sample->precise);
      value.Set("phase", double(sample->phase)); value.Set("momentumPhase", double(sample->momentum));
      value.Set("deltaX", sample->dx); value.Set("deltaY", sample->dy);
      value.Set("wheelDeltaY", sample->wheelY); value.Set("magnification", sample->magnification);
      value.Set("clientX", sample->x); value.Set("clientY", sample->y);
      value.Set("ctrlKey", sample->control); value.Set("metaKey", sample->meta);
      value.Set("timestamp", sample->timestamp);
      // Diagnostic only: same AppKit uptime clock as NSEvent.timestamp; do not
      // subtract renderer performance.now() from an NSEvent timestamp.
      if (collectTiming) {
        value.Set("nativeToMainMs", (NSProcessInfo.processInfo.systemUptime - sample->timestamp) * 1000.0);
      }
      value.Set("windowNumber", double(sample->windowNumber));
      fn.Call({value});
    });
    if (status != napi_ok) delete sample;
    return event;
  }];
  if (monitor == nil) { callback.Release(); Napi::Error::New(env, "Local monitor registration failed").ThrowAsJavaScriptException(); }
  return Napi::Boolean::New(env, monitor != nil);
}
static Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("start", Napi::Function::New(env, Start));
  exports.Set("setWindow", Napi::Function::New(env, SetWindow));
  exports.Set("setTimingEnabled", Napi::Function::New(env, [](const Napi::CallbackInfo& info) {
    collectTiming = info.Length() == 1 && info[0].IsBoolean() && info[0].As<Napi::Boolean>().Value();
    return info.Env().Undefined();
  }));
  exports.Set("stop", Napi::Function::New(env, [](const Napi::CallbackInfo& info) { Stop(); return info.Env().Undefined(); }));
  env.AddCleanupHook([]() { Stop(); });
  return exports;
}
NODE_API_MODULE(scroll_monitor, Init)
