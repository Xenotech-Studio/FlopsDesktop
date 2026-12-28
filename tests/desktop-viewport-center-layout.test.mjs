import test from "node:test";
import assert from "node:assert/strict";
import {
  computeSettingsBodyLayout,
  computeTopBarLayout,
  estimateMacTrafficLightSafeLeft,
} from "../src/utils/desktopViewportCenterLayout.mjs";

test("estimateMacTrafficLightSafeLeft adapts to page zoom and ignores docked DevTools", () => {
  assert.equal(
    estimateMacTrafficLightSafeLeft({ outerWidth: 1440, innerWidth: 1440, outerHeight: 900, innerHeight: 900 }),
    76,
  );
  // Zoomed out to 0.75x: 68pt occupies ~91 CSS px + 8px gap = 99 CSS px
  assert.equal(
    estimateMacTrafficLightSafeLeft({ outerWidth: 1080, innerWidth: 1440, outerHeight: 675, innerHeight: 900 }),
    99,
  );
  // Zoomed in to 1.25x: 68pt occupies ~55 CSS px + 8px gap = 63 CSS px
  assert.equal(
    estimateMacTrafficLightSafeLeft({ outerWidth: 1500, innerWidth: 1200, outerHeight: 1000, innerHeight: 800 }),
    63,
  );
  // Docked side DevTools (outerW/innerW != outerH/innerH): falls back safely to zoom=1 (76px)
  assert.equal(
    estimateMacTrafficLightSafeLeft({ outerWidth: 1440, innerWidth: 1000, outerHeight: 900, innerHeight: 900 }),
    76,
  );
});

test("computeTopBarLayout centers full capsule within <= 1 CSS px across wide Windows and macOS viewports", () => {
  const widths = [1920, 1440, 1280, 1024, 768];
  // 0, 1, 2 usage rings + update ring capsule widths
  const capsuleWidths = [358, 396, 434, 472];

  for (const platform of ["win32", "darwin", "other"]) {
    for (const W of widths) {
      for (const capsuleW of capsuleWidths) {
        const layout = computeTopBarLayout({
          viewportWidth: W,
          capsuleNaturalWidth: capsuleW,
          endContentWidth: 0,
          platform,
          captionControlsWidth: 138,
          macSafeLeft: 76,
        });
        // Wide enough when half leftover >= max(startMin, endMin)
        const minSafe = platform === "win32" ? 146 : platform === "darwin" ? 76 : 20;
        const canCenter = (W - capsuleW) / 2 >= minSafe;
        if (canCenter) {
          assert.equal(layout.belowControls, false, `${platform} W=${W} cap=${capsuleW}`);
          assert.equal(layout.compact, false, `${platform} W=${W} cap=${capsuleW}`);
          assert.ok(
            Math.abs(layout.centerOffset) <= 1,
            `${platform} W=${W} cap=${capsuleW} expected |offset|<=1 got ${layout.centerOffset}`,
          );
          assert.equal(layout.isCentered, true);
        }
        // Never collides with platform safe insets when overlaid on titlebar row
        if (!layout.belowControls) {
          assert.ok(
            layout.capsuleLeft >= layout.safeLeftPx - 0.01,
            `${platform} W=${W} cap=${capsuleW}: left ${layout.capsuleLeft} < safeLeft ${layout.safeLeftPx}`,
          );
          assert.ok(
            layout.capsuleRight <= W - layout.safeRightPx + 0.01,
            `${platform} W=${W} cap=${capsuleW}: right ${layout.capsuleRight} > W-safeRight ${W - layout.safeRightPx}`,
          );
        }
      }
    }
  }
});

test("computeTopBarLayout smoothly shifts on medium Windows/macOS widths and drops below controls when too narrow", () => {
  // Windows W=768 with 3 tabs + 2 usage rings + update ring (472px):
  // Ideal centered right = (768 + 472)/2 = 620, safeRight boundary = 768 - 146 = 622 -> still centered!
  const win768 = computeTopBarLayout({
    viewportWidth: 768,
    capsuleNaturalWidth: 472,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(win768.belowControls, false);
  assert.ok(Math.abs(win768.centerOffset) <= 1);
  assert.ok(win768.capsuleRight <= 768 - 146 + 0.01);

  // Windows W=680 with 472px capsule: fits on row 1 (680 - 20 - 146 = 514 >= 472), shifts left to clear caption buttons
  const win680 = computeTopBarLayout({
    viewportWidth: 680,
    capsuleNaturalWidth: 472,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(win680.belowControls, false);
  assert.ok(win680.capsuleLeft >= 12);
  assert.ok(win680.capsuleRight <= 680 - 146 + 0.01);

  // Windows W=600 with 472px capsule: 600 - 20 - 146 = 434 < 472 -> drops cleanly below caption controls and re-centers!
  const win600 = computeTopBarLayout({
    viewportWidth: 600,
    capsuleNaturalWidth: 472,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(win600.belowControls, true);
  assert.equal(win600.compact, false);
  assert.ok(Math.abs(win600.centerOffset) <= 1);

  // Windows W=420 with 472px capsule: drops below controls AND enters compact mode to avoid clipping
  const win420 = computeTopBarLayout({
    viewportWidth: 420,
    capsuleNaturalWidth: 472,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(win420.belowControls, true);
  assert.equal(win420.compact, true);
  assert.equal(win420.singleColumn, true);

  // macOS W=540 with 472px capsule and 76px traffic lights: 540 - 76 - 20 = 444 < 472 -> drops below traffic lights
  const mac540 = computeTopBarLayout({
    viewportWidth: 540,
    capsuleNaturalWidth: 472,
    platform: "darwin",
    macSafeLeft: 76,
  });
  assert.equal(mac540.belowControls, true);
  assert.ok(Math.abs(mac540.centerOffset) <= 1);

  // macOS W=600 with 472px capsule and 76px traffic lights: fits on row 1, shifts right to stay >= 76px
  const mac600 = computeTopBarLayout({
    viewportWidth: 600,
    capsuleNaturalWidth: 472,
    platform: "darwin",
    macSafeLeft: 76,
  });
  assert.equal(mac600.belowControls, false);
  assert.ok(mac600.capsuleLeft >= 76 - 0.01);
  assert.ok(mac600.capsuleRight <= 600 - 12 + 0.01);
});

test("computeTopBarLayout accommodates top-right widgets without shifting wide center and wraps when tight", () => {
  // Wide Windows 1920 with 180px top-right widgets: stays centered at 960px, widgets keep 134px caption inset
  const wide = computeTopBarLayout({
    viewportWidth: 1920,
    capsuleNaturalWidth: 396,
    endContentWidth: 180,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(wide.belowControls, false);
  assert.equal(wide.widgetsWrapped, false);
  assert.equal(wide.endPadRightPx, 134);
  assert.ok(Math.abs(wide.centerOffset) <= 1);

  // Medium Windows 900 with 396px capsule + 180px widgets: stays single-row, capsule shifts left so widgets don't clip
  const med = computeTopBarLayout({
    viewportWidth: 900,
    capsuleNaturalWidth: 396,
    endContentWidth: 180,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(med.belowControls, false);
  assert.equal(med.widgetsWrapped, false);
  assert.ok(med.capsuleRight + 8 + 180 <= 900 - 146 + 0.01);

  // Tight Windows 700 with 434px capsule + 180px widgets: widgets wrap to row 2, capsule stays safe on row 1
  const tight = computeTopBarLayout({
    viewportWidth: 700,
    capsuleNaturalWidth: 434,
    endContentWidth: 180,
    platform: "win32",
    captionControlsWidth: 138,
  });
  assert.equal(tight.belowControls, false);
  assert.equal(tight.widgetsWrapped, true);
  assert.equal(tight.endPadRightPx, 0);
  assert.ok(tight.capsuleRight <= 700 - 146 + 0.01);
});

test("computeSettingsBodyLayout centers constrained sections on viewport midpoint regardless of sidebar or scrollbar", () => {
  const cases = [
    { W: 1920, sidebar: 252, maxW: 640, pad: 28, scrollbar: 6 },
    { W: 1920, sidebar: 252, maxW: 680, pad: 28, scrollbar: 0 },
    { W: 1920, sidebar: 252, maxW: 720, pad: 28, scrollbar: 17 },
    { W: 1920, sidebar: 320, maxW: 640, pad: 28, scrollbar: 6 },
    { W: 1440, sidebar: 204, maxW: 640, pad: 28, scrollbar: 6 },
    { W: 1440, sidebar: 204, maxW: 680, pad: 28, scrollbar: 6 },
    { W: 1440, sidebar: 204, maxW: 720, pad: 28, scrollbar: 6 },
    { W: 1024, sidebar: 162.4, maxW: 640, pad: 28, scrollbar: 6 },
  ];

  for (const c of cases) {
    const layout = computeSettingsBodyLayout({
      viewportWidth: c.W,
      mainLeft: c.sidebar,
      mainClientWidth: c.W - c.sidebar - c.scrollbar,
      padLeft: c.pad,
      padRight: c.pad,
      maxWidth: c.maxW,
    });
    assert.equal(layout.constrained, true);
    assert.ok(
      Math.abs(layout.centerOffset) <= 1,
      `W=${c.W} sidebar=${c.sidebar} maxW=${c.maxW} sb=${c.scrollbar}: offset=${layout.centerOffset}`,
    );
    assert.ok(layout.innerLeft >= c.sidebar + c.pad - 0.01);
    assert.ok(layout.innerRight <= c.W - c.scrollbar - c.pad + 0.01);
  }
});

test("computeSettingsBodyLayout relaxes cleanly when narrow without overlapping sidebar or clipping", () => {
  // W=1024 with maxW=720: idealLeft=(1024-720)/2=152 < sidebar(162.4)+pad(28)=190.4 -> clamps to marginLeft=0
  const narrow1024 = computeSettingsBodyLayout({
    viewportWidth: 1024,
    mainLeft: 162.4,
    mainClientWidth: 1024 - 162.4 - 6,
    padLeft: 28,
    padRight: 28,
    maxWidth: 720,
  });
  assert.equal(narrow1024.marginLeftPx, 0);
  assert.equal(narrow1024.innerLeft, 190.4);
  assert.equal(narrow1024.innerWidth, 720);
  assert.ok(narrow1024.innerRight <= 1024 - 6 - 28 + 0.01);

  // W=768 with maxW=640: availWidth = 768 - 136.8 - 6 - 56 = 569.2 < 640 -> fills available width, marginLeft=0
  const narrow768 = computeSettingsBodyLayout({
    viewportWidth: 768,
    mainLeft: 136.8,
    mainClientWidth: 768 - 136.8 - 6,
    padLeft: 28,
    padRight: 28,
    maxWidth: 640,
  });
  assert.equal(narrow768.marginLeftPx, 0);
  assert.equal(narrow768.innerWidth, 569.2);
  assert.ok(narrow768.innerLeft >= 136.8 + 28 - 0.01);

  // Full-width sections (agents / devices): maxWidth=null -> unconstrained, marginLeft=0
  const full = computeSettingsBodyLayout({
    viewportWidth: 1920,
    mainLeft: 252,
    mainClientWidth: 1920 - 252,
    padLeft: 24,
    padRight: 24,
    maxWidth: null,
  });
  assert.equal(full.constrained, false);
  assert.equal(full.marginLeftPx, 0);
  assert.equal(full.innerWidth, 1920 - 252 - 48);
});
