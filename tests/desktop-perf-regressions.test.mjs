import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { createGlobalTabFocusController } from "../src/lib/globalTabFocusNav.mjs";
import { observeChatDropBlockingOverlays } from "../src/lib/chatDropSurfaceRegistry.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, "..");

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("globalTabFocusNav ignores streaming churn while preserving layer deactivation, inline display panes, nested safety actions, wrapper classes, and max-wait flush", async () => {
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
      <div class="chat-panel-layer is-active" id="active-layer">
        <div class="cowriter-doc-pane-shell" id="retained-pane" style="display: none; width: 480px;">
          <button data-cowriter-doc-tab="d1" id="doc-tab-1">Doc 1</button>
          <button data-cowriter-doc-tab="d2" id="doc-tab-2">Doc 2</button>
        </div>
        <div class="custom-dynamic-shell is-collapsed" id="custom-shell">
          <div class="conversation-status-capsules">
            <button class="conversation-status-capsule" id="cap-1">Cap 1</button>
            <button class="conversation-status-capsule" id="cap-2">Cap 2</button>
          </div>
        </div>
        <div class="chat-area-scroll">
          <div class="markdown-content"><p id="stream-p">hello</p></div>
          <div class="tool-card" tabindex="0">
            <div class="tool-card-body" id="tool-body"><pre class="tool-card-pre" id="tool-out">log</pre></div>
          </div>
          <div class="markdown-content-toolbar-end"><button id="copy-btn">Copy</button><button id="retry-btn">Retry</button></div>
        </div>
      </div>
      <div class="chat-panel-layer" id="inactive-layer" aria-hidden="true">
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
    // Respect inline display:none and .is-collapsed on element or ancestor for realistic jsdom visibility
    for (let cur = this; cur && cur.nodeType === 1; cur = cur.parentElement) {
      if (cur.style?.display === "none" || cur.classList?.contains("is-collapsed")) return [];
    }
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
    const baselineCalls = rectCalls;
    assert.ok(baselineCalls > 0, "initial roving sync should inspect visible controls");

    const streamP = document.getElementById("stream-p");
    const toolOut = document.getElementById("tool-out");
    const inactiveP = document.getElementById("inactive-p");
    const retainedPane = document.getElementById("retained-pane");

    // 1. Streaming text/style(opacity)/class churn + pure width resize on pane shell + inactive layer churn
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

    // 2. Defect 4B: Kept-alive `.cowriter-doc-pane-shell` revealing via inline `style.display` removal
    const docTab2 = document.getElementById("doc-tab-2");
    assert.equal(docTab2.getAttribute("tabindex"), null, "hidden doc tab starts unmanaged");
    retainedPane.style.display = "";
    await sleep(220);
    assert.equal(docTab2.getAttribute("tabindex"), "-1", "revealed kept-alive doc tab must get roving tabindex=-1");

    // Pure width resize without display/visibility change must not trigger roving sync
    const afterRevealCalls = rectCalls;
    retainedPane.style.width = "520px";
    await sleep(220);
    assert.equal(rectCalls, afterRevealCalls, "pure width style resize without display/visibility change must not resync");

    // 2b. Defect 4C: Unlisted dynamic wrapper container toggling class to reveal roving controls
    const cap2 = document.getElementById("cap-2");
    assert.equal(cap2.getAttribute("tabindex"), null, "collapsed wrapper capsule starts unmanaged");
    document.getElementById("custom-shell").classList.remove("is-collapsed");
    await sleep(220);
    assert.equal(cap2.getAttribute("tabindex"), "-1", "unlisted dynamic wrapper class toggle must sync roving tabindex");

    // 3. Defect 4D: Wrapped `.tool-card-safety-actions` inserted into `.tool-card-body`
    const toolBody = document.getElementById("tool-body");
    const safetyWrap = document.createElement("div");
    safetyWrap.className = "decision-wrapper";
    safetyWrap.innerHTML = `<div class="tool-card-safety-actions"><button id="allow-btn">Allow</button><button id="deny-btn">Deny</button></div>`;
    toolBody.appendChild(safetyWrap);
    await sleep(220);
    assert.equal(
      document.getElementById("deny-btn").getAttribute("tabindex"),
      "-1",
      "wrapped .tool-card-safety-actions buttons inside .tool-card-body must receive roving tabindex",
    );

    // Toggling hidden on wrapper inside .tool-card-body must also resync
    safetyWrap.setAttribute("hidden", "");
    await sleep(220);
    assert.equal(
      document.getElementById("deny-btn").hasAttribute("data-roving-tab-managed"),
      false,
      "hiding wrapper inside .tool-card-body must restore managed roving attributes",
    );

    // 4. Defect 4E: Sustained <150ms structural mutations must still flush within max-wait (400ms)
    const tabsWrap = document.querySelector(".conversation-tabs");
    const preBurstCalls = rectCalls;
    for (let i = 0; i < 6; i += 1) {
      const btn = document.createElement("button");
      btn.className = "conversation-tab";
      btn.setAttribute("data-tab-id", `burst-${i}`);
      btn.textContent = `Burst ${i}`;
      tabsWrap.appendChild(btn);
      await sleep(80);
    }
    assert.ok(rectCalls > preBurstCalls, "max-wait bound must prevent starvation under sustained <150ms mutations");
    await sleep(200);
    assert.equal(
      tabsWrap.querySelector('[data-tab-id="burst-5"]').getAttribute("tabindex"),
      "-1",
      "final burst tab must be synced after trailing flush",
    );

    // 5. Defect 4A: `.chat-panel-layer` removing `.is-active` (with no other active layer) must NOT self-filter
    const activeLayer = document.getElementById("active-layer");
    const copyBtn = document.getElementById("copy-btn");
    assert.equal(copyBtn.hasAttribute("data-roving-tab-managed"), true);
    activeLayer.classList.remove("is-active");
    await sleep(220);
    assert.equal(
      copyBtn.hasAttribute("data-roving-tab-managed"),
      false,
      "removing .is-active from .chat-panel-layer must restore managed roving attributes inside deactivated layer",
    );
  } finally {
    detach();
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
    globalThis.MutationObserver = prevMO;
    dom.window.close();
  }
});

test("chatDropSurfaceRegistry avoids subtree querySelector on streaming churn while catching portal backdrops and inline style toggles", async () => {
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="chat-host" class="chat-body-main"><div id="stream-node">text</div></div>
      <div id="portal-backdrop" class="modal-backdrop is-hidden"><div role="dialog" aria-modal="true" id="portal-modal">Modal</div></div>
      <div id="tab-overlay" class="chat-tab-overlay" style="display: none;">Overlay</div>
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

  let changes = 0;
  const hostEl = document.getElementById("chat-host");
  const stop = observeChatDropBlockingOverlays(hostEl, () => {
    changes += 1;
  });

  // Instrument querySelector AFTER initial overlay seed so we measure ongoing mutation cost
  let qsCalls = 0;
  const origQs = window.Element.prototype.querySelector;
  window.Element.prototype.querySelector = function patchedQs(sel) {
    qsCalls += 1;
    return origQs.call(this, sel);
  };

  try {
    const streamNode = document.getElementById("stream-node");
    for (let i = 0; i < 40; i += 1) {
      streamNode.className = `s-${i % 4}`;
      streamNode.style.opacity = String(0.5 + (i % 5) * 0.1);
      streamNode.textContent = `token ${i}`;
    }
    await sleep(30);
    assert.equal(qsCalls, 0, "streaming attribute/text churn must NOT run Element.prototype.querySelector over subtrees");
    assert.equal(changes, 0, "streaming churn must not schedule overlay notifications");

    // Defect 3A: Outer portal backdrop toggling class / aria-hidden / style must notify (Fail-Closed)
    const backdrop = document.getElementById("portal-backdrop");
    backdrop.classList.remove("is-hidden");
    await sleep(30);
    assert.equal(changes, 1, "toggling class on outer portal backdrop containing aria-modal must notify observer");

    backdrop.style.display = "none";
    await sleep(30);
    assert.equal(changes, 2, "toggling inline style on outer portal backdrop containing aria-modal must notify observer");

    // Defect 3B: Direct inline style toggle on `.chat-tab-overlay` must notify
    const overlay = document.getElementById("tab-overlay");
    overlay.style.display = "block";
    await sleep(30);
    assert.equal(changes, 3, "toggling inline style on .chat-tab-overlay must notify observer");

    // Dynamically mounted portal wrapper + later wrapper class toggle must also notify
    const dynBackdrop = document.createElement("div");
    dynBackdrop.className = "dyn-backdrop";
    dynBackdrop.innerHTML = `<div class="cobrowser-jsdialog">Alert</div>`;
    document.body.appendChild(dynBackdrop);
    await sleep(30);
    assert.equal(changes, 4, "mounting wrapped .cobrowser-jsdialog must notify observer");
    dynBackdrop.classList.add("is-hidden");
    await sleep(30);
    assert.equal(changes, 5, "toggling class on dynamically mounted backdrop wrapper must notify observer");

    // Removing a blocking overlay class in-place (without unmounting DOM) must also notify
    const jsDialog = dynBackdrop.firstElementChild;
    jsDialog.classList.remove("cobrowser-jsdialog");
    await sleep(30);
    assert.equal(changes, 6, "removing .cobrowser-jsdialog class in-place must notify observer");

    overlay.classList.remove("chat-tab-overlay");
    await sleep(30);
    assert.equal(changes, 7, "removing .chat-tab-overlay class in-place must notify observer");
    assert.equal(qsCalls, 0, "attribute checks on backdrops/overlays must stay O(overlays) with ZERO querySelector calls");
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

test("cobrowserPasswordPreload ignores non-form churn on non-login pages while detecting pre-mounted hidden password reveal via ancestor style/class/hidden and multi-password forms", async () => {
  // Part A: Busy non-login page (no password inputs) -> ZERO scans on DOM/style/class/animation churn
  {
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
          return { ipcRenderer: { send: () => {}, on: () => {}, removeListener: () => {} } };
        }
        throw new Error(`unexpected require: ${id}`);
      },
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(preloadSrc, sandbox, { filename: "cobrowserPasswordPreload.js" });

    try {
      await sleep(120);
      const app = document.getElementById("app");
      const ticker = document.getElementById("ticker");
      const basePwQueries = pwQueries;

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
    } finally {
      dom.window.close();
    }
  }

  // Part B (Defects 2A & 2B): Pre-mounted hidden password container revealed via ancestor style/class/hidden
  // MUST trigger scan & offer suggestions even when username is in a sibling container or tab is unfocused.
  {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <form id="login-form">
          <div id="user-step"><input id="user-input" type="text" autocomplete="username" /></div>
          <div id="pw-step" style="display: none;"><input id="pw-input" type="password" /></div>
          <div id="pw-confirm-step" hidden><input id="pw-confirm" type="password" /></div>
        </form>
        <div id="noise">ticker</div>
      </body></html>`,
      { url: "https://example.com/login" },
    );
    const { window } = dom;
    const { document } = window;
    document.hasFocus = () => true;

    // Make getClientRects / getBoundingClientRect respect ancestor display:none and hidden
    const isElementHidden = (el) => {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (cur.hasAttribute("hidden") || cur.style?.display === "none") return true;
      }
      return false;
    };
    window.Element.prototype.getClientRects = function () {
      return isElementHidden(this) ? [] : [{ width: 200, height: 32 }];
    };
    window.Element.prototype.getBoundingClientRect = function () {
      return isElementHidden(this)
        ? { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
        : { left: 20, top: 20, width: 200, height: 32, right: 220, bottom: 52 };
    };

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
      getComputedStyle: (el) => ({ visibility: isElementHidden(el) ? "hidden" : "visible", opacity: "1", display: isElementHidden(el) ? "none" : "block" }),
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
      await sleep(120);
      // Unrelated sibling noise on login page must still NOT trigger scan
      const noise = document.getElementById("noise");
      const beforeNoise = pwQueries;
      for (let i = 0; i < 20; i += 1) {
        noise.className = `n-${i}`;
        noise.style.opacity = String(0.5 + (i % 4) * 0.1);
      }
      await sleep(120);
      assert.equal(pwQueries, beforeNoise, "unrelated non-ancestor churn on login page must not rescan");

      // Focus username input (sibling container), then reveal pre-mounted `#pw-step` via ancestor style removal
      const userInput = document.getElementById("user-input");
      userInput.focus();
      const beforeReveal = pwQueries;
      const beforeFocusMsgs = sent.filter((m) => m.payload?.kind === "focus").length;
      document.getElementById("pw-step").style.display = "";
      await sleep(140);
      assert.ok(pwQueries > beforeReveal, "revealing pre-mounted hidden password container via ancestor style must trigger scan");
      const afterFocusMsgs = sent.filter((m) => m.payload?.kind === "focus").length;
      assert.equal(afterFocusMsgs, beforeFocusMsgs + 1, "revealing password step while username focused must offer suggestions");

      // Defect 2B: Even when unfocused, revealing a 2nd password container in same form must trigger scan
      userInput.blur();
      document.hasFocus = () => false;
      const beforeSecondReveal = pwQueries;
      document.getElementById("pw-confirm-step").removeAttribute("hidden");
      await sleep(140);
      assert.ok(pwQueries > beforeSecondReveal, "revealing a second password container even when unfocused must trigger scan");
    } finally {
      dom.window.close();
    }
  }
});

test("computer-use-border.html gates edge-breathe infinite animation on html[data-active=\"1\"] and app.css pauses inactive chat layers including pseudo-elements", () => {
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
    /\.chat-panel-layer:not\(\.is-active\),\s*\.chat-panel-layer:not\(\.is-active\)\s+\*,\s*\.chat-panel-layer:not\(\.is-active\)\s+\*::before,\s*\.chat-panel-layer:not\(\.is-active\)\s+\*::after\s*\{\s*animation-play-state:\s*paused\s*!important;/,
    "inactive .chat-panel-layer must pause descendant and pseudo-element CSS animations",
  );
});
