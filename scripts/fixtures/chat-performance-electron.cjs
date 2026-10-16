const {
  app,
  BrowserWindow,
  session
} = require('electron');
const fs = require('fs');
const out = process.argv[2];
const scenario = process.argv[3] || 'editors';
const label = process.argv[4] || scenario;
app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest({
    urls: ['http://*/*', 'https://*/*']
  }, (d, cb) => cb({
    cancel: true
  }));
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      backgroundThrottling: false
    }
  });
  const wc = win.webContents;
  wc.on('console-message', (_e, l, m) => {
    if (l >= 2) console.error(m.slice(0, 500));
  });
  await win.loadFile(out + '/index.html');
  const js = s => wc.executeJavaScript(s);
  if (scenario === 'ready') { console.log(JSON.stringify(await js('testEmptyReady()'))); app.exit(0); return; }
  await js(scenario === 'editors' ? 'mountEditors()' : scenario === 'runtime' ? 'mountRuntime()' : 'mountList()');
  await new Promise(r => setTimeout(r, 1800));
  const regression = await js(scenario === 'editors' ? 'testCollaboration()' : scenario === 'runtime' ? '({fixturePanels:43})' : 'testList()');
  await new Promise(r => setTimeout(r, 500));
  await js(`window.renders=[];window.panelRenders=0;window.samples=[];window.obs=new PerformanceObserver(l=>{for(const e of l.getEntries())samples.push({name:e.name,type:e.entryType,duration:e.duration,start:e.startTime})});obs.observe({entryTypes:['measure','longtask']});`);
  wc.debugger.attach('1.3');
  const trace = [];
  let finish;
  wc.debugger.on('message', (_e, m, p) => {
    if (m === 'Tracing.dataCollected') trace.push(...p.value);
    if (m === 'Tracing.tracingComplete') finish?.();
  });
  await wc.debugger.sendCommand('Profiler.enable');
  await wc.debugger.sendCommand('Profiler.start');
  await wc.debugger.sendCommand('Tracing.start', {
    categories: 'devtools.timeline,blink.user_timing',
    transferMode: 'ReportEvents'
  });
  if (scenario === 'runtime') await js('window.pollTimer=setInterval(pollRuntime,8000)');
  if (scenario === 'list') await js('scrollList()');else await new Promise(r => setTimeout(r, 20000));
  const {
    profile
  } = await wc.debugger.sendCommand('Profiler.stop');
  const data = await js('clearInterval(window.pollTimer);obs.disconnect();({renders,samples,panelRenders})');
  if (scenario === 'list') regression.prepend = await js('testPrepend()');
  const done = new Promise(r => finish = r);
  await wc.debugger.sendCommand('Tracing.end');
  await done;
  const base = out + '/' + label;
  fs.writeFileSync(base + '.trace.json', JSON.stringify({
    traceEvents: trace
  }));
  fs.writeFileSync(base + '.cpuprofile', JSON.stringify(profile));
  fs.writeFileSync(base + '.json', JSON.stringify({
    regression,
    ...data
  }));
  const result = {
    regression,
    panelRenders: data.panelRenders,
    commits: data.renders.length,
    renderTotal: data.renders.reduce((s, x) => s + x.duration, 0),
    longtasks: data.samples.filter(x => x.type === 'longtask').map(x => x.duration)
  };
  console.log(JSON.stringify(result));
  if (data.renders.length || data.panelRenders) throw Error('unexpected idle/scroll render regression');
  await js('unmount()');
  app.exit(0);
}).catch(e => {
  console.error(e);
  app.exit(1);
});
