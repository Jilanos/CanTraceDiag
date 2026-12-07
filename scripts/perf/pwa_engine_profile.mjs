#!/usr/bin/env node
/* Phase breakdown of the static PWA engine (the exact browser modules built in
 * spikes/pwa-local-engine/browser/) on a trace, in Node, to attribute the time
 * and memory the browser benchmark measures as one opaque long task.
 *
 *   node --expose-gc scripts/perf/pwa_engine_profile.mjs tmp/perf/t100M.asc tmp/perf/perf.dbc
 *
 * Phases mirror LocalPwaBackend.importText + ingestItems; query timings call the
 * real backend methods the UI hits (/api/signals, /api/series, /api/cursors).
 */
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { parseAscText } from "../../spikes/pwa-local-engine/browser/asc.mjs";
import { parseTrcText } from "../../spikes/pwa-local-engine/browser/trc.mjs";
import { DbcCatalog } from "../../spikes/pwa-local-engine/browser/dbc.mjs";
import { Decoder } from "../../spikes/pwa-local-engine/browser/decode.mjs";
import { LocalPwaBackend } from "../../spikes/pwa-local-engine/browser/local-backend.mjs";

const [tracePath, dbcPath] = process.argv.slice(2);
const out = { trace: tracePath, bytes: fs.statSync(tracePath).size, phases_ms: {}, heap_mb: {} };
const heap = (label) => {
  globalThis.gc?.();
  out.heap_mb[label] = Math.round(process.memoryUsage().heapUsed / 2 ** 20);
};
const time = (label, fn) => {
  const t0 = performance.now();
  const value = fn();
  out.phases_ms[label] = Math.round(performance.now() - t0);
  return value;
};

heap("start");
const text = time("read_text", () => fs.readFileSync(tracePath, "latin1"));
heap("after_text");
const dbcText = fs.readFileSync(dbcPath, "utf8");
const parsed = time("parse_lines", () => (tracePath.endsWith(".trc") ? parseTrcText(text) : parseAscText(text)));
heap("after_parse");
out.frames = parsed.frames.length;

// importText minus the parse, phase by phase.
const backend = new LocalPwaBackend();
const catalog = time("dbc_load", () => { const c = new DbcCatalog(); c.loadText(dbcText, "perf.dbc"); return c; });
const decoder = new Decoder(catalog.messageIndex({}), new Set());
const items = time("build_items", () => {
  const xs = [];
  for (const frame of parsed.frames) xs.push({ kind: "frame", frame });
  for (const event of parsed.events) xs.push({ kind: "event", event });
  return xs;
});
const ts = (item) => (item.kind === "frame" ? item.frame.timestamp_s : item.event.timestamp_s);
time("sort_items", () => items.sort((a, b) => ts(a) - ts(b)));
const store = backend.store;
let samples = 0;
time("decode_and_ingest", () => {
  let seq = 0;
  const frames = [];
  for (const item of items) {
    if (item.kind !== "frame") continue;
    const decoded = decoder.decodeFrame({ ...item.frame, seq: seq++ });
    frames.push(decoded.frame);
    store.ingestSamples(decoded.samples);
    samples += decoded.samples.length;
  }
  store.ingestFrames(frames);
});
out.samples = samples;
heap("after_ingest_with_text");
backend.catalog = catalog;
backend.dbcNames = ["perf.dbc"];
time("summary", () => store.summary());
time("api_signals", () => backend.signals());
time("api_trace_first_page", () => backend.trace({ limit: 200 }));

const sigs = Array.from({ length: 8 }, (_, k) => [`Msg${k * 5}`, `S${k * 5}_0`]);
const bounds = store.timeBounds();
const span = bounds.end_s - bounds.start_s;
time("series_1_signal_full", () => backend.series(...sigs[0], { maxPoints: 3200 }));
time("series_8_signals_full", () => sigs.forEach((s) => backend.series(...s, { maxPoints: 3200 })));
time("series_8_signals_1pct_window", () => sigs.forEach((s) => backend.series(...s, {
  start: bounds.start_s + span * 0.5, end: bounds.start_s + span * 0.51, maxPoints: 3200 })));
time("cursors_8_signals", () => backend.cursors(sigs.map(([message, signal]) => ({ message, signal })), bounds.start_s + span / 3, null));
time("signal_stats_1", () => backend.signalStats(...sigs[0], bounds.start_s, bounds.end_s));
console.log(JSON.stringify(out, null, 1));
