const {test}=require('node:test');
const assert=require('node:assert/strict');
const {registerNativeScroll}=require('../main/nativeScroll');
function setup(platform='darwin', failure=false) {
  const handlers={};let callback,stopped=false,attached=false;const sent=[];
  const wc={mainFrame:{},isDestroyed:()=>false,getZoomFactor:()=>2,send:(...args)=>sent.push(args)};
  const win={webContents:wc,webContentsView:{},contentView:{children:[]},isDestroyed:()=>false,isVisible:()=>true,getNativeWindowHandle:()=>Buffer.alloc(8)};
  const app={once:(name,cb)=>handlers[name]=cb};
  const service=registerNativeScroll({app,ipcMain:{on:(name,cb)=>handlers[name]=cb,handle:(name,cb)=>handlers[name]=cb},getMainWindow:()=>win,platform,
    load:()=>{if(failure)throw Error('fixture missing binary');return{start:cb=>{callback=cb;return true;},stop:()=>{stopped=true;},setWindow:()=>{attached=true;return 7;}};}});
  return {service,handlers,wc,win,sent,event:data=>callback({windowNumber:7,...data}),get stopped(){return stopped;},get attached(){return attached;}};
}
test('main-frame-only capability and coordinates; overlay/native windows do not leak',()=>{
  const f=setup();const event={sender:f.wc,senderFrame:f.wc.mainFrame};f.handlers['native-scroll:available'](event);assert.equal(event.returnValue,true);
  const other={sender:{},senderFrame:{}};f.handlers['native-scroll:available'](other);assert.equal(other.returnValue,false);
  f.service.attach(f.win);assert.equal(f.attached,true);
  f.event({clientX:20,clientY:30,deltaX:4,deltaY:6});assert.equal(f.sent[0][1].clientX,10);assert.equal(f.sent[0][1].deltaY,3);
  f.win.contentView.children=[{getBounds:()=>({x:0,y:0,width:100,height:100})}];
  f.event({clientX:20,clientY:30});assert.equal(f.sent.length,1);
  f.handlers['will-quit']();assert.equal(f.stopped,true);
});
test('Windows and native load failures expose unavailable without throwing',()=>{
  for(const f of [setup('win32'),setup('darwin',true)]) {
    assert.equal(f.service.available,false);f.service.attach(f.win);assert.equal(f.attached,false);
  }
});
test('binary unpacking and release safety gates remain configured',()=>{
  const config=require('../package.json');
  assert.ok(config.build.asarUnpack.includes('native/scroll/bin/**/*.node'));
  assert.ok(config.build.files.includes('native/scroll/bin/**/*.node'));
  assert.equal(config.build.mac.hardenedRuntime,true);
  assert.equal(config.build.mac.forceCodeSigning,true);
  assert.equal(config.build.mac.notarize,true);
  assert.equal(config.build.afterSign,'scripts/mac-notarization.cjs');
  assert.match(config.scripts.prestart,/build-native-scroll/);
});
