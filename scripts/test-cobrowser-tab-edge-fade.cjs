'use strict';
// Static local-only Chromium fixture. No Electron, profile reuse or network.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawnSync, execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const { contentEdgeMask } = require('../main/cobrowserTabEdgeFade');
assert.equal(contentEdgeMask(20, 80, 0, 100, false, false), 'none');
assert.equal(contentEdgeMask(20, 80, 0, 100, false, true), 'none');
assert.match(contentEdgeMask(90, 110, 0, 100, false, true), /#000 -8px, transparent 10px/);
assert.match(contentEdgeMask(-5, 15, 0, 100, true, false), /transparent 5px, #000 23px/);
const root = path.resolve(__dirname, '..');
const binary = process.env.FLOPS_HEADLESS_CHROMIUM || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell');
assert(fs.existsSync(binary), 'Set FLOPS_HEADLESS_CHROMIUM to an installed headless Chromium (not Electron)');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cobrowser-soft-edge-'));
const baseline = process.env.FLOPS_EDGE_BASELINE || '702d69f';
const current = fs.readFileSync(path.join(root, 'src/app.css'), 'utf8');
const before = execFileSync('git', ['show', `${baseline}:src/app.css`], { cwd: root, encoding: 'utf8' });
const shared = ['cowriter-desktop.css', 'theme-desktop.css'].map(f => fs.readFileSync(path.join(root, 'src', f), 'utf8')).join('\n');
const edge = fs.readFileSync(path.join(root, 'main/cobrowserTabEdgeFade.js'), 'utf8').replace('module.exports = { contentEdgeMask, observeTabEdgeFade };', '');
const icon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c-7 7-7 11 0 18M12 3c7 7 7 11 0 18"/></svg>';
function row(label, count, mode) {
  return `<p>${label}</p><div class="cobrowser-group-host" data-mode="${mode}"><aside class="cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser"><div class="cowriter-doc-floating-bar cobrowser-bar"><div class="cowriter-doc-tabs"><div class="cobrowser-tab-rail"><div class="cobrowser-lead-controls"><button class="cobrowser-group-toggle">${icon}</button></div><div class="cowriter-doc-tabs-scroll"><div class="cowriter-doc-tabs-track cobrowser-tabs-track">${Array.from({ length: count }, (_, i) => `<div class="browser-tab ${i === 3 || count === 1 ? 'is-active' : ''}">${icon}<span class="browser-tab-label">${i === 3 ? 'Selected · 设计文档' : 'Research · 标签页面'}</span><button class="browser-tab-close">×</button></div>`).join('')}</div></div><button class="browser-tab-new" aria-label="New tab">＋</button></div></div><div class="cowriter-doc-close-slot cobrowser-actions"><button class="cowriter-doc-pane-close">×</button></div></div></aside></div>`;
}
const layout = 'body{overflow:visible!important;padding:18px!important;box-sizing:border-box;font:12px system-ui}p{margin:6px 0;color:var(--color-text-muted)}.cobrowser-group-host{width:420px;height:58px;position:relative}.cowriter-doc-pane{width:100%!important;height:100%!important;min-width:0!important}.cobrowser-bar{top:12px!important}.browser-tab-new{font:20px system-ui}';
const checks = [];
for (const theme of ['light', 'dark']) for (const version of ['before', 'after']) {
  const html = `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${version === 'after' ? current : before}\n${shared}\n${layout}</style><body>${row('文字经过右边界 / selected tab clipped', 9, 'text')}${row('图标经过右边界 / icon clipped', 9, 'icon')}${row('滚到末尾 / end reached', 9, 'end')}${row('未溢出 / no overflow', 1, 'fit')}<pre id="result" style="display:none"></pre><script>${edge}
const results=[];
for(const host of document.querySelectorAll('.cobrowser-group-host')) {
 const scroll=host.querySelector('.cowriter-doc-tabs-scroll'), tabs=[...host.querySelectorAll('.browser-tab')], plus=host.querySelector('.browser-tab-new');
 scroll.classList.toggle('cowriter-doc-tabs-scroll--overflowing',scroll.scrollWidth>scroll.clientWidth+1);
 if(${version === 'after'}) observeTabEdgeFade(scroll);
 if(host.dataset.mode==='end') scroll.scrollLeft=scroll.scrollWidth;
 else if(host.dataset.mode!=='fit') {
   const target=tabs[3].querySelector(host.dataset.mode==='text'?'.browser-tab-label':'svg');
   const r=target.getBoundingClientRect();
   scroll.scrollLeft+=r.left+r.width/2-scroll.getBoundingClientRect().right;
 }
 scroll.dispatchEvent(new Event('scroll'));
 const s=scroll.getBoundingClientRect(),p=plus.getBoundingClientRect(),t=tabs[3]||tabs[0], c=getComputedStyle(t);
 let clicks=0;plus.addEventListener('click',()=>clicks++);
 document.elementFromPoint(p.x+p.width/2,p.y+p.height/2).click();
 const edgeHit=document.elementFromPoint(s.right-2,s.y+s.height/2);
 results.push({mode:host.dataset.mode,overlap:s.right>p.left,clicks,edgeIsPlus:edgeHit===plus||plus.contains(edgeHit),background:getComputedStyle(plus).backgroundColor,pseudo:getComputedStyle(plus,'::before').content,height:t.getBoundingClientRect().height,border:c.border,shadow:c.boxShadow,surface:c.backgroundColor,tabMask:c.maskImage,masks:[...t.children].map(x=>getComputedStyle(x).maskImage),lastMask:getComputedStyle(tabs.at(-1).lastElementChild).maskImage});
}
document.getElementById('result').textContent=JSON.stringify(results);
</script>`;
  const file = path.join(dir, `${version}-${theme}.html`); fs.writeFileSync(file, html);
  const run = spawnSync(binary, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * 0.0.0.0', `--user-data-dir=${path.join(dir, `${version}-${theme}-profile`)}`, '--window-size=460,370', '--virtual-time-budget=1000', '--dump-dom', `file://${file}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 8*1024*1024 });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.match(/<pre id="result"[^>]*>([^<]+)<\/pre>/)[1]);
  checks.push({ theme, version, result });
  for(const r of result) {
    assert(!r.overlap && !r.edgeIsPlus, 'plus must not cover or intercept the tab viewport');
    assert.equal(r.clicks,1); assert.equal(r.height,30.5); assert.equal(r.tabMask,'none');
    assert(['none','normal'].includes(r.pseudo)); assert.equal(r.background,'rgba(0, 0, 0, 0)');
    if(version==='after' && ['text','icon'].includes(r.mode)) assert(r.masks.some(m=>m.includes('linear-gradient')));
    if(version==='after' && ['end','fit'].includes(r.mode)) assert.equal(r.lastMask,'none');
  }
}
for(const theme of ['light','dark']) {
 const a=checks.find(c=>c.theme===theme&&c.version==='before').result;
 const b=checks.find(c=>c.theme===theme&&c.version==='after').result;
 for(let i=0;i<a.length;i++) for(const key of ['height','border','shadow','surface']) assert.equal(a[i][key],b[i][key], `selected ${key} must be preserved`);
}
const comparison = `<!doctype html><meta charset="utf-8"><style>body{margin:0;padding:24px;background:#e4e6e9;font:15px system-ui;color:#222}main{display:grid;grid-template-columns:460px 460px;gap:16px}h2{margin:0 0 8px;font-size:16px}iframe{width:460px;height:370px;border:0;border-radius:12px}header{margin-bottom:16px}</style><header>Tab edge · local static fixture · BEFORE / AFTER</header><main>${['light','dark'].flatMap(theme=>['before','after'].map(v=>`<section><h2>${v.toUpperCase()} · ${theme}</h2><iframe src="${v}-${theme}.html"></iframe></section>`)).join('')}</main>`;
fs.writeFileSync(path.join(dir,'comparison.html'),comparison);
const capture=spawnSync(binary,['--headless','--disable-gpu','--no-first-run','--disable-background-networking','--host-resolver-rules=MAP * 0.0.0.0',`--user-data-dir=${path.join(dir,'comparison-profile')}`,'--window-size=1000,900','--virtual-time-budget=1500',`--screenshot=${path.join(dir,'comparison.png')}`,`file://${path.join(dir,'comparison.html')}`],{encoding:'utf8',timeout:30000});
assert.equal(capture.status,0,capture.stderr);
console.log('PASS: local light/dark overflow, end, fit, hit targets and selected styling. Artifacts:',dir);
