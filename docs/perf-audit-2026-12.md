# Performance audit: trace opening and plot navigation (2026-12-07)

Revision audited: `3b6edec` (`main`, v1.4.0). Scope: performance only, of
(1) opening an ASCII trace (`.asc`, PCAN `.trc` v1.1) and (2) plot navigation
(zoom in, zoom out, pan, add and remove a signal). Priority is the hosted static
PWA (`spikes/pwa-local-engine/site`, the artifact deployed at
cantracediag.paulmondou.fr); server mode (`cantracediag serve`) is measured with
the same files for comparison. No application code was changed.

Earlier audits are not repeated here. `AUDIT_TECHNIQUE.md` (2026-07-25) only
asked, in its last section, for "performance and size budgets on realistic
traces for the PWA"; that is still open (README "Known limits": no
representative CI performance budget). Since then the server path gained 4x
faster ASC indexing and lazy per-signal decoding (`e8b6369`, `0c094f2`) and a
1 GiB qualification; the PWA engine was not touched by that work.

## Method

| Item | Value |
| --- | --- |
| Machine | Intel Core i7-12700H (20 threads), WSL2 Linux 6.18, 7.6 GiB RAM + 2 GiB swap |
| Browser | Chromium 151.0.7922.34, Playwright headless shell, viewport 1600x900, no GPU (software raster) |
| PWA | `node spikes/pwa-local-engine/build-browser.mjs` at `3b6edec` (build version `6848d633223912d7`), served by `python -m http.server` on loopback |
| Server | `cantracediag serve` (Python 3.14, DuckDB), `CANTRACEDIAG_EPHEMERAL=1`, same browser |
| Fixtures | `scripts/perf/generate_perf_trace.mjs`: 150 IDs (120 in the DBC, 30 unknown, 15 extended), DBC with 120 messages / 648 signals, periods 10 ms to 1 s (~5.4 kframes/s), DLC 8. Sizes 10 MiB, 100 MiB, 500 MiB, 1 GiB ASC; 100 MiB TRC. Kept under `tmp/perf/` (git-ignored) |
| Driver | `scripts/perf/browser_bench.py`: real UI (file inputs, Load button, signal checkboxes, synthetic `WheelEvent` on the canvas, pan through `setView(..., {preserveSpan: true})`, the call the pointer handler makes) |
| Engine breakdown | `scripts/perf/pwa_engine_profile.mjs`: the exact built PWA modules in Node 26, phase by phase, plus a `--cpu-prof` on 10 MiB |

Definitions:

- **Import ready**: click on Load until the UI shows the trace (LED `indexed`,
  summary and first trace page rendered), timed in the page.
- **Time to first plot**: import ready + adding the first signal until its
  series is painted (the UI plots nothing until a signal is chosen).
- **Long tasks**: `PerformanceObserver('longtask')` on the page main thread.
- **Memory**: CDP `JSHeapUsedSize`; RSS of the renderer and of the whole
  browser / server process tree sampled every 200 ms (peak).
- **Zoom/pan refresh**: one wheel notch (factor 0.8 / 1.25) or a pan of 10 % of
  the span, until the refetched series of all 8 plotted signals is painted.
  Median of 10 steps. Includes the UI's fixed 120 ms debounce
  (`plot.js:181`).
- **Sync**: the synchronous re-render on the old data right after the input.
- **Wheel burst**: 12 wheel events 16 ms apart; settle time until the refetch is
  painted, and the worst frame interval during the gesture.
- **Add / remove signal**: click on the checkbox until the series is plotted
  (add) or the band is gone (remove), with 8 signals = first signal of the
  8 heaviest (10 ms) messages, added one after the other.

Each cell is one run. Run-to-run variance seen on the PWA 10 MiB import:
1.3 s to 2.8 s over four runs (first run in a fresh shell slower).

## Results

### Opening a trace

| Trace | Mode | Import ready | Time to first plot | Longest main-thread task | JS heap after import | Peak RSS (renderer / browser / server) |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| ASC 10 MiB (164 k frames) | PWA | 1.34 s | 1.42 s | 1 306 ms | 155 MB | 494 / 885 / - MB |
| ASC 10 MiB | server | 1.57 s | 1.70 s | 84 ms | 4 MB | 261 / 653 / 343 MB |
| ASC 100 MiB (1.64 M frames) | PWA | **25.1 s** | 25.3 s | **24 294 ms** | **1 958 MB** | 2 599 / 2 992 / - MB |
| ASC 100 MiB | server | 12.5 s | 12.7 s | 61 ms | 4 MB | 270 / 668 / 613 MB |
| TRC 100 MiB (1.44 M frames) | PWA | 12.3 s | 12.5 s | 11 852 ms | 1 796 MB | 2 429 / 2 820 / - MB |
| TRC 100 MiB | server | 17.5 s | 17.6 s | 137 ms | 4 MB | 247 / 646 / 569 MB |
| ASC 500 MiB (8.2 M frames) | PWA | **renderer crashed (OOM) after ~95 s** | - | - | - | 4 768 / 5 147 / - MB |
| ASC 500 MiB | server | 61.0 s | 62.0 s | 76 ms | 3 MB | 247 / 648 / 818 MB |
| ASC 1 GiB (16.8 M frames) | PWA | **"indexed" with 0 frames, no error** | - | - | - | 2 123 / 2 509 / - MB |
| ASC 1 GiB | server | 138.1 s | 139.1 s | 117 ms | 3 MB | 239 / 637 / 1 026 MB |

PWA and server agree on frame, event and decode counts for every trace both
could open (for example 1 638 392 frames, 1 310 716 decoded, 8 events on ASC
100 MiB).

### Plot navigation (8 signals plotted)

| Trace | Mode | Zoom in | Zoom out | Pan | Sync re-render | Wheel burst settle / worst frame | Add signal (median) | Remove signal (median) |
| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| ASC 10 MiB | PWA | 237 ms | 264 ms | 232 ms | 1-2 ms | 521 ms / 67 ms | 86 ms | 68 ms |
| ASC 10 MiB | server | 188 ms | 177 ms | 169 ms | 1-2 ms | 520 ms / 50 ms | 134 ms | 75 ms |
| ASC 100 MiB | PWA | **977 ms** | **1 139 ms** | **1 162 ms** | 2 ms | 1 387 ms / **817 ms** | 272 ms | 121 ms |
| ASC 100 MiB | server | 211 ms | 216 ms | 213 ms | 1 ms | 603 ms / 50 ms | 179 ms | 83 ms |
| TRC 100 MiB | PWA | 925 ms | 908 ms | 891 ms | 1-2 ms | 1 209 ms / 700 ms | 201 ms | 92 ms |
| TRC 100 MiB | server | 214 ms | 213 ms | 213 ms | 1 ms | 552 ms / 50 ms | 180 ms | 83 ms |
| ASC 500 MiB | server | 243 ms | 226 ms | 222 ms | 1-2 ms | 1 089 ms / 183 ms | 929 ms | 747 ms |
| ASC 1 GiB | server | 418 ms | 410 ms | 222 ms | 2 ms | 3 240 ms / 900 ms | 1 113 ms | 393 ms |

Every refresh value includes the 120 ms debounce. Series payloads are bounded
(2 x plot width = ~2 600 points per signal, `signals.js:279`), so the JS
`renderPlot()` call itself stays at 1-4 ms at every size.

### Paint cost (same 8 signals, ~16 k points, renderPlot every frame)

| Mode | With glow (`shadowBlur = 4`) | Glow disabled (bench-only override) |
| --- | --- | --- |
| PWA 10 MiB | p50 50.0 ms, p95 83.3 ms per frame | p50 16.7 ms, p95 33.4 ms |
| server 10 MiB | p50 49.9 ms, p95 50.1 ms | p50 16.7 ms, p95 33.4 ms |

The JS part of `renderPlot()` is ~1 ms; the 50 ms is canvas rasterization of
the blurred strokes. Reserve: measured with software raster (no GPU in headless
WSL); a GPU-accelerated desktop browser may be cheaper.

### PWA engine breakdown (Node, same modules, ASC 100 MiB)

| Phase | Time | Heap after |
| --- | ---: | ---: |
| Read file as one string | 0.6 s | - |
| `parseAscText`: split lines, regex, per-frame objects | 8.5 s | 795 MB |
| Build items + sort by timestamp | 0.2 s | - |
| Decode every signal of every frame + ingest (6.05 M sample objects) | 10.0 s | 1 778 MB |
| `/api/signals` (`presentSignalKeys`) | 2.2 s | - |
| `/api/trace` first page of 200 rows | 1.5 s | - |
| `/api/series`, 8 signals, full range | 673 ms | - |
| `/api/series`, 8 signals, 1 % window | 661 ms | - |
| `/api/cursors`, 8 signals | 626 ms | - |

TRC 100 MiB: parse 6.9 s, decode + ingest 5.4 s. CPU profile on 10 MiB (top
self time): GC 14 %, `extractSignal` 12 %, `parseDataFrame` 10 %,
`ingestFrames` 7 %, `decodeFrame` 6 %, `parseBody` 6 %, `parseIntSafe` 5 %,
`presentSignalKeys` 4 %, series filter closure 4 %.

## Hotspots

Paths are in `spikes/pwa-local-engine/src/` unless stated (the built
`browser/*.mjs` have the same line numbers).

1. **Whole trace read as one string on the main thread** -
   `product-backend.ts:146` `await trace.text()`, then
   `local-backend.ts:33` parses it synchronously. The whole import (parse,
   decode, ingest, `/api/signals`, first trace page) runs as one task: 24.3 s of
   frozen tab at 100 MiB, no progress, cancel impossible (`/api/import-cancel`
   answers "Local imports finish synchronously"). No Web Worker is used. The
   streaming reader `importAscFile` (`asc.ts:60`) exists but is not used by the
   product path, and the 2026-07-22 worker spike (`spikes/pwa-500mb`, 60 MiB/s,
   ~1 MB heap at 500 MiB) was never adopted.
2. **1 GiB silent empty import** - above V8's maximum string length,
   `trace.text()` yields no usable text and the import completes as "indexed"
   with 0 frames and no error (measured). The 500 MiB file is read but the
   renderer is killed out of memory ~95 s later. The PWA has no size guard.
3. **Eager decode of every signal into per-sample objects** -
   `local-backend.ts:200-218` decodes all 648 DBC signals of every frame at
   import; `decode.ts:40` allocates one 7-field object per sample (with the
   message, signal, channel and unit strings repeated), kept in
   `store.ts:20` `samples: DecodedSignalSample[]`. 6 M objects = ~1 GB of the
   ~2 GB heap at 100 MiB, and half of the import time. Frames are kept as 14
   boxed JS arrays plus one `Uint8Array` per frame (`store.ts:5-18`), not the
   primitive columns the 0.2 storage decision called for
   (`storage-decision-2026-07-22.md`). The server decodes lazily per plotted
   signal.
4. **Every series request scans and sorts all samples** -
   `store.ts:140-163` `signalSeries` filters the 6 M-element array by
   message/signal, sorts, then filters by window: cost is the same for a 1 %
   window (661 ms) as for the full range (673 ms). No per-signal index, no
   time index, no level-of-detail cache. With 8 signals each zoom/pan step costs
   ~0.8-1 s at 100 MiB, and `fetchAllSeries` (`web/js/signals.js:290`) refetches
   every plotted signal on every view change, pan included. The same full scan
   is in `nearestSample` (`store.ts:165`, cursors 626 ms), `signalStats`,
   `signalIntegral` and `frameSignals`.
5. **Canvas glow rasterization** - `web/js/plot.js:122` `shadowBlur = 4` on
   every band: 50 ms frames instead of 16.7 ms whenever the plot repaints
   (zoom, pan, cursor drag), at every trace size and in both modes.
6. **Per-call full materializations** - `store.ts:132` `presentSignalKeys`
   builds a 6 M-entry string set on every `/api/signals` (2.2 s);
   `store.ts:279-355` `traceRows` builds a row object for every frame, sorts and
   slices 200 for each trace page (1.5 s at 100 MiB); `locateRow` does the same.
   Both run during import completion and again on later trace navigation.
7. **ASC line parser** - `asc.ts:46` splits the whole text into a line array;
   per line `trim`, `toLowerCase`, header split, the `TIMESTAMP` regex
   (`asc.ts:3`), `rest.split(/\s+/).filter` (`asc.ts:108`), one regex test per
   payload byte (`asc.ts:173`) and a hex string per frame. 8.5 s for 100 MiB
   (12 MiB/s) against 60 MiB/s for the spike scanner; the TRC path is ~2x
   faster end to end.
8. **UI side, both modes** - fixed 120 ms debounce floor on every zoom/pan
   (`plot.js:181`); add/remove rebuilds the whole 648-row signal list
   (`signals.js:232-257`, `renderSignalList`) and refreshes cursor readouts:
   ~70-90 ms for a removal at 10-100 MiB, independent of the trace in PWA.
9. **Server, large traces** - first plot of a signal decodes it lazily
   (`api.py:864` `_ensure_series_cached`): ~0.9-1.1 s per added signal at
   500 MiB-1 GiB. Zoom/pan stays at ~220-420 ms. During a wheel burst on 1 GiB
   the page showed main-thread long tasks up to 892 ms (not attributed in this
   run, see open questions). Import throughput is 7.4-8.2 MB/s
   (1 GiB in 138 s) with ~1 GB server RSS.

What was checked and is **not** a hotspot: IndexedDB / OPFS round trips (the
PWA persists only the DBC library and selections in `localStorage`; traces are
memory only), worker/UI serialization (no worker), JSON payload size of series
(bounded to ~2 600 points per signal), and the JS cost of `renderPlot` (1-4 ms).

## Prioritized fixes

Gains are estimates derived from the measured phase costs above, not
measurements of an implemented fix.

| # | Fix | Expected gain | Effort | Risk |
| --- | --- | --- | --- | --- |
| 1 | Import in a dedicated Web Worker, reading the `File` by chunks (`importAscFile` / TRC equivalent, the `pwa-500mb` scanner), posting progress, supporting cancel; meanwhile an explicit PWA size guard that refuses traces the engine cannot hold instead of the silent empty 1 GiB import | No main-thread freeze (24 s -> 0 long task at 100 MiB), real progress and cancel, removes the string-length ceiling and the silent 0-frame result | M (guard: S) | M: all queries must then go through the worker (or results transferred back) |
| 2 | Columnar store: frames in typed arrays (`Float64Array` time, `Uint32Array` id, one payload `Uint8Array` slab), samples decoded lazily per plotted signal into per-signal sorted `Float64Array` t/v (what the server does) | Import -10 s at 100 MiB (no eager decode), heap ~2 GB -> a few hundred MB, makes 500 MiB plausible in a tab; first add of a signal pays one decode pass (~tens of ms per signal at 100 MiB, estimate) | L | M: parity tests (`tests/*.test.ts`) cover decode results, but store API changes everywhere |
| 3 | Series index and LOD: per-signal sorted arrays + binary search on the window, and a precomputed min/max pyramid for decimation; refetch only on zoom, reuse/extend cached data on pan | Zoom/pan refresh at 100 MiB from ~1 s to the debounce floor (~130-150 ms); cursors/stats/integral from ~600 ms to sub-ms lookups | M (after #2) | L |
| 4 | Drop `shadowBlur` while interacting (or always, or pre-render the glow once into an offscreen canvas) | Paint 50 ms -> 16.7 ms per frame in both modes, smooth wheel and drag | S | L: visual only |
| 5 | Cache what import already knows: present signal keys and IDs at ingest, a time-ordered row index for trace pages and `locateRow` | -3.7 s of the 100 MiB import completion, trace paging from 1.5 s to O(page) | S-M | L |
| 6 | ASC parser without per-byte regex and whole-text split (indexOf-based tokenizer on chunks) | Parse 8.5 s -> ~2 s at 100 MiB (spike throughput 60 MiB/s) | S-M | L: ASC parity tests exist |
| 7 | UI: shorter or adaptive debounce (fire on wheel end or via `requestAnimationFrame`), incremental signal-list update on toggle | -50-100 ms per zoom/pan in both modes, add/remove ~70 ms -> a few ms of list work | S | L |
| 8 | Server: optional background decode of the plotted/restored selection after import, and investigate the long tasks seen during a 1 GiB wheel burst | First add at 500 MiB-1 GiB from ~1 s to the 200 ms range (estimate) | S-M | L |

Fixes 1 and 2 are the ones that change the PWA's capacity; 4 and 7 are cheap
and help both modes immediately; 3 needs 2.

## Fixes applied

Owner decisions (2026-12-07): the PWA targets 200 MB ASCII traces; 1 GB is out
of PWA scope (server mode keeps its 1 GiB qualification); TRC extended IDs are
out of scope for this round.

Bench protocol for every fix: local PWA build, `browser_bench.py --mode pwa`
on ASC 10 MiB, 100 MiB and 200 MiB (`--size 200M`, 3.28 M frames), 3 runs per
size, median shown. Same machine and browser as the audit. "Before" is the
build just before the fix. Raw JSON stays in `tmp/perf/results/`.

Baseline at `3b6edec` (medians of 3 runs):

| Metric | 10 MiB | 100 MiB | 200 MiB |
| --- | ---: | ---: | ---: |
| Import ready | 1.23 s | 14.1 s | 32.5 s |
| Longest main-thread task | 1 199 ms | 13 914 ms | 31 621 ms |
| JS heap after import | 158 MB | 1 193 MB | 2 611 MB |
| Zoom in / zoom out / pan refresh | 235 / 229 / 219 ms | 874 / 873 / 849 ms | 1 591 / 1 607 / 1 577 ms |
| Wheel burst settle / worst frame | 506 / 67 ms | 1 229 / 717 ms | 2 058 / 1 467 ms |
| Paint probe frame p50 / p95 | 33.4 / 50.1 ms | 50.0 / 66.7 ms | 83.3 / 100 ms |
| Add / remove signal (median) | 82 / 61 ms | 185 / 92 ms | 335 / 140 ms |

### Fix 4: canvas glow removed

`web/js/plot.js`: the step line no longer sets `shadowColor` / `shadowBlur`.
No display-options panel exists, so the glow is off with no toggle.

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Paint probe frame p50 | 33.4 -> 16.7 ms | 50.0 -> 33.3 ms | 83.3 -> 50.0 ms |
| Paint probe frame p95 | 50.1 -> 33.4 ms | 66.7 -> 33.4 ms | 100 -> 50.1 ms |
| Wheel burst settle | 506 -> 401 ms | 1 229 -> 1 027 ms | 2 058 -> 1 773 ms |
| Wheel burst worst frame | 67 -> 67 ms | 717 -> 667 ms | 1 467 -> 1 383 ms |
| Zoom in refresh | 235 -> 227 ms | 874 -> 869 ms | 1 591 -> 1 569 ms |
| Remove signal | 61 -> 57 ms | 92 -> 69 ms | 140 -> 103 ms |

Zoom/pan refresh is dominated by the series scan (hotspot 4) and stays
unchanged within noise. The paint probe at 100-200 MiB stays above 16.7 ms
with the glow gone; the frame loop then shares the main thread with GC of the
large heap.

### Fix 5 and the list part of fix 7: computed once, list updated in place

`src/store.ts`: present signal keys and IDs are tracked during
`ingestSamples` (message -> signal -> IDs map, no per-sample string), so
`/api/signals` no longer scans the samples. Trace pages and `locateRow` read
a time-ordered row index (`Uint32Array` + `Float64Array`) built once after
ingest: a merge when frames and events are already time-ordered, the former
stable sort otherwise. A page materializes only its own rows; a time range is
found by binary search. The `signal` filter reads the ingest map. A parity
test compares every filter, page and `locateRow` against the former
sort-and-slice algorithm, on ordered and unordered input.
`web/js/signals.js`: a signal toggle updates checkbox and swatch of the
rendered rows in place instead of rebuilding the 648-row list (full rebuild
kept under "shown only").

Engine phases, Node, ASC 100 MiB (3 runs, median):

| Phase | Before | After |
| --- | ---: | ---: |
| `/api/signals` | 1 857 ms | 1 ms |
| `/api/trace` first page (includes building the index) | 327 ms | 21 ms |
| Decode + ingest (now also tracks present signals) | 4 657 ms | 4 684 ms |

Browser bench (before = build with fix 4):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Import ready | 1.42 -> 1.18 s | 13.3 -> 11.6 s | 37.7 -> 26.3 s |
| Longest main-thread task | 1 369 -> 1 119 ms | 13 095 -> 11 082 ms | 36 169 -> 25 179 ms |
| Add signal (median) | 69 -> 30 ms | 168 -> 138 ms | 300 -> 255 ms |
| Remove signal (median) | 57 -> 14 ms | 69 -> 24 ms | 103 -> 49 ms |
| Zoom in refresh | 227 -> 221 ms | 869 -> 829 ms | 1 569 -> 1 553 ms |

Import times at 200 MiB vary by up to 8 s between runs (before: 29.8 to
39.7 s; after: 25.8 to 34.2 s). JS heap after import (median): 156 -> 125 MB
at 10 MiB, 970 -> 1 460 MB at 100 MiB, 2 214 -> 2 074 MB at 200 MiB. The
100 MiB rise is not attributed: single runs before already spread from 970 to
1 400 MB, and the index adds about 12 bytes per row (~20 MB at 100 MiB).

### Fix 1: import in a Web Worker, chunked read, size guard

`src/engine-worker.ts` hosts `LocalPwaBackend` in a dedicated module worker;
the page keeps a thin async proxy (`product-backend.ts`, `workerEngine`) and
every `/api/*` call becomes a message. `LocalPwaBackend.importFile` reads the
`File` in 8 MiB slices (`forEachTextLine` in `asc.ts`, the July streaming
reader generalized), so the trace is never one string. It posts progress per
chunk ("Reading trace 42% (84 / 200 MiB)") and per decode slice ("Decoding
frames 36%"), and checks a cancel flag between chunks and every ~50 ms of
decode. `/api/import-job` is answered on the page from the last progress
message; `/api/import-cancel` stops the worker. A cancelled or failed import
leaves the engine empty (the previous trace is purged first so two traces
never share the heap) and the UI says so. Node tests keep an in-process
engine; parity tests compare `importFile` with `importText` on every fixture,
at chunk sizes down to 7 bytes, with CRLF, and through a real
`MessageChannel`.

Size guard: `MAX_LOCAL_TRACE_BYTES` = 256 MiB, checked on `File.size` before
any read. Above it the UI shows "This trace is 1024 MiB. The browser app opens
traces up to 256 MiB. Open it with the CanTraceDiag server (server mode),
which imports ASC traces up to 1 GiB." Measured to set it (worker engine, one
run each): 200 MiB peaks at 3.1 GB renderer RSS; 300 MiB imports in 37.0 s and
peaks at 4.2 GB (zoom refresh 1.65 s); the audit's 500 MiB crashed the
renderer at 4.8 GB. 256 MiB keeps about 1 GB of that margin over the 200 MB
target. With the guard, t300M.asc and t1G.asc both end in the message above
within a second, LED idle, renderer at 139 MB.

Also fixed on the way: the static build's upload rewrite dropped
`abortActiveUpload`, so Cancel threw a `ReferenceError` in the PWA (it never
cancelled anything). The rewrite now defines it, and a bundle test checks
that every upload helper the shell calls is defined. The service worker now
caches `engine-worker.mjs` and `integral.mjs` (the latter was missing, so the
offline shell could not load the store); a bundle test checks every
`browser/*.mjs` is cached.

Browser bench (before = build with fixes 4, 5 and 7; 3 runs, median):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Import ready | 1.18 -> 1.24 s | 11.6 -> 10.4 s | 26.3 -> 23.4 s |
| Longest main-thread task during import | 1 119 -> 78 ms | 11 082 -> 70 ms | 25 179 -> 102 ms |
| Page JS heap after import | 125 -> 3.6 MB | 1 460 -> 3.2 MB | 2 074 -> 3.5 MB |
| Renderer RSS peak during import | 392 -> 375 MB | 1 880 -> 1 702 MB | 3 414 -> 3 139 MB |
| Zoom in / zoom out / pan refresh | 221 / 222 / 209 -> 137 / 136 / 136 ms | 829 / 844 / 848 -> 515 / 504 / 510 ms | 1 553 / 1 546 / 1 545 -> 1 055 / 1 053 / 1 049 ms |
| Wheel burst settle / worst frame | 397 / 67 -> 343 / 17 ms | 1 027 / 667 -> 240 / 33 ms | 1 725 / 1 333 -> 668 / 33 ms |
| Add / remove signal | 30 / 14 -> 31 / 14 ms | 138 / 24 -> 114 / 23 ms | 255 / 49 -> 211 / 49 ms |

Longest main-thread task per run after the fix: 70, 78, 111 ms at 10 MiB;
70, 64, 80 ms at 100 MiB; 94, 202, 102 ms at 200 MiB. There is exactly one
long task per import at every size: the post-import render of the 648-row
signal list and the layout that `resizeCanvas` forces right after (a CPU
profile puts it at 67 ms on 10 MiB and 65 ms on 200 MiB). Against the
target "no main-thread task over 200 ms during a 200 MB import": met in 2 of
3 runs at 200 MiB (94 and 102 ms), missed by 2 ms in one (202 ms), median
102 ms. The 202 ms run was not profiled; a likely cause is memory pressure
(3.5 GB browser RSS on a 7.6 GiB machine), not verified. Making the signal
list render incremental (fix 7) would shrink this task.

The page JS heap no longer holds the trace: the engine heap lives in the
worker, which the CDP page heap metric does not see; renderer RSS includes
it. Zoom/pan got faster because series scans no longer share the page thread
with the page's GC and paint; the scan itself (hotspot 4) is unchanged and
still sets the 200 MiB refresh at ~1 s. Import ready is about the same: the
same parse and decode now run in the worker.

### Fix 2: frames in typed columns, signals decoded when plotted

`src/frames.ts` holds every frame in typed columns: `Float64Array`
timestamps, `Uint32Array` ids, one byte for flags, DLC and decode status,
interned channel, direction, id hex, message and DBC names, and every payload
in one byte slab (about 40 bytes per frame). The importer pushes each parsed
line straight into it, so no per-frame object outlives its line. Import
then computes each frame's decode status without decoding a signal
(`Decoder.classify`: the same checks as `decodeFrame`, including "a signal
would read past the payload", from the payload length and the multiplexer
value) and records the present signals per id and multiplexer value. A
signal is decoded on first use (plot, cursor, stats, integral, export) from
the frames of its message ids into a per-signal column (`Float64Array` time,
value and order), then cached (least recently used dropped beyond 24 M
samples). `data_hex` is derived from the payload, as both parsers produced
it. Every former query keeps its exact order, filter and tie rules.

Parity: a throwaway dump of every API answer (status, signals, trace pages,
locate, report, series full / decimated / windowed, cursors, stats,
integral, CSV long and wide, frame signals) on 8 traces (the ASC/TRC
fixtures, no DBC, a multiplexed edge-case trace, a 2 MiB perf trace) is
byte-identical before and after. `tests/lazy-decode.test.ts` keeps that
check in CI against the former eager decode, on multiplexed, malformed,
remote, short-payload and shared-name messages.

Also: `forEachTextLine` now yields one macrotask per 8 MiB chunk, so a
cancel reaches the worker during the read even when the read resolves at
once. The worker-cancel test needed it: with the decode phase gone, its
poll no longer got a turn before the import ended.

Engine phases, Node (`pwa_engine_profile.mjs`, now on `importFile`), ASC
200 MiB, one run: import 16.0 s (read and parse 15.5 s, sort 0.07 s, decode
statuses 0.33 s, row index 0.07 s); JS heap after import 5 MB plus 176 MB of
typed arrays; process peak RSS 423 MB. First series of a signal (decode,
including the per-id frame index built once) 195 ms, same call cached 5 ms,
8 signals full range 311 ms, 8 signals on a 1 % window 29 ms, cursors on 8
signals 3 ms.

Browser bench (before = build with fixes 1, 4, 5 and 7; 3 runs, median):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Import ready | 1.24 -> 0.85 s | 10.4 -> 7.05 s | 23.4 -> 14.0 s |
| Renderer RSS peak during import | 375 -> 204 MB | 1 702 -> 371 MB | 3 139 -> 429 MB |
| Renderer RSS after import | 375 -> 211 MB | 1 721 -> 341 MB | 2 664 -> 428 MB |
| Worker JS heap after import (used / typed-array storage) | 129 / 2 -> 4.0 / 17 MB | 1 386 / 19 -> 0.9 / 107 MB | 1 667 / 38 -> 0.9 / 214 MB |
| Worker JS heap with 8 signals plotted | 134 / 2 -> 7.2 / 18 MB | 1 408 / 19 -> 1.0 / 120 MB | 1 708 / 38 -> 8.7 / 239 MB |
| Add signal (median of 8 / slowest of 8) | 31 / 34 -> 30 / 36 ms | 114 / 114 -> 47 / 150 ms | 211 / 230 -> 97 / 256 ms |
| Remove signal | 14 -> 14 ms | 23 -> 24 ms | 49 -> 49 ms |
| Zoom in / zoom out / pan refresh | 137 / 136 / 136 -> 151 / 153 / 142 ms | 515 / 504 / 510 -> 134 / 132 / 132 ms | 1 055 / 1 053 / 1 049 -> 135 / 133 / 133 ms |
| Wheel burst settle / worst frame | 343 / 17 -> 338 / 17 ms | 240 / 33 -> 367 / 33 ms | 668 / 33 -> 374 / 33 ms |
| Longest main-thread task during import | 78 -> 60 ms | 70 -> 60 ms | 102 -> 59 ms |

The worker heap is read through a browser-level CDP session
(`Runtime.getHeapUsage` on the worker target), added to `browser_bench.py`
with this fix; typed-array storage sits outside V8's `usedSize`, so both
are shown. The worker heap "before" values come from 3 extra runs of the
previous build (`4dccdce`) with the new bench; in those runs import ready
was 1.31 / 11.9 / 27.1 s and zoom in 136 / 529 / 1 050 ms, close to the
table's before column. The slowest add is the first one of the
run: it also builds the per-id frame index. At 200 MiB it is 26 ms slower
than before (230 -> 256 ms); the 7 others are faster. Zoom/pan refresh at 100-200 MiB
is now at the 10 MiB level (debounce plus a few ms of series work), so
hotspot 4 is gone for the PWA without fix 3. Wheel burst settle at 100 MiB
rose from 240 to 367 ms; the 10 and 200 MiB values did not, and it was not
attributed. Against the job targets at 200 MiB: import completes in 3 of 3
runs, worker JS heap 0.9 MB used plus 214 MB typed arrays, against
1 667 MB used before (target: well under 1.5 GB), add signal 97 ms median and 256 ms slowest (target: under
1 s). The read and parse phase (hotspot 7, fix 6) is now most of the
import time.

### Fix 6: ASC data lines read by character codes

In Node the chunked read and line split take 0.4 s of the 7.4 s ASC
100 MiB read and parse; the rest is the per-line work of
`AscScanner.feed` (the audit's CPU profile: `parseDataFrame`,
`parseBody`, `parseIntSafe`): `trim`, `toLowerCase`, the header check, the
timestamp regex, `split(/\s+/)`, one regex per payload byte, a frame
object with its hex string per line. `src/asc.ts` now has
`AscScanner.feedFrames(line, frames)`, which `importFile` calls for ASC.
A plain data line (`<ts> <channel> <id>[x] Rx|Tx d|r <dlc> <bytes>...`)
is read once by character codes and written straight into the
`FrameTable` (`pushFields`: no frame object, no hex string, `id_hex`
formatted once per id). Any other line, and any data line outside the
accepted subset (non-decimal channel, id over 8 hex digits, DLC written
with more than 3 digits, a byte over 255, a character other than space
or tab between tokens, non-ASCII text, a CR or U+2028/U+2029 anywhere),
goes through the former `feed` path unchanged. The block-split line
reader and `importText` are unchanged.

Parity: `tests/asc-fast-path.test.ts` compares every column of the frame
table, the events, the base and the line count of both paths on every
ASC fixture, about 50 edge-case lines in hex and decimal base, and 4 000
randomly mutated lines (seeded). A deliberate bug in the fast path (DLC
65 accepted, or CR not checked) makes it fail. The fix-2 dump of every
API answer on the 8 parity traces is byte-identical between `importFile`
(fast path) and `importText` (former parser), and a hash of every column
of the 100 MiB perf trace is identical between both paths.

Engine, Node, read and parse into the frame table (3 runs, median):
ASC 100 MiB 7.4 s -> 1.7 s (the chunked read and line split alone take
0.4 s). `pwa_engine_profile.mjs` on ASC 200 MiB, one run: read and parse
15.5 s -> 2.7 s, whole import 16.0 s -> 3.2 s, JS heap after import and
GC 5 MB -> 5 MB.

Browser bench (before = build with fixes 1, 2, 4, 5 and 7 at `7c67845`;
3 runs, median):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Import ready | 0.85 -> 0.30 s | 7.21 -> 1.65 s | 13.9 -> 3.10 s |
| Longest main-thread task during import | 61 -> 61 ms | 61 -> 59 ms | 59 -> 60 ms |
| Renderer RSS peak during import | 203 -> 185 MB | 370 -> 380 MB | 430 -> 471 MB |
| Worker JS heap after import, used (no forced GC) | 4.0 -> 7.5 MB | 0.9 -> 18.4 MB | 0.9 -> 30.9 MB |
| Worker typed-array storage after import | 17 -> 13 MB | 107 -> 115 MB | 214 -> 214 MB |
| Zoom in / zoom out / pan refresh | 150 / 154 / 142 -> 153 / 151 / 142 ms | 133 / 132 / 133 -> 133 / 134 / 133 ms | 135 / 133 / 132 -> 136 / 136 / 135 ms |
| Add / remove signal (median) | 30 / 13 -> 30 / 13 ms | 63 / 24 -> 47 / 24 ms | 97 / 49 -> 97 / 48 ms |

Navigation does not depend on the parser and stays within noise. The
worker "used" heap is read without a forced GC: in Node, after `gc()`,
it is 5 MB with both parsers, so the higher value after the fix is
garbage of the read not yet collected when the bench samples it, not
retained data. The renderer RSS peak at 200 MiB rose by 41 MB (3 runs:
467 to 474 MB after, 430 before); not attributed, possibly the same
uncollected garbage. Both paths grow the frame table the same way; the
typed-array storage differences at 10 and 100 MiB are not attributed
(old column buffers not yet collected is a possible cause, not
verified).

### Fix 3: per-signal series index with min/max levels

`src/store.ts`: on the first series request of a signal, the store builds
an index of its decoded column: the finite numeric samples in the former
filter-then-stable-sort order, as `Float64Array` time and value plus the
sample number, and levels of first-minimum / first-maximum positions per
block of 32 samples, then per 32 blocks, and so on. A series request finds
its window by two binary searches and reads each bucket's extrema from the
levels (partial blocks scanned), so it touches only the visible window.
The bucket boundaries, tie rules (first minimum, first maximum) and output
order are those of the former scan. The former scan stays as the fallback
for a column with a non-finite timestamp, a bound that compares as NaN, or
a window that holds no finite numeric sample (text or non-finite values,
which the former code returned as is). `tests/series-index.test.ts`
compares the index with the scan on 9 column shapes (ordered and unordered
time, equal timestamps, text and non-finite values, -0, up to 70 000
samples, 3 levels) over about 7 000 window and point-budget pairs; two
deliberate tie-rule bugs make it fail. On the 10 MiB perf trace, 400
signals x 12 nested windows give identical answers on both paths.

Engine, Node, ASC 200 MiB, 8 signals with cached columns, 3 runs of 3 calls,
median:

| `/api/series` x 8 | Before | After |
| --- | ---: | ---: |
| Full range | 49.0 ms | 5.9 ms |
| 10 % window | 28.7 ms | 1.4 ms |
| 1 % window | 26.6 ms | 0.1 ms |

Bench correction: the zoom, pan and wheel-burst steps of `browser_bench.py`
waited only for the first plotted signal to change, so the refresh value
stopped before the 7 other series landed and before the final repaint.
They now wait for every plotted signal, as the definition above states.
The table uses the corrected bench for both columns. Values in the earlier
sections were taken with the former bench; at 100-200 MiB they are lower
than the corrected metric by 25-50 ms (HEAD build, same day: zoom in at
200 MiB 133 ms with the former bench, 186 ms with the corrected one).

Browser bench (before = `b677e24`, the build with fixes 1, 2, 4, 5, 6, 7;
corrected bench; 3 runs, median):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Zoom in / zoom out / pan refresh | 153 / 152 / 142 -> 149 / 151 / 142 ms | 172 / 174 / 165 -> 161 / 162 / 150 ms | 186 / 190 / 180 -> 162 / 163 / 162 ms |
| Wheel burst settle / worst frame | 339 / 17 -> 339 / 17 ms | 371 / 33 -> 363 / 33 ms | 420 / 33 -> 388 / 33 ms |
| Add / remove signal (median) | 30 / 14 -> 30 / 13 ms | 47 / 24 -> 47 / 25 ms | 97 / 49 -> 97 / 49 ms |

Zoom/pan refresh at 100 and 200 MiB is now at the 10 MiB level: the
120 ms debounce plus about two frames (the repaint of 8 bands of ~2 000
points each in software raster). The series request is no longer a visible
part of it. Add signal is unchanged: the first request of a signal still
decodes its column. In Node the first request of one signal at 200 MiB
(decode plus index build) took 201 ms before and 195 to 200 ms after.

### Fix 7, debounce part: refetch delay follows the refetch cost

`web/js/plot.js`: the zoom/pan refetch waited a fixed 120 ms after the last
input. It now waits twice the duration of the last refetch, kept between
40 ms and 120 ms (first refetch: 120 ms). Wheel and trackpad events come
about every 16 ms, so a continuous gesture still makes one request at its
end. A backend whose refetch takes 60 ms or more keeps the former 120 ms.
The UI code is shared, so both modes run it.

Browser bench, PWA (before = build with fix 3; corrected bench; 3 runs,
median):

| Metric | 10 MiB before -> after | 100 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- | --- |
| Zoom in / zoom out / pan refresh | 149 / 151 / 142 -> 72 / 73 / 69 ms | 161 / 162 / 150 -> 79 / 79 / 79 ms | 162 / 163 / 162 -> 85 / 88 / 79 ms |
| Wheel burst settle / worst frame | 339 / 17 -> 256 / 17 ms | 363 / 33 -> 283 / 33 ms | 388 / 33 -> 326 / 33 ms |
| Add / remove signal (median) | 30 / 13 -> 30 / 14 ms | 47 / 25 -> 47 / 23 ms | 97 / 49 -> 97 / 49 ms |

Server mode (`b7a2636` before; 3 runs, median):

| Metric | 10 MiB before -> after | 200 MiB before -> after |
| --- | --- | --- |
| Zoom in / zoom out / pan refresh | 207 / 208 / 195 -> 189 / 189 / 173 ms | 287 / 290 / 277 -> 277 / 291 / 277 ms |
| Wheel burst settle | 386 -> 389 ms | 505 -> 487 ms |

Against the job target at 200 MiB (zoom/pan step close to the debounce):
the PWA step is 79 to 88 ms, of which 40 ms is the delay and the rest the
refetch and two frames of repaint. In server mode the 200 MiB step stays
near 280 ms: refresh minus the 120 ms delay leaves about 160 ms of
refetch and paint, so the delay stays at 120 ms. The burst settle includes the 12 x 16 ms of the gesture itself.

### Server wheel-burst stall at 1 GiB: attributed, not fixed

Reproduced at the current branch (server mode, ASC 1 GiB, 8 signals,
glow already removed), 2 runs: wheel burst in settles in 2 286 and
2 236 ms with 5 and 4 main-thread long tasks (max 583 and 411 ms);
single zoom-in steps also hit 479 ms. `browser_bench.py --trace-burst
PATH` (new) records a Chromium trace of the two bursts;
`--trace-categories` widens it.

Cause: canvas rasterization, not script. In the longest task (577 ms)
thread CPU time equals wall time, the V8 profiler shows the isolate
idle for 98 % of the samples, and with the Skia categories enabled
`CanvasRenderingContext2D::FinalizeFrame` -> `SkCanvas::drawPath` takes
566 ms. The JS of the wheel handler (`setView`, `renderPlot`) is 2-3 ms.

Mechanism, measured in isolation (headless Chromium, software raster,
8 bands of a 2 600-point full-height step zigzag, line width 1.4,
median of 3): the raster cost depends on the spacing of the vertical
steps.

| Step spacing (px) | 0.58 | 1.15 | 1.44 | 1.73 | 2.0 | 2.3 | 2.9 | 3.5 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Frame raster (ms) | 34 | 21 | 1 892 | 1 136 | 551 | 217 | 22 | 20 |

The server returns about 2 points per pixel (spacing ~0.6 px). A wheel
notch redraws the old series stretched by 1.25x before the refetch
lands, so the 4th to 7th notch of a fast burst lands in the slow
zone. The traced task sequence (250, 586, 417, 424, 131, 65 ms) follows
that pattern; the per-notch spacing was not logged in the trace. Line
joins (miter, bevel, round) change nothing; clamping or culling the
off-screen points changes nothing. 10 MiB is not affected; there the
plotted series are not a full-height zigzag (not verified per signal).

Candidate fixes, each measured in the same isolation test:

| Option | Worst frame | Visual effect |
| --- | ---: | --- |
| Line width 1 (hairline) | 14 ms | thinner line; on a 2x display 1 CSS px is 2 device px and line width 2 shows the same slow zone (1 296 ms at 2.0 px spacing) |
| Merge points closer than 3 px into one vertical span | 37 ms | identical when steps are 3.75 px or more apart; a dense series (0.58 px) turns from a solid band into 3 px stripes (80 000 of 98 000 lit pixels change) |
| Stroke the path in chunks of 16 points | 74 ms | same look except anti-aliasing seams; the normal frame gets slower (34 -> 50 ms) |
| Skip the synchronous redraw of stale data during a burst (draw only after the refetch) | not measured | the plot stops following the wheel until the data lands |

No fix is applied: each option changes how the plot looks or behaves,
which is a product choice.

## Reproduce

```bash
node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t100M.asc --size 100M
node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t200M.asc --size 200M
node spikes/pwa-local-engine/build-browser.mjs
.venv/bin/python scripts/perf/browser_bench.py --mode pwa --trace tmp/perf/t100M.asc
# size guard: a 300 MiB trace (pass --dbc so the shared perf.dbc is not rewritten)
node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t300M.asc --size 300M --dbc tmp/perf/perf300.dbc
.venv/bin/python scripts/perf/browser_bench.py --mode server --trace tmp/perf/t100M.asc
# performance trace of the wheel bursts (open in DevTools > Performance)
.venv/bin/python scripts/perf/browser_bench.py --mode server --trace tmp/perf/t1G.asc --trace-burst tmp/perf/burst.json
node --expose-gc --max-old-space-size=5000 scripts/perf/pwa_engine_profile.mjs tmp/perf/t100M.asc tmp/perf/perf.dbc
```

JSON results land in `tmp/perf/results/`. The bench kills the renderer if
browser + server RSS exceeds `--rss-limit-mb` (default 5 500).

## Limits of this audit

- One run per cell; headless Chromium without GPU; WSL2 with 7.6 GiB RAM (the
  500 MiB PWA crash is Chromium's own renderer OOM at ~4.8 GB RSS, not the bench
  watchdog).
- The hosted URL was not contacted from this environment (no read-only sanity
  check of the deployed build version); the measured PWA is the local build of
  `3b6edec` produced by the repository build script.
- Pan is driven through `setView` (the pointer handler's call), not synthetic
  pointer events.
- The synthetic TRC writes extended IDs as 8 hex digits without a suffix; both
  engines classify those 15 IDs as anomalies (83 958 events), identically.

## Open questions

- Which PWA trace-size target should the browser app commit to (100 MiB, 500 MiB)?
  It decides whether fix 2 is enough or OPFS/DuckDB-WASM spill is needed.
- Does a real PCAN-View v1.1 file write extended IDs without the `x` suffix? If
  so, both TRC readers turn them into anomalies (functional, outside this
  performance scope).
- The main-thread long tasks during a wheel burst on 1 GiB in server mode
  are attributed (see "Server wheel-burst stall at 1 GiB"): Skia
  rasterization of a dense step line. Which fix to take is open.
