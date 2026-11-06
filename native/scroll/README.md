# Native canvas scroll

macOS only, Electron 45, N-API 8 (`node-addon-api`). The local AppKit monitor
observes and returns events unchanged; it does not request Accessibility access.
Only the main application window is observed. Main-process routing excludes
embedded native views; core hit-testing preserves DOM scroll exclusions.

```
NSEvent scroll/magnify → main/nativeScroll.js → bridge/preload.js
                     → window.flopsNativeScroll → core canvasWheel.js
```

Nonzero phase or momentumPhase means pan, including momentum. Both zero mean
mouse zoom. Magnify means pinch zoom. `hasPrecise` is diagnostic, not a device
classifier. No native capability means legacy DOM wheel zoom on all devices.

## Build and security

Run `yarn build:native-scroll` on macOS. The build uses the installed Electron
headers and architecture; `node scripts/build-native-scroll.cjs x64` explicitly
targets Intel (not validated by the arm64 smoke). Web has no native dependency.
Development start/electron scripts and macOS beforePack invoke this build.

The build publishes a freshly ad-hoc-signed and verified inode via atomic rename.
Do not copy over a live loaded Mach-O: cached page-signature state can disagree
with new file bytes. An exclusive build lock rejects concurrent rebuilds.
No Electron entitlements are relaxed by this script.

The `.node` is included under `app.asar.unpacked/native/scroll/bin/<arch>/`.
electron-builder re-signs nested Mach-O files with the application's Developer ID.
Release still requires hardened runtime, signing, notarization and existing
artifact verification gates. Development ad-hoc signing does not replace these.

## Isolated verification

`node --test scripts/test-native-scroll.cjs scripts/test-publish-native-scroll.cjs`

Run `scripts/smoke-native-scroll.cjs` with Electron and an isolated
`--user-data-dir`. It loads the real addon and preload, then uses synthetic IPC
samples to verify core routing. This is not a physical-device gesture test.
Use direct Electron for probes, not `yarn dev` (its predev stops other processes).
For packaging verify both the app and unpacked module with `codesign`, confirm
matching Team IDs, and require the normal notarization/artifact gates to pass.

Final physical checks: trackpad pan and momentum, both mice zoom, pinch, device
switching, embedded content and sidepanel scroll boundaries.
