import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { createGlobalTabFocusController } from "../src/lib/globalTabFocusNav.mjs";
import { observeChatDropBlockingOverlays } from "../src/lib/chatDropSurfaceRegistry.js";
import { observeMove } from "../src/lib/nativeViewportVisibility.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("globalTabFocusNav ignores streaming text/style/class/inactive-layer churn and coalesces real structural updates", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div class="app-top-bar">
        <div class="app-top-bar__center">
          <div class="main-mode-bar"><div class="tabs">
            <button class="tab-button">Chat</button>
            <button class="tab-button">Settings</button>
          </div></div>
        </div>
      </div>
      <div class="conversation-bar">
        <div class="conversation-tabs">
          <button class="conversation-tab" data-tab-id="c1">Tab 1</button>
          <button class="conversation-tab" data-tab-id="c2">Tab 2</button>
        </div>
      </div>
      <div class="chat-panel-layer is-active">
        <div class="chat-area-scroll">
          <div class="markdown-content"><p id="stream-p">hello</p></div>
          <div class="tool-card" tabindex="0"><div class="tool-card-body"><pre id="tool-out">log</pre></div></div>
          <div class="markdown-content-toolbar-end"><button id="copy-btn">Copy</button><button id="retry-btn">Retry</button></div>
        </div>
      </div>
      <div class="chat-panel-layer" aria-hidden="true">
        <div class="chat-area-scroll"><div class="markdown-content"><p id="inactive-p">bg</p></div></div>
      </div>
    </body></html>`,
    { url: "http://localhost:4000/" },
  );

  const { window } = dom;
  const { document } = window;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  let rectCalls = 0;

  window.Element.prototype.getClientRects = function getClientRects() {
    rectCalls += 1;
    return [{ width: 80, height: 24 }];
  };
  window.requestAnimationFrame = (cb) => window.setTimeout(() => cb(Date.now()), 0);
  window.cancelAnimationFrame = (id) => window.clearTimeout(id);

  globalThis.window = window;
  globalThis.document = document;
  globalThis.MutationObserver = window.MutationObserver;

  const ctrl = createGlobalTabFocusController({ win: window, doc: document });
  const detach = ctrl.attach();
  try {
    // Baseline after initial attach sync
    const baselineCalls = rectCalls;
    assert.ok(baselineCalls > 0, "initial roving sync should inspect visible controls");

    const streamP = document.getElementById("stream-p");
    const toolOut = document.getElementById("tool-out");
    const inactiveP = document.getElementById("inactive-p");

    // Simulate 40 high-frequency streaming text/style/class mutations + inactive panel updates
    for (let i = 0; i < 40; i += 1) {
      streamP.textContent = `chunk ${i}`;
      streamP.style.opacity = String(0.9 + (i % 5) * 0.02);
      streamP.className = `chunk-${i % 3}`;
      const span = document.createElement("span");
      span.textContent = `tok-${i}`;
      streamP.appendChild(span);
      toolOut.textContent = `stdout line ${i}`;
      inactiveP.className = `bg-${i % 2}`;
    }

    await sleep(220);
    assert.equal(
      rectCalls,
      baselineCalls,
      "streaming text/style/class/non-roving/inactive-layer mutations must trigger ZERO roving layout scans",
    );

    // Real structural addition (new conversation tab) should sync after debounce
    const tabsWrap = document.querySelector(".conversation-tabs");
    const tab3 = document.createElement("button");
    tab3.className = "conversation-tab";
    tab3.setAttribute("data-tab-id", "c3");
    tab3.textContent = "Tab 3";
    tabsWrap.appendChild(tab3);

    await sleep(220);
    assert.equal(tab3.getAttribute("tabindex"), "-1", "new conversation tab must receive roving tabindex after debounced sync");
    assert.ok(rectCalls > baselineCalls, "real structural roving control addition should run sync");
  } finally {
    detach();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.MutationObserver = prevMO;
    dom.window.close();
  }
});

test("chatDropSurfaceRegistry avoids O(subtree) querySelector on attribute churn while catching real modals", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="chat-host" class="chat-body-main"><div id="stream-node">text</div></div>
    </body></html>`,
    { url: "http://localhost:4000/" },
  );
  const { window } = dom;
  const { document } = window;
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  globalThis.window = window;
  globalThis.document = document;
  globalThis.MutationObserver = window.MutationObserver;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  let qsCalls = 0;
  const origQs = window.Element.prototype.querySelector;
  window.Element.prototype.querySelector = function patchedQs(sel) {
    qsCalls += 1;
    return origQs.call(this, sel);
  };

  let changes = 0;
  const hostEl = document.getElementById("chat-host");
  const stop = observeChatDropBlockingOverlays(hostEl, () => {
    changes += 1;
  });

  try {
    const streamNode = document.getElementById("stream-node");
    for (let i = 0; i < 40; i += 1) {
      streamNode.className = `s-${i % 4}`;
      streamNode.style.opacity = String(0.5 + (i % 5) * 0.1);
      streamNode.textContent = `token ${i}`;
    }
    await sleep(30);
    assert.equal(qsCalls, 0, "attribute/text churn must NOT run Element.prototype.querySelector over subtrees");
    assert.equal(changes, 0, "streaming churn must not schedule overlay notifications");

    // Real blocking modal mount should trigger notification
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    await sleep(30);
    assert.equal(changes, 1, "mounting a real aria-modal must notify observer");

    // Real blocking overlay attribute toggle should trigger notification
    const overlay = document.createElement("div");
    overlay.className = "chat-tab-overlay";
    overlay.setAttribute("aria-hidden", "true");
    document.body.appendChild(overlay);
    await sleep(30);
    const beforeToggle = changes;
    overlay.setAttribute("aria-hidden", "false");
    await sleep(30);
    assert.equal(changes, beforeToggle + 1, "toggling aria-hidden on .chat-tab-overlay must notify observer");
  } finally {
    stop();
    window.Element.prototype.querySelector = origQs;
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
    dom.window.close();
  }
});

test("observeMove never self-excites on ratio===0 or subpixel mismatch, yet tracks real translation", async () => {
  const prevDoc = globalThis.document;
  const prevIO = globalThis.IntersectionObserver;
  const prevRO = globalThis.ResizeObserver;

  const createdIOs = [];
  class FakeIntersectionObserver {
    constructor(cb, options) {
      this.cb = cb;
      this.options = options;
      this.disconnected = false;
      createdIOs.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    emit(ratio) {
      if (this.disconnected) return;
      this.cb([{ intersectionRatio: ratio }]);
    }
  }

  let roInstance = null;
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      roInstance = this;
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }

  globalThis.document = { documentElement: { clientWidth: 1440, clientHeight: 900 } };
  globalThis.IntersectionObserver = FakeIntersectionObserver;
  globalThis.ResizeObserver = FakeResizeObserver;

  try {
    // Case 1: ratio === 0 on stationary element must NOT spin or call onMove
    {
      createdIOs.length = 0;
      let moveCount = 0;
      const el = {
        isConnected: true,
        getBoundingClientRect: () => ({ left: 600.5, top: 84.5, width: 500, height: 700 }),
      };
      const stop = observeMove(el, () => { moveCount += 1; });
      for (let i = 0; i < 6; i += 1) {
        const latest = createdIOs[createdIOs.length - 1];
        if (latest && !latest.disconnected) latest.emit(0);
        await sleep(140);
      }
      assert.equal(moveCount, 0, "stationary ratio===0 must never fire spurious onMove");
      assert.ok(createdIOs.length <= 3, `stationary ratio===0 must cap IO recreation (got ${createdIOs.length})`);
      stop();
    }

    // Case 2: subpixel float32/double mismatch on stationary element must NOT spin or fire onMove
    {
      createdIOs.length = 0;
      let moveCount = 0;
      const el = {
        isConnected: true,
        getBoundingClientRect: () => ({ left: 600.25, top: 84.75, width: 500.5, height: 700.25 }),
      };
      const stop = observeMove(el, () => { moveCount += 1; });
      // Within epsilon (0.99995 vs 1) -> ignored immediately
      createdIOs[0].emit(0.99995);
      assert.equal(createdIOs.length, 1, "sub-epsilon float jitter must not recreate IntersectionObserver");
      assert.equal(moveCount, 0);

      // Larger initial clipping mismatch (0.998 vs 1) -> calibrates with skip=true, capped if still diverging
      createdIOs[0].emit(0.998);
      if (createdIOs[1]) createdIOs[1].emit(0.997);
      if (createdIOs[2]) createdIOs[2].emit(0.996);
      assert.equal(moveCount, 0, "initial threshold calibration on stationary rect must not call onMove");
      assert.ok(createdIOs.length <= 3, `stationary threshold calibration must be bounded (got ${createdIOs.length})`);
      stop();
    }

    // Case 3: zero-size element waits via ResizeObserver (zero polling) and wakes on non-zero resize
    {
      createdIOs.length = 0;
      roInstance = null;
      let rect = { left: 0, top: 0, width: 0, height: 0 };
      let moveCount = 0;
      const el = { isConnected: true, getBoundingClientRect: () => rect };
      const stop = observeMove(el, () => { moveCount += 1; });
      assert.ok(roInstance, "zero-size element should attach ResizeObserver instead of polling");
      assert.equal(createdIOs.length, 0);
      rect = { left: 29, top: 84, width: 600, height: 700 };
      roInstance.trigger();
      assert.equal(moveCount, 1, "waking from zero-size to visible must report move");
      assert.equal(createdIOs.length, 1, "waking from zero-size must arm IntersectionObserver");
      stop();
    }

    // Case 4: genuine drawer push-translation (left: 29 -> 120 -> 220 -> 316) fires onMove every step
    {
      createdIOs.length = 0;
      let left = 29;
      let moveCount = 0;
      const el = {
        isConnected: true,
        getBoundingClientRect: () => ({ left, top: 84, width: 600, height: 700 }),
      };
      const stop = observeMove(el, () => { moveCount += 1; });
      // Initial observation settles at ratio=1
      createdIOs[0].emit(1);
      for (const nextLeft of [120, 220, 316]) {
        left = nextLeft;
        const latest = createdIOs[createdIOs.length - 1];
        latest.emit(0.8);
        createdIOs[createdIOs.length - 1].emit(1);
      }
      assert.equal(moveCount, 3, "every real drawer translation step must invoke onMove");
      stop();
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.IntersectionObserver = prevIO;
    globalThis.ResizeObserver = prevRO;
  }
});

test("cobrowserPasswordPreload ignores non-form DOM/style/class churn while still detecting injected password forms", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body><div id="app"><span id="ticker">0</span></div></body></html>`,
    { url: "https://example.com/dashboard" },
  );
  const { window } = dom;
  const { document } = window;
  document.hasFocus = () => true;

  let pwQueries = 0;
  const origQsa = document.querySelectorAll.bind(document);
  document.querySelectorAll = (sel) => {
    if (String(sel).includes('input[type="password"]')) pwQueries += 1;
    return origQsa(sel);
  };

  const sent = [];
  const preloadSrc = fs.readFileSync(path.join(desktopRoot, "bridge/cobrowserPasswordPreload.js"), "utf8");
  const sandbox = {
    window,
    document,
    location: window.location,
    Node: window.Node,
    Event: window.Event,
    HTMLInputElement: window.HTMLInputElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window),
    crypto: globalThis.crypto,
    URL,
    setTimeout,
    clearTimeout,
    process: { isMainFrame: true },
    require: (id) => {
      if (id === "electron") {
        return {
          ipcRenderer: {
            send: (ch, payload) => sent.push({ ch, payload }),
            on: () => {},
            removeListener: () => {},
          },
        };
      }
      throw new Error(`unexpected require: ${id}`);
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(preloadSrc, sandbox, { filename: "cobrowserPasswordPreload.js" });

  try {
    // Let initial DOMContentLoaded scan settle before measuring non-form churn
    await sleep(120);
    const app = document.getElementById("app");
    const ticker = document.getElementById("ticker");
    const basePwQueries = pwQueries;

    // 40 non-form style/class/div/text mutations + transitionend/animationend (simulating a busy SPA/dashboard)
    for (let i = 0; i < 40; i += 1) {
      ticker.textContent = String(i);
      ticker.style.transform = `translateX(${i}px)`;
      ticker.className = `tick-${i % 3}`;
      const row = document.createElement("div");
      row.textContent = `row ${i}`;
      app.appendChild(row);
      ticker.dispatchEvent(new window.Event("transitionend", { bubbles: true }));
      ticker.dispatchEvent(new window.Event("animationend", { bubbles: true }));
    }
    await sleep(140);
    assert.equal(
      pwQueries,
      basePwQueries,
      "busy non-form page churn and transition/animation events must trigger ZERO password DOM scans",
    );

    // Injecting an actual password input should trigger scan
    const form = document.createElement("form");
    const pw = document.createElement("input");
    pw.type = "password";
    form.appendChild(pw);
    app.appendChild(form);
    await sleep(140);
    assert.ok(pwQueries > basePwQueries, "injecting a real password input must still trigger password scan");
  } finally {
    dom.window.close();
  }
});

test("computer-use-border.html gates edge-breathe infinite animation on html[data-active=\"1\"] and app.css pauses inactive chat layers", () => {
  const borderHtml = fs.readFileSync(path.join(desktopRoot, "bridge/computer-use-border.html"), "utf8");
  const appCss = fs.readFileSync(path.join(desktopRoot, "src/app.css"), "utf8");

  assert.match(
    borderHtml,
    /html\[data-active="1"\]\s+\.edge-frame,\s*html\[data-active="1"\]\s+\.edge-glow,\s*html\[data-active="1"\]\s+\.edge-fade\s*\{\s*animation:\s*edge-breathe/,
    "edge-breathe infinite animation must be gated on html[data-active=\"1\"]",
  );
  const edgeFrameRule = borderHtml.match(/\.edge-frame\s*\{[^}]*\}/)?.[0] || "";
  assert.doesNotMatch(edgeFrameRule, /animation:\s*edge-breathe/, "inactive .edge-frame must not run edge-breathe animation");

  assert.match(
    appCss,
    /\.chat-panel-layer:not\(\.is-active\),\s*\.chat-panel-layer:not\(\.is-active\)\s+\*\s*\{\s*animation-play-state:\s*paused\s*!important;/,
    "inactive .chat-panel-layer must pause descendant CSS animations",
  );
});
