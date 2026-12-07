#!/usr/bin/env node
/* Phase breakdown of the static PWA engine (the exact browser modules built in
 * spikes/pwa-local-engine/browser/) on a trace, in Node, to attribute the time
 * and memory the browser benchmark measures. The browser runs the same
 * engine in a worker, whose heap the page heap metric does not see.
 *
 *   node --expose-gc scripts/perf/pwa_engine_profile.mjs tmp/perf/t100M.asc tmp/perf/perf.dbc
 *
 * Import goes through LocalPwaBackend.importFile (the product path: chunked
 * read, typed frame columns, decode statuses). Query timings call the real
 * backend methods the UI hits (/api/signals, /api/series, /api/cursors); the
 * first series call of a signal includes decoding it.
 */
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { LocalPwaBackend } from "../../spikes/pwa-local-engine/browser/local-backend.mjs";

const [tracePath, dbcPath] = process.argv.slice(2);
const out = { trace: tracePath, bytes: fs.statSync(tracePath).size, phases_ms: {}, heap_mb: {} };
const heap = (label) => {
  globalThis.gc?.();
  const usage = process.memoryUsage();
  out.heap_mb[label] = Math.round(usage.heapUsed / 2 ** 20);
  out.heap_mb[`${label}_array_buffers`] = Math.round(usage.arrayBuffers / 2 ** 20);
};
const time = async (label, fn) => {
  const t0 = performance.now();
  const value = await fn();
  out.phases_ms[label] = Math.round(performance.now() - t0);
  return value;
};

heap("start");
const backend = new LocalPwaBackend();
const dbc = { name: "perf.dbc", text: fs.readFileSync(dbcPath, "utf8") };
const file = await fs.openAsBlob(tracePath);
const phases = {};
let phaseStart = performance.now();
let lastPhase = null;
let peakHeap = 0;
await time("import_file", () => backend.importFile(file, [dbc], {}, tracePath, {
  onProgress: (job) => {
    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    const phase = (job.detail ?? job.phase).replace(/ \d+%.*$/, "");
    if (phase === lastPhase) return;
    const t = performance.now();
    if (lastPhase) phases[lastPhase] = Math.round(t - phaseStart);
    lastPhase = phase;
    phaseStart = t;
  },
}));
out.import_phases_ms = phases;
out.heap_mb.peak_sampled_during_import = Math.round(peakHeap / 2 ** 20);
heap("after_import");
const store = backend.store;
await time("summary", () => store.summary());
await time("api_signals", () => backend.signals());
await time("api_trace_first_page", () => backend.trace({ limit: 200 }));
out.frames = store.summary().frames;

const sigs = Array.from({ length: 8 }, (_, k) => [`Msg${k * 5}`, `S${k * 5}_0`]);
const bounds = store.timeBounds();
const span = bounds.end_s - bounds.start_s;
await time("series_1_signal_full_first", () => backend.series(...sigs[0], { maxPoints: 3200 }));
await time("series_1_signal_full_cached", () => backend.series(...sigs[0], { maxPoints: 3200 }));
await time("series_8_signals_full", () => sigs.forEach((s) => backend.series(...s, { maxPoints: 3200 })));
await time("series_8_signals_1pct_window", () => sigs.forEach((s) => backend.series(...s, {
  start: bounds.start_s + span * 0.5, end: bounds.start_s + span * 0.51, maxPoints: 3200 })));
// Cached columns: the cost a zoom/pan step pays (3 calls each, median).
const median3 = async (label, fn) => {
  const runs = [];
  for (let r = 0; r < 3; r += 1) {
    const t0 = performance.now();
    await fn();
    runs.push(performance.now() - t0);
  }
  out.phases_ms[label] = Math.round(runs.sort((a, b) => a - b)[1] * 10) / 10;
};
for (const [label, frac] of [["full", 1], ["10pct", 0.1], ["1pct", 0.01]]) {
  await median3(`series_8_signals_${label}_cached`, () => sigs.forEach((s) => backend.series(...s, {
    start: bounds.start_s + span * (0.5 - frac / 2), end: bounds.start_s + span * (0.5 + frac / 2), maxPoints: 3200 })));
}
await time("cursors_8_signals", () => backend.cursors(sigs.map(([message, signal]) => ({ message, signal })), bounds.start_s + span / 3, null));
await time("signal_stats_1", () => backend.signalStats(...sigs[0], bounds.start_s, bounds.end_s));
heap("after_8_signals");
console.log(JSON.stringify(out, null, 1));
