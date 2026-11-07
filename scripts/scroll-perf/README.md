# Scroll latency diagnostic (development only)

## Normal dev app — no extra windows

Open the FlowTask canvas in the normal dev app. In its renderer Console:

```js
window.__FT_SCROLL_PERF = true
// Pan normally for several seconds, including momentum.
window.__FT_SCROLL_PERF = false
```

Stopping prints a human-readable table and the absolute JSON path. The fixed
file is `<Electron userData>/diagnostics/scroll-perf/latest.json`; each sample
overwrites the previous sample. No task titles or project contents are recorded.
`window.__FT_SCROLL_PERF_RESULT` contains the last summary and path.
The native timing flag is toggled by IPC: no environment variable or rebuild
is needed between samples. The initial code update still needs the usual dev
restart to load the updated native addon/preload.

```js
window.__FT_PAN_SCALE = 1.0 // immediate; try 0.5 / 1.0 / 1.2 / 1.5
```

This is an **absolute multiplier**, not a multiplier on the old 0.5. The new
default is 1.0; 0.5 reproduces the old extra halving for comparison.
The main process converts AppKit deltas to renderer CSS coordinates by dividing
by page zoom. Core previously multiplied those deltas by 0.5. A scale of 1.0 removes
that extra halving; AppKit deltas are OS-processed scrolling distances, not a
measurement of physical finger distance. Do not claim 0.5 proves the stutter's
cause. Invalid/nonfinite/nonpositive/>4 values fall back to 1.0.
Apple's `scrollingDeltaY` documentation says to scroll by the returned amount
when precise deltas are available:
https://developer.apple.com/documentation/appkit/nsevent/scrollingdeltay

The diagnostic bridge is exposed only by the unpackaged dev host, only to its
main frame. Production and Web fallback semantics remain unchanged. Measurement
does not create a window and is not auto-started by yarn dev. The old standalone
fixture below now requires the additional explicit `--open-window` argument.

Run from FlopsDesktop, with the installed Electron 45 and Node 22:

```sh
node scripts/build-native-scroll.cjs && ./node_modules/.bin/electron scripts/scroll-perf/run.cjs --open-window -ApplePersistenceIgnoreState YES
```

Click **开始真实触控板记录**, pan over the canvas for about two seconds including
momentum, then click **停止并保存**. The window and terminal show the JSON path.
No countdown or auto-advance. Close this isolated window when finished.

The fixture renders the actual FlowChart and 372 actual EditableNodes with
synthetic tasks. It does not load the user's project, accounts, database, media,
edges or custom groups. `backgroundThrottling=false` applies to this fixture only
to keep focus changes from invalidating comparisons. This is NOT an end-to-end
measurement of the user's full Desktop shell/project.

Reproducible synthetic comparison (run sequentially, same display/settings):

```sh
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --open-window --auto -ApplePersistenceIgnoreState YES
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --open-window --auto --batch -ApplePersistenceIgnoreState YES
node scripts/scroll-perf/trace-summary.cjs <printed-directory>/trace.json
```

Each auto trial sends 200 samples over two seconds at 100 Hz through the real
main-process routing/preload/renderer. First 150 have phase=4, final 50 have
momentumPhase=4. Real native delivery is suspended during synthetic playback to
avoid mixed input. A 100 ms drain is included in the recording. Native-to-main
latency is **unavailable** for synthetic events; never fill it with zero.

`--batch` is a measurement-only rAF candidate. It is not included by product
webpack, does not modify core, and must not be described as a deployed fix.
Gating still happens for each input. Accepted pan transforms are accumulated;
zoom flushes pending pan. AppKit phase classification remains unchanged.

## Measurement definitions and limitations

- Native-to-main: opt-in `FLOPS_SCROLL_PERF` field computed inside the native
  callback using AppKit uptime minus NSEvent.timestamp, including TSFN queueing.
  The runner enables it; production leaves it off. This is not sensor-to-photon.
- IPC: main send to preload callback, epoch-based high-resolution clocks adjusted
  by a minimum-RTT clock exchange. Renderer timer quantization means sub-0.1 ms
  differences should not be treated as significant.
- Receive-to-DOM: preload callback to MutationObserver seeing viewport style
  change. This is DOM commit, **not pixels reaching the display**. Multiple
  coalesced samples share that commit timestamp; uncommitted count is reported.
- React Profiler: subtree commit actualDuration, not GPU/frame time. A fixture-only
  loader counts actual memoized EditableNode function invocations.
- rAF intervals: callback cadence. `longFrames` means >1.5 times median; it is not
  proof of compositor drops. Trace separately reports AnimationFrame::Render and
  AnimationFrame::Presentation. Presentation gaps can exceed rAF gaps.
- Trace render-stage duration excludes other main-thread work, raster and GPU
  work; moving work inside rAF changes which stage accounts for it.
- First warm-up trial accidentally mixed physical input with synthetic input and
  one occluded/throttled trial had zero rAF samples. Neither is a valid comparison.

On the measured 120 Hz display, 100 Hz input has less than one event per frame;
rAF batching is not guaranteed to reduce work and can add latency. Do not deploy
it based only on a lower count of setViewport calls. Collect the actual project
and physical-device trace before attributing the user's perceived stutter.

## Recorded comparison — 2026-11-07 (not a product fix)

Same fixture and trace instrumentation; 200 synthetic events, 372 nodes, observed
120 Hz rAF. Values below are median / p95 in milliseconds unless stated otherwise.

| Metric | Current implementation | rAF candidate |
| --- | ---: | ---: |
| Native event → main | Not measured (synthetic) | Not measured (synthetic) |
| Main → preload | 0.087 / 0.183 | 0.032 / 0.232 |
| Preload → viewport DOM style commit | 1.400 / 2.100 | 5.600 / 9.500 |
| React subtree commit actualDuration | 0.100 / 0.300 | 0.100 / 0.300 |
| Trace AnimationFrame::Render | 0.159 / 0.245 | 1.030 / 1.677 |
| rAF interval | 8.300 / 8.700 | 8.300 / 9.000 |
| rAF longest interval | 9.400 | 9.400 |
| Trace presentation interval | 8.333 / 16.667 | 8.333 / 16.667 |
| Trace longest presentation gap | 20.999 | 16.832 |
| EditableNode render invocations during pan | 0 | 0 |
| Events per recorded frame (includes drain) | 0.8 | 0.8 |
| Subtree commits | 400 | 394 |

No long rAF intervals (>1.5×median), but presentation has double-frame gaps: do
not call this "zero dropped frames". A single maximum improvement is insufficient
evidence of smoothness. The candidate adds DOM commit delay without improving
presentation p95; it was deliberately **not** applied to product core.

Raw artifacts on the measurement Mac:

- Baseline directory: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-kWsEZd`
- Candidate directory: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-S6XNkx`

These are local temporary artifacts, not portable committed test fixtures.
The real project's edges, groups/media and physical input-to-display path remain
unverified. The diagnosis is incomplete; do not infer that the user's symptom
is absent merely because this fixture's React workload is small.
