# Scroll latency diagnostic (development only)

## Streaming Markdown / canvas — 2026-11-08

```sh
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --stream-benchmark
# Explicitly creates a NEW real agent conversation through the logged-in local
# Core bridge (no tools requested, no existing conversation touched):
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --stream-benchmark --real-agent
```

Hidden fixture: real 372-node FlowChart plus shared ChatMessageList, MarkdownContent
and ReactMarkdown. History has 30 synthetic messages; the synthetic live response
starts with 60 Markdown sections and appends one section every 50ms. No artificial
busy loop. Real mode uses actual model SSE text from the Core bridge, batched with
rAF to match the existing host stream publication policy, starting from empty.
Input is synthetic 100Hz pan/pinch through the existing IPC path; gestures, gain,
gates and pan implementation are unchanged. This is real network + shared UI,
NOT a full ChatConversationPanel/ProjectChatDock/voice/activities integration test.

Both baseline and optimized synthetic runs use the same data, two trials per
streaming gesture. Numbers are main-send→viewport DOM median/p95/max in ms:

| Scenario | Before | After | Long rAF intervals before → after |
| --- | ---: | ---: | ---: |
| Idle pinch | 2.394 / 3.006 / 8.025 | 2.186 / 2.924 / 8.731 | 1 → 1 |
| Streaming pinch (400 inputs) | 2.550 / 13.024 / 16.188 | 2.249 / 4.394 / 6.293 | 1/548 → 0/548 |
| Streaming pan (400 inputs) | 2.377 / 11.271 / 16.476 | 2.119 / 3.272 / 7.328 | 2/547 → 0/548 |
| Idle pan | 2.170 / 2.985 / 5.190 | 2.113 / 2.943 / 9.793 | 0 → 0 |

Long rAF means >1.5× median callback interval, not compositor dropped frames.
Measurement includes the 100ms source drain and 200ms finish drain. All 200 input
events per synthetic trial reach a viewport commit; no task body rerenders.

React Profiler component/subtree `actualDuration` (render work attributed to a
commit, NOT DOM commit/layout/paint wall time), synthetic streaming pinch:

| Component/subtree | Before median/p95/max | After median/p95/max |
| --- | ---: | ---: |
| ReactMarkdown (changing body) | 8.0 / 9.6 / 14.0 | 0.6 / 0.7 / 1.0 |
| ChatMessageList (inclusive) | 8.7 / 10.7 / 14.8 | 2.3 / 2.7 / 2.9 |

ChatMessageList commits about 20/s (86 callbacks in two trials including finishes).
Nested profiler durations must not be added. Historical MarkdownContent wrappers
still receive inexpensive callbacks; their unchanged ReactMarkdown subtrees already
bail out. This is repeated full parsing of the growing live body, NOT evidence
that every historical message reparses, and not a 30–50ms commit in this fixture.
The host already rAF-batches token publication, so adding another rAF would not
address this dominant cost. Fix: reuse safe completed Markdown sections in shared
flops-chat-ui. Risky cross-section syntax uses the original whole-document path.

Real-agent runs (different generated content, therefore observational corroboration,
NOT a controlled identical-text before/after comparison):

- Before: conversation `bef2dcf470b7409bb9d68ab7af024bec`, 3171 text chunks;
  ChatMessageList ~41 commits/s, render median/p95/max 3.0/5.0/9.6ms;
  ReactMarkdown 2.3/4.2/8.6ms. Mixed pan/pinch DOM latency 2.321/6.734/23.571ms.
- After: conversation `cecfa1ed6d4f4835b55dc6e90f3e8fb2`, 3065 text chunks;
  ChatMessageList ~41 commits/s, render 1.4/2.0/2.7ms;
  ReactMarkdown 0.4/0.6/0.9ms. Mixed pan/pinch DOM latency 2.254/4.354/8.415ms.
- Each real run has 3000 input samples, zero long rAF intervals. Real gestures,
  complete host tree, auto-scroll layout effects and activity/voice updates remain
  unverified; do not extrapolate this fix to all high-frequency UI sources.

Static audit: host stream session already batches via rAF; MarkdownContent already
memoizes unchanged historical bodies. ChatConversationPanel's follow-scroll layout
effect and file-card scrollHeight reads still run on stream state changes; no
isolated evidence here assigns them a cost, so they were not blindly modified.

Raw artifacts:

- Baseline: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-OSbahO`
- Optimized: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-rs5gZw`

Earlier warm-ups used an old fixture-only pan rAF branch and/or unbatched real SSE;
those runs are excluded from this comparison. Temporary real-agent JSON stores
only this test's generated text/timing. Test conversations are left in the account,
not silently deleted. No credentials or existing messages are recorded.

## Busy renderer / DOM-input experiment — 2026-11-08 (NOT deployed)

```sh
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --load-benchmark
```

Explicit hidden/offscreen Electron 45.0.0 experiment; never runs with normal dev.
Runs IPC idle, browser-input idle, IPC busy and browser-input busy, twice each.
Each trial sends 200 inputs at 100Hz to the same 372-node canvas, with the same
viewport, direction and total displacement. Busy means 500 React list rows update
every 200ms plus an **explicit simulated 40ms non-yielding layout-effect/commit**.
This is a controlled stress load, not a measurement of a real application's update.

IPC goes through the fixture preload and current product canvas binder. Browser
input uses `webContents.sendInputEvent(mouseWheel)`, not `dispatchEvent`; every
received wheel is asserted `isTrusted=true`. The experimental listener does the
same gates/preventDefault and directly calls the same ReactFlow setViewport.
Classification is **pre-established as pan**, the most favorable case: no classifier
IPC delay, expiry or ambiguity. This is NOT a complete hybrid implementation.
Neither path measures device/OS/TSFN latency or physical display presentation.

Electron's injected browser input coalesces here. We reconstruct source-to-DOM
latencies from conserved delta units, retaining each receiver's source timestamps
in raw JSON. Both modes are asserted to end at `{x:400,y:200,zoom:0.6}`, all 200
source units must reach DOM, and all pending records must drain. Thus coalescing
cannot masquerade as faster handling by silently dropping inputs. Start timestamps
are captured in main before injection/send; clocks use the same calibration.

Pooled two trials, milliseconds (median / p95 / maximum):

| Scenario | Source → viewport DOM |
| --- | ---: |
| IPC idle | 2.092 / 2.985 / 8.279 |
| Browser wheel idle | 23.930 / 32.700 / 34.069 |
| IPC busy (current product path) | 1.557 / 42.719 / 45.675 |
| Browser wheel busy (optimistic hybrid candidate) | 24.373 / 60.810 / 63.391 |

Browser callbacks per 200 inputs: idle 123/121, busy 110/110; all deltas conserved.
The busy DOM candidate did not approach idle latency. **Stop condition met: do
not deploy a hybrid on the assumption that DOM JS input can bypass a running
React commit.** Chromium may prioritize queued input but cannot preempt running
main-thread JS. The canvas cancels native scrolling and transforms with JS, so
compositor-native scrolling is not an interchangeable fast path.

Important limit: offscreen `sendInputEvent` is browser-injected trusted input,
not a physical trackpad. Its coalescing/delivery cadence is not proof that physical
wheel events have identical latency, nor that IPC always beats DOM input. This
experiment demonstrates failure of the proposed acceptance criterion in this
fixture, not a universal benchmark of Chromium input priority. A real classifier
would additionally have to address stale state and first-event misclassification.

Raw final artifacts:
`/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-5XNIoA`

References:
https://web.dev/articles/optimize-input-delay
https://www.electronjs.org/docs/latest/api/web-contents#contentssendinputeventinputevent

## Synthetic pinch comparison — 2026-11-08

Explicit, **hidden/offscreen** benchmark (never started by normal dev):

```sh
./node_modules/.bin/electron scripts/scroll-perf/run.cjs --pinch-benchmark --assert-optimized
```

Uses the same 372 real task nodes, development build, fixed starting viewport
`{x:0,y:0,zoom:0.6}`, and 200 events at 100 Hz for two seconds. Magnification is
0.001 each event, below the zoom limit. Runs pan / magnify / experimental magnify
rAF candidate twice. No real project, edges, media or groups. Frame rate requested
at 120 Hz; measured rAF median 8.3ms. Main sends through the fixture preload to
the actual canvas binder; native sensor/TSFN and production shell are NOT tested.
The visibility check is bypassed only for synthetic IPC to the hidden fixture.

The stop timestamp is captured in main immediately after the final send (not
after renderer acknowledgement). We wait 1.6s to observe draining. `stopToDOM`
is the last viewport style mutation minus that timestamp, clock-calibrated.
`pendingPeak` retrospectively counts sent events not yet processed; it is not
an OS queue measurement. A final event processed after stop is normal IPC latency,
not evidence of a sustained queue. Synchronous callback time excludes later
React work. rAF samples include drain; DOM commit is not display presentation.

Two trials pooled for median/p95; tails list the two trials. All units ms:

| Metric | Pan before | Magnify before | Pan after | Magnify after |
| --- | ---: | ---: | ---: | ---: |
| Synchronous event handling | 0.7 / 1.3 | 0.6 / 1.0 | 0.5 / 1.0 | 0.5 / 0.8 |
| Main send → viewport DOM | 1.639 / 2.556 | 6.416 / 12.683 | 1.483 / 2.395 | 1.435 / 2.278 |
| React commit duration | 0.1 / 0.3 | 1.8 / 4.9 | 0.1 / 0.3 | 0.1 / 0.3 |
| rAF intervals | 8.3 / 8.4 | 8.3 / 8.4 | 8.3 / 8.4 | 8.3 / 8.4 |
| Maximum rAF interval | 8.5 | 25.0 | 8.5 | 8.5 |
| Stop → final viewport DOM | 1.823, 1.228 | 5.780, 6.486 | 1.467, 1.309 | 1.762, 1.318 |
| Task body renders per 200 events | 0 | 74400 | 0 | 0 |

Input and applied rates stay about 100Hz before and after. Pending peak was 1–2;
one event processed after the final send in every immediate trial. All 200 events
reach a DOM commit. This fixture did NOT reproduce a long sustained backlog;
it did prove avoidable React work: every task subscribed to zoom although only
the milestone icon used it. The fix isolates that subscription in the icon,
preserving all style formulas, deltas, zoom gain, pan, gating and phase semantics.
No events are dropped. `--assert-optimized` verifies 200 events, no pending records,
zero task-body rerenders, exact accumulated zoom, and immediate pinch tail <16ms.

rAF candidate was rejected: magnify send→DOM median/p95 **10.897/19.124** before
and **5.738/9.312** after, versus immediate **6.416/12.683** and **1.435/2.278**.
Its stop tails were 10.598–15.477ms before and 4.527–9.051ms after. At 120Hz display
and 100Hz input there is little to coalesce, so deferral mostly adds waiting.
The candidate is fixture-only, not a product optimization.

Raw local artifacts (temporary, synthetic data):

- Before: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-qxBtoN`
- After: `/var/folders/fv/tzzxbnq16jd3n3rqpxj3lp2h0000gn/T/flops-scroll-perf-zS5My3`

These data demonstrate the scoped cost reduction, not full reproduction or proof
of physical pinch-to-display responsiveness in a user's project.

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
