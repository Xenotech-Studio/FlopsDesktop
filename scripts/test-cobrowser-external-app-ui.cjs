'use strict';
// Opt-in headless Chromium only; never loads Electron or calls the real OS.
// PLAYWRIGHT_MODULE=/absolute/path/to/playwright CHROMIUM_EXECUTABLE=/path/to/headless-shell node scripts/test-cobrowser-external-app-ui.cjs
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { pathToFileURL } = require('node:url');
const { classifyExternalUrl } = require('../main/cobrowserExternalApps');
async function main() {
  const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const out = fs.mkdtempSync('/tmp/flops-external-app-ui-');
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}) });
  try {
    for (const dark of [false, true]) for (const width of [480, 280]) {
      const page = await browser.newPage({ viewport: { width, height: 460 } });
      const preload = fs.readFileSync(path.join(__dirname, '../bridge/cobrowserExternalAppPreload.js'), 'utf8');
      await page.addInitScript({ content: `window.calls=[];window.testResult={status:'handed-off',message:'已交给本机系统处理；无法确认 App 是否实际打开。'};window.require=()=>({ipcRenderer:{invoke:async(channel,value)=>{if(channel==='external-app:details')return ${JSON.stringify({ ...classifyExternalUrl('lark://applink.feishu.cn/client/web_url/open?mode=window&url='+encodeURIComponent('https://example.feishu.cn/docs/'+ 'LongDocumentName'.repeat(8))),dark,source:'https://applink.feishu.cn',page:'https://applink.feishu.cn' })};window.calls.push(value);return window.testResult;}}});\n${preload}` });
      await page.goto(pathToFileURL(path.join(__dirname, '../bridge/cobrowser-external-app.html')).href);
      await page.waitForFunction(() => document.getElementById('source').textContent.length > 0);
      assert.equal(await page.locator(':focus').getAttribute('id'), 'cancel');
      assert.equal(await page.locator('#protocol').innerText(), 'lark:');
      assert.equal(await page.locator('#accept').isVisible(), true);
      await page.locator('#accept').evaluate(el => el.click()); assert.deepEqual(await page.evaluate(() => window.calls), []);
      assert.equal(await page.evaluate(() => document.querySelector('main').scrollWidth > document.querySelector('main').clientWidth), false);
      assert(await page.evaluate(() => { const r=document.querySelector('footer').getBoundingClientRect(); return r.top>0 && r.bottom < innerHeight-16; }));
      await page.screenshot({ path: path.join(out, `${dark?'dark':'light'}-${width}.png`) });
      await page.locator('#accept').click(); assert.deepEqual(await page.evaluate(() => window.calls), [true]);
      await page.locator('#status').waitFor({ state:'visible' }); assert.match(await page.locator('#status').innerText(), /无法确认/);
      assert.equal(await page.locator('#accept').isVisible(), false);
      await page.reload(); await page.locator('#cancel').click(); assert.deepEqual(await page.evaluate(() => window.calls), [false]);
      await page.reload(); await page.evaluate(() => { window.testResult={status:'failed',message:'系统未能打开此链接。可能未安装对应 App、未注册此协议，或系统拒绝了请求。'}; });
      await page.locator('#accept').click(); await page.locator('#status').waitFor({state:'visible'});
      await page.screenshot({ path:path.join(out,`${dark?'dark':'light'}-${width}-failed.png`) });
      await page.close();
    }
    console.log(`PASS: real HTML/CSS/preload, light/dark wide/narrow, source/target wrapping, trusted cancel/confirm, synthetic click rejection, handoff/failure states. ${out}`);
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
