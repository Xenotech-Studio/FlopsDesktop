'use strict';
// Opt-in headless Chromium only; never loads Electron or calls the real OS.
// PLAYWRIGHT_MODULE=/absolute/path/to/playwright CHROMIUM_EXECUTABLE=/path/to/headless-shell node scripts/test-cobrowser-external-app-ui.cjs
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { classifyExternalUrl } = require('../main/cobrowserExternalApps');
async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const out = fs.mkdtempSync('/tmp/flops-external-app-ui-');
  const referenceBundle = await buildReference(out);
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
  try {
    for (const dark of [false, true]) for (const width of [480, 280]) {
      const reference = await browser.newPage({viewport:{width,height:460}});
      const appearance = await mountReference(reference, referenceBundle, dark);
      const page = await browser.newPage({ viewport: { width, height: 460 } });
      const preload = fs.readFileSync(path.join(__dirname, '../bridge/cobrowserExternalAppPreload.js'), 'utf8');
      await page.addInitScript({ content: `window.calls=[];window.testResult={status:'handed-off',message:'已交给本机系统处理；无法确认 App 是否实际打开。'};window.require=()=>({ipcRenderer:{invoke:async(channel,value)=>{if(channel==='external-app:details')return ${JSON.stringify({ ...classifyExternalUrl('lark://applink.feishu.cn/client/web_url/open?mode=window&url='+encodeURIComponent('https://example.feishu.cn/docs/'+ 'LongDocumentName'.repeat(24))),...appearance,dark,source:'https://applink.feishu.cn',page:'https://applink.feishu.cn' })};window.calls.push(value);return window.testResult;}}});\n${preload}` });
      await page.goto(pathToFileURL(path.join(__dirname, '../bridge/cobrowser-external-app.html')).href);
      await page.waitForFunction(() => document.getElementById('source').textContent.length > 0);
      assert.equal(await page.locator(':focus').getAttribute('id'), 'cancel');
      const cancelFill = await page.locator('#cancel').evaluate(el => getComputedStyle(el).backgroundColor);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator(':focus').getAttribute('id'), 'accept');
      assert.notEqual(await page.locator('#cancel').evaluate(el => getComputedStyle(el).backgroundColor), cancelFill);
      await page.keyboard.press('Tab');
      assert.equal(await page.locator(':focus').getAttribute('id'), 'cancel');
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator(':focus').getAttribute('id'), 'accept');
      const acceptFill = await page.locator('#accept').evaluate(el => getComputedStyle(el).backgroundColor+'|'+getComputedStyle(el).filter);
      await page.keyboard.press('Shift+Tab');
      assert.equal(await page.locator(':focus').getAttribute('id'), 'cancel');
      assert.notEqual(await page.locator('#accept').evaluate(el => getComputedStyle(el).backgroundColor+'|'+getComputedStyle(el).filter), acceptFill);
      assert(await page.evaluate(() => [...document.querySelectorAll('button')].every(el => {
        const s=getComputedStyle(el); return s.outlineStyle==='none' && s.boxShadow==='none';
      })));
      assert(await page.evaluate(() => [document.documentElement,document.body].every(el => getComputedStyle(el).backgroundColor==='rgba(0, 0, 0, 0)')));
      assert.equal(await page.locator('#protocol').innerText(), 'lark:');
      assert.equal(await page.locator('#accept').isVisible(), true);
      await page.locator('#accept').evaluate(el => el.click()); assert.deepEqual(await page.evaluate(() => window.calls), []);
      assert.equal(await page.evaluate(() => document.querySelector('main').scrollWidth > document.querySelector('main').clientWidth), false);
      assert(await page.evaluate(() => { const r=document.querySelector('footer').getBoundingClientRect(); return r.top>0 && r.bottom < innerHeight-16; }));
      await compareGeometry(reference,page);
      await reference.screenshot({path:path.join(out,`${dark?'dark':'light'}-${width}-js-confirm.png`)});
      await page.screenshot({ omitBackground: true, path: path.join(out, `${dark?'dark':'light'}-${width}.png`) });
      await page.locator('dl').evaluate(el => { el.scrollTop=el.scrollHeight; });
      assert(await page.locator('dl').evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollTop > 0));
      await page.screenshot({ omitBackground: true, path: path.join(out, `${dark?'dark':'light'}-${width}-scrolled.png`) });
      await page.keyboard.press('Tab'); await page.keyboard.press('Enter');
      assert.deepEqual(await page.evaluate(() => window.calls), [true]);
      assert.equal(await page.locator('#status').innerText(), '');
      await page.keyboard.press('Escape');
      assert.deepEqual(await page.evaluate(() => window.calls), [true]);
      await page.reload(); await page.keyboard.press('Escape');
      assert.deepEqual(await page.evaluate(() => window.calls), [false]);
      await reference.close(); await page.close();
    }
    for (const type of ['alert','confirm','prompt']) {
      const page=await browser.newPage();await mountReference(page,referenceBundle,false,type);
      if(type==='prompt'){await page.locator('input').fill('实际输入');await page.keyboard.press('Enter');}
      else await page.keyboard.press('Escape');
      assert.deepEqual(await page.evaluate(()=>window.answers),[[type!=='confirm',type==='prompt'?'实际输入':undefined,'reference']]);
      await page.close();
    }
    for (const outcome of ['confirm','failure','cancel','enter','escape']) await integratedFlow(browser,outcome);
    console.log(`PASS: real HTML/CSS/preload, light/dark wide/narrow, source/target wrapping, trusted cancel/confirm, synthetic click rejection, immediate closure and main-process handoff/failure feedback. ${out}`);
  } finally { await browser.close(); }
}
// Wire the actual preload IPC to the actual main prompt module. Only native
// BrowserWindow/OS/error-dialog boundaries are replaced; no Electron is started.
async function integratedFlow(browser, outcome) {
  const { EventEmitter } = require('node:events');
  const { showExternalAppPrompt } = require('../main/cobrowserExternalAppPrompt');
  const page = await browser.newPage(); let win, finishOS, opened=0, errors=0, closing;
  const pendingOS = new Promise(resolve => { finishOS=resolve; });
  class Window extends EventEmitter {
    constructor(options) { super(); win=this; this.options=options; this.handlers=new Map();
      this.webContents=new EventEmitter(); this.webContents.mainFrame={};
      this.webContents.ipc={handle:(key,handler)=>this.handlers.set(key,handler)};
      this.webContents.setWindowOpenHandler=()=>{};
      this.webContents.isDestroyed=()=>!!this.dead;this.webContents.close=()=>this.destroy();
      this.webContents.loadFile=async file=>{this.file=file;};
      this.webContents.setZoomFactor=()=>{};this.webContents.focus=()=>{};
    }
    isDestroyed(){return !!this.dead;}
    destroy(){this.dead=true;this.webContents.emit('destroyed');closing=page.close();}
    async loadFile(file){this.file=file;}
    show(){} setBackgroundColor(){} setVisible(){} setBounds(b){this.bounds=b;}
  }
  const host=new EventEmitter();host.isDestroyed=()=>false;host.contentView={children:[],addChildView(v){this.children.push(v);},removeChildView(v){this.children=this.children.filter(x=>x!==v);}};
  host.webContents={getZoomFactor:()=>1,executeJavaScript:async()=>({tokens:{},dark:false})};
  const prompt=showExternalAppPrompt(host, {
    ...classifyExternalUrl('lark://applink.feishu.cn/client/calendar/open'), source:'https://applink.feishu.cn'
  }, {WebContentsView:Window,nativeTheme:{shouldUseDarkColors:false},
    shell:{openExternal:async()=>{assert(win.dead);opened++;await pendingOS;if(outcome==='failure')throw Error('secret URL');}},
    dialog:{showMessageBox:async(_host,options)=>{assert(win.dead);assert(page.isClosed());assert.match(options.detail,/未安装/);assert(!JSON.stringify(options).includes('secret'));errors++;}}
  }, {getPresentation:()=>({bounds:{x:24,y:70,width:480,height:460},view:host}),source:{capturePage:async()=>({isEmpty:()=>true})}});
  const event={sender:win.webContents,senderFrame:win.webContents.mainFrame};
  await page.exposeBinding('nativeInvoke',(_source,key,value)=>win.handlers.get(key)(event,value));
  await page.addInitScript({content:'window.require=()=>({ipcRenderer:{invoke:(...args)=>window.nativeInvoke(...args)}});\n'+fs.readFileSync(win.options.webPreferences.preload,'utf8')});
  await page.goto(pathToFileURL(win.file).href);
  await page.waitForFunction(()=>document.getElementById('source').textContent.length>0);
  assert.equal(opened,0);
  const closed=page.waitForEvent('close');
  try {
    if(outcome==='escape')await page.keyboard.press('Escape');
    else if(outcome==='enter'){await page.keyboard.press('Tab');await page.keyboard.press('Enter');}
    else await page.locator(outcome==='cancel'?'#cancel':'#accept').click();
  } catch(error){if(!win.dead)throw error;}
  await closed; await closing;
  const confirmed=!['cancel','escape'].includes(outcome);
  assert.equal(opened,confirmed?1:0);
  assert.equal((await win.handlers.get('external-app:answer')(event,false)).status,'ignored');
  assert.equal((await win.handlers.get('external-app:answer')(event,true)).status,'ignored');
  finishOS(); await prompt.done;
  assert.equal(errors,outcome==='failure'?1:0);assert.equal(opened,confirmed?1:0);
}
async function buildReference(out) {
  const root=path.resolve(__dirname,'..');
  const entry=path.join(out,'reference.js');
  fs.writeFileSync(entry, `const React=require(${JSON.stringify(require.resolve('react'))}); const {createRoot}=require(${JSON.stringify(require.resolve('react-dom/client'))}); const Dialog=require(${JSON.stringify(path.join(root,'src/components/CobrowserDialog.jsx'))}).default; window.answers=[]; window.mountDialog=type=>createRoot(document.getElementById('root')).render(React.createElement(Dialog,{dialog:{type,requestId:'reference',message:'网页请求确认操作。',defaultText:'示例'},onAnswer:async(...args)=>{window.answers.push(args);return {ok:true}}}));`);
  await new Promise((resolve,reject)=>require('webpack')({mode:'development',devtool:false,entry,output:{path:out,filename:'reference.bundle.js'},resolve:{extensions:['.js','.jsx'],modules:[path.join(root,'node_modules')]},module:{rules:[{test:/\.jsx?$/,exclude:/node_modules/,use:{loader:require.resolve('babel-loader'),options:{presets:[require.resolve('@babel/preset-env'),require.resolve('@babel/preset-react')]}}}]}},(err,stats)=>err||stats.hasErrors()?reject(err||Error(stats.toString())):resolve()));
  return path.join(out,'reference.bundle.js');
}
async function mountReference(page,bundle,dark,type='confirm') {
  await page.setContent('<!doctype html><div id="root" class="cobrowser-viewport-wrap" style="width:100%;height:100%"></div>');
  await page.evaluate(dark=>document.documentElement.dataset.theme=dark?'dark':'light',dark);
  const root=path.resolve(__dirname,'..');
  let css=fs.readFileSync(path.join(root,'src/app.css'),'utf8').replace('@import "../bridge/cobrowser-dialog-shared.css";',fs.readFileSync(path.join(root,'bridge/cobrowser-dialog-shared.css'),'utf8'));
  for(const f of ['src/cowriter-desktop.css','src/theme-desktop.css'])css+='\n'+fs.readFileSync(path.join(root,f),'utf8');
  await page.addStyleTag({content:css});
  const snapshot='data:image/png;base64,'+(await page.screenshot()).toString('base64');
  await page.addScriptTag({path:bundle});await page.evaluate(type=>window.mountDialog(type),type);
  await page.locator('.cobrowser-jsdialog-card').waitFor();
  const appearance=await page.evaluate(()=>{const css=getComputedStyle(document.getElementById('root')),tokens={};for(const name of ['--color-bg','--color-bg-muted','--color-text','--color-text-strong','--color-text-muted','--color-border','--color-border-strong','--space-content','--cobrowser-corner','--cowriter-doc-pane-radius'])tokens[name]=css.getPropertyValue(name);tokens['--dialog-font']=css.fontFamily;return {tokens};});
  return {...appearance,snapshot};
}
async function compareGeometry(reference,external) {
  const measure=()=>{const card=document.querySelector('.cobrowser-jsdialog-card'),s=getComputedStyle(card),r=card.getBoundingClientRect(),title=getComputedStyle(document.querySelector('.cobrowser-jsdialog-title')),button=getComputedStyle(document.querySelector('.cobrowser-jsdialog-btn--primary')),overlay=getComputedStyle(document.querySelector('.cobrowser-jsdialog'));return {width:r.width,centerX:r.x+r.width/2,centerY:r.y+r.height/2,padding:s.padding,radius:s.borderRadius,bg:s.backgroundColor,font:title.fontFamily,titleSize:title.fontSize,titleWeight:title.fontWeight,buttonPadding:button.padding,buttonRadius:button.borderRadius,buttonSize:button.fontSize,buttonBg:button.backgroundColor,mask:overlay.backgroundColor,blur:overlay.backdropFilter};};
  // Wait for the real shared entry animation before comparing geometry.
  await reference.waitForTimeout(180);
  const a=await external.evaluate(measure),b=await reference.evaluate(measure);
  assert.deepEqual(a,b);
}
main().catch(e => { console.error(e); process.exitCode = 1; });
