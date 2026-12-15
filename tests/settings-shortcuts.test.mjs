import test from "node:test";
import assert from "node:assert/strict";
import {
  computeSettingsTabBadges,
  createSettingsEscapeController,
  isEmbeddedPageElement,
  isSettingsImeKeyEvent,
  isSettingsTabNavModifier,
  isTextEditableElement,
  resolveSettingsTabShortcut,
} from "../src/lib/settingsShortcuts.mjs";

const SECTION_IDS = [
  "general",
  "models",
  "usage",
  "agents",
  "devices",
  "skills",
  "account",
  "desktop",
  "deskPet",
  "shortcuts",
  "updates",
  "executor",
];

function keyEv(overrides = {}) {
  let prevented = false;
  let stopped = false;
  return {
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 0,
    target: null,
    get defaultPrevented() {
      return prevented;
    },
    get propagationStopped() {
      return stopped;
    },
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
    ...overrides,
  };
}

test("isSettingsTabNavModifier uses Command on macOS and Control on Windows/Linux exclusively", () => {
  assert.equal(isSettingsTabNavModifier({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, { mac: true }), true);
  assert.equal(isSettingsTabNavModifier({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, { mac: true }), false);
  assert.equal(isSettingsTabNavModifier({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }, { mac: true }), false);
  assert.equal(isSettingsTabNavModifier({ metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }, { mac: true }), false);

  assert.equal(isSettingsTabNavModifier({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }, { mac: false }), true);
  assert.equal(isSettingsTabNavModifier({ metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }, { mac: false }), false);
  assert.equal(isSettingsTabNavModifier({ metaKey: false, ctrlKey: true, altKey: false, shiftKey: true }, { mac: false }), false);
  assert.equal(isSettingsTabNavModifier({ metaKey: false, ctrlKey: true, altKey: true, shiftKey: false }, { mac: false }), false);
});

test("resolveSettingsTabShortcut jumps directly by digit 1..9 in actual tab order and ignores 0", () => {
  for (let i = 1; i <= 9; i++) {
    const macHit = resolveSettingsTabShortcut(
      keyEv({ metaKey: true, code: `Digit${i}`, key: String(i) }),
      { sectionIds: SECTION_IDS, activeSection: "general", mac: true },
    );
    assert.deepEqual(macHit, { type: "select", sectionId: SECTION_IDS[i - 1], digit: i });

    const winHit = resolveSettingsTabShortcut(
      keyEv({ ctrlKey: true, code: `Numpad${i}`, key: String(i) }),
      { sectionIds: SECTION_IDS, activeSection: "general", mac: false },
    );
    assert.deepEqual(winHit, { type: "select", sectionId: SECTION_IDS[i - 1], digit: i });
  }

  assert.equal(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, code: "Digit0", key: "0" }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: true,
    }),
    null,
  );
  // Wrong platform modifier must not match.
  assert.equal(
    resolveSettingsTabShortcut(keyEv({ ctrlKey: true, code: "Digit2", key: "2" }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: true,
    }),
    null,
  );
  assert.equal(
    resolveSettingsTabShortcut(keyEv({ altKey: true, code: "Digit2", key: "2" }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: false,
    }),
    null,
  );
});

test("resolveSettingsTabShortcut cycles immediately with ArrowUp/ArrowDown and wraps both ends", () => {
  // General (first) -> Up wraps to Executor (last)
  assert.deepEqual(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, key: "ArrowUp", code: "ArrowUp" }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: true,
    }),
    { type: "cycle", sectionId: "executor", delta: -1 },
  );

  // Executor (last) -> Down wraps to General (first)
  assert.deepEqual(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, key: "ArrowDown", code: "ArrowDown" }), {
      sectionIds: SECTION_IDS,
      activeSection: "executor",
      mac: true,
    }),
    { type: "cycle", sectionId: "general", delta: 1 },
  );

  // Windows/Linux Control+Down from deskPet (#9) -> shortcuts (#10)
  assert.deepEqual(
    resolveSettingsTabShortcut(keyEv({ ctrlKey: true, key: "ArrowDown", code: "ArrowDown" }), {
      sectionIds: SECTION_IDS,
      activeSection: "deskPet",
      mac: false,
    }),
    { type: "cycle", sectionId: "shortcuts", delta: 1 },
  );

  // Yields inside text-editable targets so native Cmd/Ctrl+Up/Down text cursor jumps stay intact
  assert.equal(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, key: "ArrowUp", code: "ArrowUp" }), {
      sectionIds: SECTION_IDS,
      activeSection: "agents",
      mac: true,
      targetEditable: true,
    }),
    null,
  );

  // Digit jump still works when focus is inside an input (matching allowInInput semantics)
  assert.deepEqual(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, code: "Digit2", key: "2" }), {
      sectionIds: SECTION_IDS,
      activeSection: "agents",
      mac: true,
      targetEditable: true,
    }),
    { type: "select", sectionId: "models", digit: 2 },
  );

  // Yields during IME, repeat, or already defaultPrevented
  assert.equal(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, code: "Digit2", key: "2", isComposing: true }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: true,
    }),
    null,
  );
  assert.equal(
    resolveSettingsTabShortcut(keyEv({ metaKey: true, key: "ArrowDown", repeat: true }), {
      sectionIds: SECTION_IDS,
      activeSection: "general",
      mac: true,
    }),
    null,
  );
});

test("computeSettingsTabBadges assigns 1..9, executor Esc hint, and cyclic up/down arrows", () => {
  const macFromGeneral = computeSettingsTabBadges({
    sectionIds: SECTION_IDS,
    activeSection: "general",
    mac: true,
    executorCmdHint: "Esc",
  });
  assert.deepEqual(macFromGeneral.get("general"), { number: 1 });
  assert.deepEqual(macFromGeneral.get("models"), { number: 2, direction: "down" });
  assert.deepEqual(macFromGeneral.get("deskPet"), { number: 9 });
  assert.equal(macFromGeneral.get("shortcuts"), undefined);
  assert.equal(macFromGeneral.get("updates"), undefined);
  assert.deepEqual(macFromGeneral.get("executor"), { label: "Esc", direction: "up" });

  const winFromUpdates = computeSettingsTabBadges({
    sectionIds: SECTION_IDS,
    activeSection: "updates",
    mac: false,
    executorCmdHint: "Esc",
  });
  assert.deepEqual(winFromUpdates.get("shortcuts"), { direction: "up" });
  assert.deepEqual(winFromUpdates.get("executor"), { direction: "down" });
  assert.deepEqual(winFromUpdates.get("general"), { number: 1 });
});

test("createSettingsEscapeController exits cleanly when unblocked, and respects priority guards", () => {
  let exited = 0;
  let blocked = false;
  let unsaved = false;
  let blurred = 0;
  let nowVal = 1000;
  let activeEl = { tagName: "BODY" };

  const ctrl = createSettingsEscapeController({
    isBlocked: () => blocked,
    hasUnsavedDraft: () => unsaved,
    onExitSettings: () => {
      exited += 1;
    },
    getActiveElement: () => activeEl,
    now: () => nowVal,
  });

  // 1. Plain Esc on clean Settings main page exits immediately
  const e1 = keyEv({ key: "Escape" });
  ctrl.onCaptureKeyDown(e1);
  assert.equal(ctrl.onBubbleKeyDown(e1), "exit");
  assert.equal(exited, 1);
  assert.equal(e1.defaultPrevented, true);

  // 2. Capture snapshot blocks synchronous modal unmount before bubble
  blocked = true;
  const e2 = keyEv({ key: "Escape" });
  ctrl.onCaptureKeyDown(e2);
  blocked = false; // simulated synchronous unmount in target/document handler
  assert.equal(ctrl.onBubbleKeyDown(e2), "blocked");
  assert.equal(exited, 1);

  // 3. IME composition and post-composition guard yield
  ctrl.onCompositionStart();
  const e3 = keyEv({ key: "Escape" });
  assert.equal(ctrl.onBubbleKeyDown(e3), "ime");
  ctrl.onCompositionEnd();
  nowVal += 20; // within 50ms post-composition guard
  const e4 = keyEv({ key: "Escape" });
  assert.equal(ctrl.onBubbleKeyDown(e4), "ime");
  assert.equal(exited, 1);
  nowVal += 100;

  // 4. Focused text input blurs on first Esc, does not exit; second Esc exits
  activeEl = {
    tagName: "INPUT",
    type: "text",
    blur() {
      blurred += 1;
      activeEl = { tagName: "BODY" };
    },
  };
  const e5 = keyEv({ key: "Escape", target: activeEl });
  ctrl.onCaptureKeyDown(e5);
  assert.equal(ctrl.onBubbleKeyDown(e5), "input-blur");
  assert.equal(blurred, 1);
  assert.equal(exited, 1);

  const e6 = keyEv({ key: "Escape" });
  ctrl.onCaptureKeyDown(e6);
  assert.equal(ctrl.onBubbleKeyDown(e6), "exit");
  assert.equal(exited, 2);

  // 5. Unsaved draft protects data even when blurred
  unsaved = true;
  const e7 = keyEv({ key: "Escape" });
  ctrl.onCaptureKeyDown(e7);
  assert.equal(ctrl.onBubbleKeyDown(e7), "unsaved-draft");
  assert.equal(exited, 2);

  // 6. Embedded iframe / webview yields
  unsaved = false;
  activeEl = { tagName: "WEBVIEW" };
  const e8 = keyEv({ key: "Escape", target: activeEl });
  assert.equal(ctrl.onBubbleKeyDown(e8), "embedded");
  assert.equal(exited, 2);

  // 7. Non-text inputs (radio/checkbox/range) do NOT block immediate exit
  activeEl = { tagName: "INPUT", type: "checkbox" };
  assert.equal(isTextEditableElement(activeEl), false);
  assert.equal(isEmbeddedPageElement({ tagName: "IFRAME" }), true);
  assert.equal(isSettingsImeKeyEvent(keyEv({ key: "Escape", keyCode: 229 })), true);
  const e9 = keyEv({ key: "Escape", target: activeEl });
  ctrl.onCaptureKeyDown(e9);
  assert.equal(ctrl.onBubbleKeyDown(e9), "exit");
  assert.equal(exited, 3);
});
