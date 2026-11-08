'use strict';
// Isolated local CSS fixture; never Electron, user profiles or external websites.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test'), assert = require('node:assert/strict');
const binary = process.env.FLOPS_HEADLESS_CHROMIUM || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell');
test('private tab geometry: only real overflow clips/fades, both themes', { skip: !fs.existsSync(binary) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-private-tabs-'));
  try {
    const styles = ['app.css','cowriter-desktop.css','theme-desktop.css'].map(f => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')).join('\n');
    const component = fs.readFileSync(path.join(__dirname, '../src/components/CobrowserPrivatePane.jsx'), 'utf8');
    const forced = component.includes('className="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing"');
    const html = `<style>${styles}</style><div id="fixture"></div><pre id="result"></pre><script>
    const rows=[];
    for(const theme of ['light','dark']) for(const count of [1,12]) {
      document.documentElement.dataset.theme=theme;
      document.getElementById('fixture').innerHTML='<div class="cobrowser-group-host" style="width:800px;height:600px"><aside class="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser cobrowser-private-pane"><div class="cowriter-doc-floating-bar cobrowser-bar"><div class="cowriter-doc-tabs"><div class="cowriter-doc-tabs-scroll"><div class="cowriter-doc-tabs-track cobrowser-tabs-track"><div class="cobrowser-lead-controls" style="width:80px"></div>'+Array.from({length:count},()=>'<div class="browser-tab is-active"><span class="browser-tab-label">无痕标签</span><button class="browser-tab-close">×</button></div>').join('')+'<button class="browser-tab-new">＋</button></div></div></div><div class="cowriter-doc-close-slot cobrowser-actions"><button class="cowriter-doc-pane-close">×</button></div></div></aside></div>';
      const scroll=document.querySelector('.cowriter-doc-tabs-scroll');
      if(${component.includes('className="cobrowser-tab-rail"')}) {
        const rail=document.createElement('div'); rail.className='cobrowser-tab-rail'; scroll.before(rail);
        const lead=document.querySelector('.cobrowser-lead-controls'),plus=document.querySelector('.browser-tab-new');
        rail.append(lead,scroll,plus);
      }
      scroll.classList.toggle('cowriter-doc-tabs-scroll--overflowing', ${forced} || scroll.scrollWidth > scroll.clientWidth+1);
      const chain=['.cobrowser-group-host','.cobrowser-private-pane','.cobrowser-bar','.cowriter-doc-tabs','.cowriter-doc-tabs-scroll','.cobrowser-tabs-track','.browser-tab','.browser-tab-new'].map(selector=>{
        const el=document.querySelector(selector), r=el.getBoundingClientRect(), c=getComputedStyle(el);
        return {selector,x:r.x,y:r.y,width:r.width,height:r.height,padding:c.padding,overflow:c.overflow,clip:c.clipPath,radius:c.borderRadius};
      });
      const plus=document.querySelector('.browser-tab-new'), pseudo=getComputedStyle(plus,'::before');
      rows.push({theme,count,chain,overflow:scroll.scrollWidth>scroll.clientWidth+1,fade:pseudo.content,fadeWidth:pseudo.width});
    } document.getElementById('result').textContent=JSON.stringify(rows);
    </script>`;
    const file = path.join(dir, 'fixture.html'); fs.writeFileSync(file, html);
    const run = spawnSync(binary, ['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--host-resolver-rules=MAP * 0.0.0.0',`--user-data-dir=${path.join(dir,'profile')}`,'--dump-dom',`file://${file}`], { encoding:'utf8', timeout:30000, maxBuffer:8*1024*1024 });
    assert.equal(run.status,0,run.stderr);
    const rows = JSON.parse(run.stdout.match(/<pre id="result">([^<]+)<\/pre>/)[1]);
    console.log(JSON.stringify(rows));
    for(const r of rows) {
      const scroll=r.chain[4], tab=r.chain[6], plus=r.chain[7];
      assert.equal(tab.height,30.5); assert.equal(plus.height,30.5); assert.equal(plus.width,30.5);
      assert.equal(tab.radius,'999px'); assert.equal(plus.radius,'999px');
      if(r.count===1) { assert(!r.overflow); assert.equal(scroll.clip,'none'); assert.equal(scroll.overflow,'visible'); assert(['none','normal'].includes(r.fade)); }
      else { assert(r.overflow); assert.equal(scroll.overflow,'auto hidden'); }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
