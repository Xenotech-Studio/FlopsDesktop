'use strict';
// Real Chromium CSS/layout/hit tests, local files and an isolated temporary
// profile only. Never starts Electron or opens a user site/profile.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test'), assert = require('node:assert/strict');
const binary = process.env.FLOPS_HEADLESS_CHROMIUM || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell');
const kinds = ['cowriter','docs','cocoder','coplanner','project-conversations','cobrowser','private'];
let rows;
function measure() {
  if (rows) return rows;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'flops-tab-paint-'));
  try {
    const read = f => fs.readFileSync(path.join(__dirname,'../src',f),'utf8');
    const base = ['app.css','cocoder-ui-core/components/cocoder-desktop.css','cowriter-desktop.css','theme-desktop.css','components/docs-workspace.css'].map(read).join('\n');
    const html = `<style>${base}</style><style id="legacy"></style><style id="policy"></style><div id="fixture"></div><pre id="result"></pre><script>
    const rows=[], policy=${JSON.stringify(read('tab-selection-paint.css'))};
    const legacy='html[data-theme="dark"] .cowriter-doc-pane:not(.docs-workspace .cowriter-doc-pane) .cowriter-doc-tabs .cowriter-doc-tabs-scroll--overflowing {padding-top:20px;padding-bottom:20px;margin-top:-20px;margin-bottom:-20px;background-clip:content-box;pointer-events:none} html[data-theme="dark"] .cowriter-doc-pane:not(.docs-workspace .cowriter-doc-pane) .cowriter-doc-tabs-scroll--overflowing > .cowriter-doc-tabs-track {pointer-events:auto}';
    for(const kind of ${JSON.stringify(kinds)}) for(const theme of ['light','dark']) for(const overflow of [false,true]) {
      document.documentElement.dataset.theme=theme;
      const browser=['cobrowser','private'].includes(kind), project=kind==='project-conversations';
      const tabClass=project?'conversation-tab':browser?'browser-tab':'cowriter-doc-tab-segment'+(kind==='cocoder'?' cocoder-file-tab':'');
      const activeClass=project||browser?'is-active':'cowriter-doc-tab-segment--active';
      // Match the actual Cocoder wrapper + transparent button, not a synthetic
      // button with the active class (that misses element-specific overrides).
      const tabs=Array.from({length:overflow?12:1},(_,i)=>{
        const tag=kind==='cocoder'?'div':'button';
        const content=kind==='cocoder'?'<button class="cowriter-doc-tab-segment-main"><span class="cowriter-doc-tab-segment-label">标签</span></button><button class="cowriter-doc-tab-segment-dismiss">×</button>':'标签';
        return '<'+tag+' style="flex:0 0 auto;width:140px" class="'+tabClass+(i===0?' '+activeClass:'')+'">'+content+'</'+tag+'>';
      }).join('');
      document.getElementById('fixture').innerHTML=project
        ? '<div class="conversation-bar" style="width:600px"><div class="conversation-tabs-wrap"><div class="conversation-tabs">'+tabs+'</div></div></div>'
        : '<div class="'+(kind==='docs'?'docs-workspace':'')+'"><aside style="width:600px;height:300px" class="cowriter-doc-pane '+(kind==='cocoder'?'left-pane-cocoder':kind==='coplanner'?'left-pane-placeholder--coplanner':browser?'left-pane-placeholder--cobrowser':'')+'"><div class="cowriter-doc-floating-bar '+(browser?'cobrowser-bar':'')+'"><div class="cowriter-doc-tabs"><div class="cowriter-doc-tabs-scroll '+(overflow?'cowriter-doc-tabs-scroll--overflowing':'')+'"><div class="cowriter-doc-tabs-track '+(browser?'cobrowser-tabs-track':'')+'"><div style="flex:0 0 80px"></div>'+tabs+'</div></div></div></div></aside></div>';
      const tab=document.querySelector('.'+activeClass), scroll=tab.parentElement.parentElement;
      const snapshot=()=>{const c=getComputedStyle(tab),s=getComputedStyle(scroll),r=tab.getBoundingClientRect(),p=tab.closest('aside')?.getBoundingClientRect();return {shadow:c.boxShadow,bg:c.backgroundColor,color:c.color,border:c.border,padding:c.padding,radius:c.borderRadius,width:r.width,height:r.height,x:r.x,y:r.y,panelTop:p?r.top-p.top:null,overflow:s.overflow,clip:s.clipPath,occupied:scroll.getBoundingClientRect().height+parseFloat(s.marginTop)+parseFloat(s.marginBottom)};};
      document.getElementById('policy').textContent=''; document.getElementById('legacy').textContent=legacy; const before=snapshot();
      document.getElementById('legacy').textContent=''; document.getElementById('policy').textContent=policy; const after=snapshot();
      const r=tab.getBoundingClientRect(),hit=tab.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
      scroll.scrollLeft=100; const moved=scroll.scrollLeft; const scrolled=snapshot();
      const probe=document.createElement('div');
      probe.style.backgroundColor='color-mix(in srgb, var(--color-bg, #fff) 92%, #fff 8%)';
      tab.appendChild(probe); const expectedFill=getComputedStyle(probe).backgroundColor; probe.remove();
      rows.push({kind,theme,overflow,before,after,hit,moved,scrolled,expectedFill});
    }document.getElementById('result').textContent=JSON.stringify(rows);
    </script>`;
    const file=path.join(dir,'fixture.html'); fs.writeFileSync(file,html);
    const result=spawnSync(binary,['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--host-resolver-rules=MAP * 0.0.0.0',`--user-data-dir=${path.join(dir,'profile')}`,'--dump-dom',`file://${file}`],{encoding:'utf8',timeout:30000,maxBuffer:12*1024*1024});
    assert.equal(result.status,0,result.stderr);
    rows=JSON.parse(result.stdout.match(/<pre id="result">([^<]+)<\/pre>/)[1]);
    return rows;
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
for(const kind of kinds) test(`${kind}: bounded selection paint in light/dark, at rest and while scrolling`,{skip:!fs.existsSync(binary)},()=>{
  for(const r of measure().filter(r=>r.kind===kind)) {
    const context=`${kind}/${r.theme}/${r.overflow}`;
    for(const key of ['color','border','padding','radius','width','height','x','y','occupied','overflow','clip'])
      assert.equal(r.after[key],r.before[key],`${context}: changed ${key}`);
    assert(r.hit,`${context}: lost hit target`);
    assert.notEqual(r.after.shadow,'none',`${context}: lost selection indicator`);
    const shadows=r.after.shadow.split(/,(?![^()]*\))/).map(x=>x.trim());
    if(kind==='docs') assert.equal(r.after.shadow,r.before.shadow,'flat underline must remain exact');
    else if(r.overflow||kind==='project-conversations'||kind==='coplanner') assert(shadows.every(s=>s.includes('inset')),`${context}: external shadow can reach clip`);
    else {
      assert(shadows.every(s=>!s.includes('inset')),`${context}: keep external halo`);
      assert(shadows.every(s=>{const lengths=s.match(/-?[\d.]+px/g).map(parseFloat);return lengths[2]<=6;}));
      assert(r.after.panelTop>=14,`${context}: compact halo needs panel inset`);
    }
    if(r.overflow) { assert(r.moved>0,`${context}: scroll broken`); assert.equal(r.scrolled.shadow,r.after.shadow); }
  }
});
for(const kind of kinds) for(const theme of ['light','dark']) test(`${kind}/${theme}: selected tab has opaque standard fill, including scrolling`,{skip:!fs.existsSync(binary)},()=>{
  for(const r of measure().filter(r=>r.kind===kind && r.theme===theme)) {
    assert.equal(r.after.bg,r.expectedFill,`${kind}: selected fill must not depend on an outline`);
    assert.equal(r.scrolled.bg,r.expectedFill);
    assert(!r.after.bg.includes('/ 0') && !r.after.bg.includes('rgba(') && r.after.bg!=='transparent',r.after.bg);
    const channels=r.after.bg.match(/color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/);
    assert(channels,`expected opaque sRGB fill: ${r.after.bg}`);
    const expected=theme==='dark'?48:255;
    for(const value of channels.slice(1)) assert(Math.abs(Number(value)*255-expected)<0.6,r.after.bg);
  }
});
