'use strict';
// Local CSS fixture only: headless Chromium, never Electron or a user profile.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test'), assert = require('node:assert/strict');
const binary = process.env.FLOPS_HEADLESS_CHROMIUM || path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium_headless_shell-1208/chrome-headless-shell-mac-arm64/chrome-headless-shell');
test('group switcher shares mode capsule geometry and palette in both themes', { skip: !fs.existsSync(binary) }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-group-css-'));
  try {
    const styles = ['app.css', 'cowriter-desktop.css', 'theme-desktop.css', 'tab-selection-paint.css'].map(f => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')).join('\n');
    const component = fs.readFileSync(path.join(__dirname, '../src/components/CobrowserPrivatePane.jsx'), 'utf8');
    const cls = component.match(/className="([^"]*cobrowser-group-toggle[^"]*)"/)[1];
    const button = '<button class="cowriter-doc-catalog-inline-btn"><svg width="14" height="14"></svg></button>';
    const menu = button + '<span class="cowriter-doc-lead-divider"></span>' + button;
    const capsule = '<div class="sidebar-mode-switcher sidebar-mode-switcher--icons-all">' + Array.from({ length: 4 }, () => '<button class="sidebar-mode-switcher__seg"><svg width="14" height="14"></svg></button>').join('') + '</div>';
    const fixture = (kind, overflow) => `<aside style="width:600px;height:80px;position:relative" class="cowriter-doc-pane left-pane-placeholder--cobrowser"><div class="cobrowser-bar"><div class="cowriter-doc-tabs"><div class="cowriter-doc-tabs-scroll ${overflow ? 'cowriter-doc-tabs-scroll--overflowing' : ''}"><div class="cowriter-doc-tabs-track cobrowser-tabs-track"><div class="cobrowser-lead-controls" data-case="${kind}-${overflow}"><div class="cowriter-doc-catalog-in-track cowriter-doc-catalog-in-track--combo ${kind === 'capsule' ? 'cowriter-doc-catalog-in-track--capsule' : ''}">${kind === 'capsule' ? capsule : menu}</div><button class="${cls}"><span style="width:15px;height:15px;display:inline-flex"></span></button></div>${Array.from({length:overflow?12:1},(_,i)=>`<div class="browser-tab ${i===0?'is-active':''}">标签</div>`).join('')}<button class="browser-tab-new">＋</button></div></div></div></div></aside>`;
    const html = `<style>${styles}</style>${['menu','capsule'].flatMap(k => [false,true].map(o => fixture(k,o))).join('')}<pre id="result"></pre><script>
    const out=[];
    for(const theme of ['light','dark']) {
      document.documentElement.dataset.theme=theme;
      for(const el of document.querySelectorAll('[data-case]')) {
        const mode=el.firstElementChild, toggle=el.lastElementChild;
        const rect=x=>{const r=x.getBoundingClientRect();return {width:r.width,height:r.height}};
        const css=x=>{const s=getComputedStyle(x);return {background:s.backgroundColor,radius:s.borderRadius,padding:s.padding}};
        const pseudo=getComputedStyle(mode,'::before');
        const tab=el.nextElementSibling, scroll=el.parentElement.parentElement;
        scroll.scrollLeft=0;
        const gap=tab.getBoundingClientRect().left-el.getBoundingClientRect().right;
        const hits=x=>{const r=x.getBoundingClientRect();return x.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));};
        const tabHit=hits(tab), toggleHit=hits(toggle);
        scroll.scrollLeft=100;
        const scrolled=scroll.scrollLeft, scrolledToggleHit=hits(toggle);
        const layers={lead:getComputedStyle(el).zIndex,tab:getComputedStyle(tab).zIndex,overflow:getComputedStyle(scroll).overflow,clip:getComputedStyle(scroll).clipPath,gap,tabHit,toggleHit,scrolled,scrolledToggleHit,shadow:getComputedStyle(tab).boxShadow};
        out.push({theme,kind:el.dataset.case,host:rect(el),mode:rect(mode),toggle:rect(toggle),hostCss:css(el),modeCss:css(mode),toggleCss:css(toggle),pseudo:{content:pseudo.content,width:pseudo.width},layers,secondary:getComputedStyle(el).getPropertyValue('--bg-secondary'),bg:getComputedStyle(el).getPropertyValue('--color-bg'),border:getComputedStyle(el).getPropertyValue('--color-border')});
      }
    } document.getElementById('result').textContent=JSON.stringify(out);
    </script>`;
    const file = path.join(dir, 'fixture.html'); fs.writeFileSync(file, html);
    const run = spawnSync(binary, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * 0.0.0.0', `--user-data-dir=${path.join(dir,'profile')}`, '--dump-dom', `file://${file}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr);
    const rows = JSON.parse(run.stdout.match(/<pre id="result">([^<]+)<\/pre>/)[1]);
    console.log(JSON.stringify(rows));
    for (const r of rows) {
      assert.equal(r.hostCss.background, r.modeCss.background);
      assert.equal(r.host.height, 30.5); assert.equal(r.toggle.height, 30.5); assert.equal(r.toggle.width, 30.5);
      assert.equal(r.hostCss.radius, '999px'); assert.equal(r.toggleCss.padding, '0px');
      assert(['none','normal'].includes(r.pseudo.content));
      assert.equal(r.host.width, r.mode.width + 2 + r.toggle.width);
      const overflow = r.kind.endsWith('-true'), l = r.layers;
      assert.equal(l.gap,4); assert(l.toggleHit); assert(l.tabHit); assert(l.scrolledToggleHit);
      if (overflow) {
        assert.equal(l.lead,'5'); assert.equal(l.tab,'auto');
        assert.equal(l.overflow,'auto hidden'); assert(l.scrolled>0);
      } else {
        assert.equal(l.lead,'1'); assert.equal(l.tab,'2');
        assert.equal(l.overflow,'visible'); assert.equal(l.clip,'none'); assert.equal(l.scrolled,0);
      }
      assert.notEqual(l.shadow,'none');
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
