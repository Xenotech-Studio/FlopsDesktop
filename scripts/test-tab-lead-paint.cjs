'use strict';
// Local Chromium fixtures only; no Electron, user profile, or network requests.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const test = require('node:test'), assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const binary = process.env.FLOPS_HEADLESS_CHROMIUM || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell');
const sources = ['app.css', 'cocoder-ui-core/components/cocoder-desktop.css', 'cowriter-desktop.css', 'theme-desktop.css'];
const icon = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c-5 5-5 13 0 18M12 3c5 5 5 13 0 18"/></svg>';
function fixture(css, theme, end = false) {
  let html = `<style>${css}\nbody{margin:0;padding:16px;background:var(--color-bg);display:grid;grid-template-columns:440px 440px;gap:12px}section{width:440px}h4{margin:4px;color:var(--color-text);font:13px sans-serif}.sample{width:440px;height:120px;position:relative}.sample .cowriter-doc-tabs{max-width:390px}</style>`;
  for (const kind of ['cocoder','ordinary','private']) for (const overflow of [false,true]) {
    const browser = kind !== 'cocoder';
    const controls = `<div class="cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--combo cowriter-doc-catalog-in-track--capsule"><div class="sidebar-mode-switcher sidebar-mode-switcher--icons-all"><button class="sidebar-mode-switcher__seg sidebar-mode-switcher__seg--active">${icon}</button><button class="sidebar-mode-switcher__seg">↻</button></div></div>`;
    const lead = browser ? `<div class="cobrowser-lead-controls">${controls}<button class="browser-nav-btn cobrowser-group-toggle">♧</button></div>` : controls;
    const tabs = Array.from({length:overflow?8:1},(_,i)=>browser
      ? `<div class="browser-tab ${i===0?'is-active':''}"><span class="browser-tab-title">${kind==='private'?'无痕标签':'Flops Steven'}</span><button class="browser-tab-close">×</button></div>`
      : `<div class="cowriter-doc-tab-segment cocoder-file-tab ${i===0?'cowriter-doc-tab-segment--active':''}"><button class="cowriter-doc-tab-segment-main"><span class="cowriter-doc-tab-segment-label">JS flops_agent</span></button><button class="cowriter-doc-tab-segment-dismiss">×</button></div>`).join('');
    html += `<section data-kind="${kind}" data-overflow="${overflow}"><h4>${kind} / ${overflow?'scroll':'rest'} / ${theme}</h4><aside class="sample cowriter-doc-pane ${browser?'left-pane-placeholder--cobrowser':'left-pane-cocoder'}"><div class="cowriter-doc-floating-bar ${browser?'cobrowser-bar':''}"><div class="cowriter-doc-tabs">${overflow?'<div class="cowriter-doc-tabs-scroll-shell cocoder-tabs-shell--fade-right">':''}<div class="cowriter-doc-tabs-scroll ${overflow?'cowriter-doc-tabs-scroll--overflowing':''}"><div class="cowriter-doc-tabs-track ${browser?'cobrowser-tabs-track':''}">${lead}${tabs}${browser?'<button class="browser-tab-new">＋</button>':''}</div></div>${overflow?(!browser?'<div class="cocoder-tab-overflow-fades"><span class="cocoder-tab-overflow-fades__label cocoder-tab-overflow-fades__label--right">4+</span></div>':'')+'</div>':''}</div></div></aside></section>`;
  }
  return `<!doctype html><html data-theme="${theme}"><meta charset="utf-8">${html}<pre id="result" style="display:none"></pre><script>
  const rows=[];
  for(const s of document.querySelectorAll('section')) {
    const scroll=s.querySelector('.cowriter-doc-tabs-scroll'), lead=s.querySelector('.cobrowser-lead-controls'), combo=s.querySelector('.cowriter-doc-catalog-in-track'), tab=s.querySelector('.browser-tab.is-active,.cowriter-doc-tab-segment--active');
    const paint=(el,pseudo)=>{const c=getComputedStyle(el,pseudo);return {background:c.backgroundColor,image:c.backgroundImage,mask:c.maskImage,radius:c.borderTopRightRadius,clip:c.clipPath,shadow:c.boxShadow,content:c.content,width:c.width,z:c.zIndex,pointer:c.pointerEvents}};
    const hit=()=>Array.from(s.querySelectorAll('.sidebar-mode-switcher__seg,.cobrowser-group-toggle')).every(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))});
    const a=paint(tab), beforeHit=hit(); scroll.scrollLeft=120;
    const row={kind:s.dataset.kind,overflow:s.dataset.overflow==='true',tab:a,scrolledTab:paint(tab),beforeHit,afterHit:hit(),moved:scroll.scrollLeft,scroll:paint(scroll),rightFade:s.querySelector('.cocoder-tab-overflow-fades')?paint(s.querySelector('.cocoder-tab-overflow-fades'),'::after'):null,combo:paint(combo),innerFade:paint(combo,'::before'),lead:lead?paint(lead):null,leadFade:lead?paint(lead,'::before'):null,trim:paint(s.querySelector('.cowriter-doc-tabs-scroll-shell')||scroll,'::after')};
    const shell=s.querySelector('.cowriter-doc-tabs-scroll-shell');
    if(shell && s.dataset.kind==='cocoder') {
      scroll.scrollLeft=scroll.scrollWidth;
      shell.classList.remove('cocoder-tabs-shell--fade-right');
      const counter=s.querySelector('.cocoder-tab-overflow-fades__label'); counter?.remove();
      const tabs=s.querySelectorAll('.cocoder-file-tab'),last=tabs[tabs.length-1],close=last.querySelector('.cowriter-doc-tab-segment-dismiss'),r=close.getBoundingClientRect();
      row.end={mask:paint(scroll).mask,closeHit:close.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)),right:last.getBoundingClientRect().right,edge:scroll.getBoundingClientRect().right};
      if(${end}) {tab.classList.remove('cowriter-doc-tab-segment--active');last.classList.add('cowriter-doc-tab-segment--active');}
      else { shell.classList.add('cocoder-tabs-shell--fade-right'); if(counter) s.querySelector('.cocoder-tab-overflow-fades').appendChild(counter); }
    }
    rows.push(row); if(!${end}) scroll.scrollLeft=0;
  }document.getElementById('result').textContent=JSON.stringify(rows);
  </script></html>`;
}
test('lead paint: no overlay arc or double backing; real control hit targets survive scrolling', {skip:!fs.existsSync(binary)}, () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'flops-lead-paint-'));
  try {
    for(const theme of ['light','dark']) {
      const css=sources.map(f=>fs.readFileSync(path.join(root,'src',f),'utf8')).join('\n');
      const file=path.join(dir,`${theme}.html`); fs.writeFileSync(file,fixture(css,theme));
      const args=['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--host-resolver-rules=MAP * 0.0.0.0',`--user-data-dir=${path.join(dir,'profile')}`,'--window-size=940,540','--dump-dom'];
      const result=spawnSync(binary,[...args,`file://${file}`],{encoding:'utf8',timeout:30000,maxBuffer:8*1024*1024});
      assert.equal(result.status,0,result.stderr);
      const rows=JSON.parse(result.stdout.match(/<pre id="result"[^>]*>([^<]+)<\/pre>/)[1]);
      for(const r of rows) {
        assert.equal(r.trim.content,'none',`${theme}/${r.kind}: painted end arc`);
        assert(r.beforeHit && r.afterHit,`${theme}/${r.kind}: covered control`);
        assert.equal(r.tab.background,r.scrolledTab.background); assert.equal(r.tab.shadow,r.scrolledTab.shadow);
        if(theme==='dark') assert(r.tab.shadow.includes('20px'), 'preserve approved selected halo');
        if(r.overflow) assert(r.moved>0);
        if(r.overflow) {
          assert.equal(r.scroll.clip,'inset(0px)');
          if(theme==='dark') assert.equal(r.scroll.radius,r.kind==='cocoder'?'14px 34px':'15.25px 35.25px');
        }
        if(r.rightFade) {
          assert.equal(r.rightFade.image,'none','no separately painted right-end cap');
          assert.notEqual(r.scroll.mask,'none');
          assert.equal(r.end.mask,'none','scroll end must restore the complete last tab');
          assert(r.end.closeHit,'last close button must not be clipped or covered');
          assert(r.end.right<=r.end.edge+1);
        }
        if(r.lead) {
          assert.equal(r.lead.background,'rgba(0, 0, 0, 0)');
          assert.equal(r.combo.background,'rgba(0, 0, 0, 0)');
          assert.equal(r.innerFade.content,'none');
          assert.equal(r.leadFade.content,r.overflow?'""':'none');
          if(r.overflow) { assert.equal(r.leadFade.z,'-1'); assert.equal(r.leadFade.pointer,'none'); }
        }
      }
      // Optional review artifacts are isolated fixtures, not user screenshots.
      if(process.env.FLOPS_VISUAL_ARTIFACT_DIR) {
        const out=process.env.FLOPS_VISUAL_ARTIFACT_DIR; fs.mkdirSync(out,{recursive:true});
        for(const version of ['before','after','before-end','after-end']) {
          const styles=version.startsWith('before')?sources.map(f=>f.startsWith('cocoder-ui-core/')?fs.readFileSync(path.join(root,'src',f),'utf8'):execFileSync('git',['show',`6a77bb8:src/${f}`],{cwd:root,encoding:'utf8'})).join('\n'):css;
          const html=path.join(out,`${version}-${theme}.html`); fs.writeFileSync(html,fixture(styles,theme,version.endsWith('-end')));
          const snap=spawnSync(binary,[...args.filter(x=>x!=='--dump-dom'),`--screenshot=${path.join(out,`${version}-${theme}.png`)}`,`file://${html}`],{encoding:'utf8',timeout:30000});
          assert.equal(snap.status,0,snap.stderr);
        }
      }
    }
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
