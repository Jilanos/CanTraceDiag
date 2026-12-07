import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LocalTraceStore } from "../src/store.ts";
import type { DecodedSignalSample } from "../src/types.ts";

/* signalSeries answers from a per-signal index (time-ordered finite numeric
 * samples, binary search on the window, min/max levels per bucket). The
 * reference is the former scan, kept in the store for columns the index does
 * not cover: both must return the same series for every window and size. */

type Series = ReturnType<LocalTraceStore["signalSeries"]>;
type Options = { start?: number; end?: number; maxPoints?: number };

function scan(store: LocalTraceStore, options: Options): Series {
  const col = (store as unknown as { column(m: string, s: string): unknown }).column("M", "Sig");
  return (store as unknown as { scanSeries(c: unknown, o: Options): Series }).scanSeries(col, options);
}

/* Deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Shape = { size: number; ordered: boolean; ties: boolean; levels: number; text: number; nonFinite: number };

function samples(random: () => number, shape: Shape): DecodedSignalSample[] {
  const out: DecodedSignalSample[] = [];
  let t = 0;
  for (let k = 0; k < shape.size; k += 1) {
    t += shape.ties && random() < 0.3 ? 0 : 0.001 + random() * 0.01;
    const timestamp_s = shape.ordered ? t : Math.round(random() * shape.size) / 100;
    const r = random();
    let value: number | string = Math.round(random() * shape.levels) - shape.levels / 2;
    if (value === 0 && random() < 0.5) value = -0;
    if (r < shape.text) value = "txt";
    else if (r < shape.text + shape.nonFinite) value = [Number.NaN, Infinity, -Infinity][k % 3];
    out.push({ timestamp_s, channel: "1", arbitration_id: 0x100, message_name: "M", signal_name: "Sig", value, unit: k % 7 ? "u" : "w" });
  }
  return out;
}

describe("signalSeries index", () => {
  it("returns the former scan's series on every window and point budget", () => {
    const random = rng(20261207);
    const shapes: Shape[] = [
      { size: 1, ordered: true, ties: false, levels: 10, text: 0, nonFinite: 0 },
      { size: 40, ordered: true, ties: true, levels: 3, text: 0, nonFinite: 0 },
      { size: 5_000, ordered: true, ties: false, levels: 1_000, text: 0, nonFinite: 0 },
      { size: 5_000, ordered: true, ties: true, levels: 4, text: 0.05, nonFinite: 0.05 },
      { size: 3_000, ordered: false, ties: false, levels: 50, text: 0, nonFinite: 0 },
      { size: 3_000, ordered: false, ties: true, levels: 2, text: 0.1, nonFinite: 0.02 },
      { size: 70_000, ordered: true, ties: true, levels: 200, text: 0, nonFinite: 0.001 },
      { size: 300, ordered: true, ties: false, levels: 10, text: 1, nonFinite: 0 },
      { size: 300, ordered: true, ties: false, levels: 10, text: 0.5, nonFinite: 0.5 },
    ];
    let checked = 0;
    for (const shape of shapes) {
      const store = new LocalTraceStore();
      const input = samples(random, shape);
      store.ingestSamples(input);
      const times = input.map((s) => s.timestamp_s);
      const t0 = Math.min(...times.slice(0, 1_000));
      const t1 = Math.max(...times.slice(-1_000));
      const span = t1 - t0 || 1;
      const windows: Options[] = [{}, { start: t0 - 1, end: t1 + 1 }, { start: t1 + 1 }, { end: t0 - 1 }, { start: t1, end: t0 }];
      for (let w = 0; w < 30; w += 1) {
        const a = t0 + (random() * 1.2 - 0.1) * span;
        const b = a + random() * random() * span;
        windows.push({ start: a, end: b }, { start: a }, { end: b });
      }
      windows.push({ start: times[0], end: times[0] }, { start: times[times.length >> 1] });
      for (const window of windows) {
        for (const maxPoints of [undefined, 2, 3, 7, 64, 101, 2_600, 3_200]) {
          const options = { ...window, maxPoints };
          assert.deepEqual(store.signalSeries("M", "Sig", options), scan(store, options), JSON.stringify({ shape, options }));
          checked += 1;
        }
      }
    }
    assert.ok(checked > 2_000);
  });

  it("falls back to the scan on non-finite timestamps and NaN bounds", () => {
    const store = new LocalTraceStore();
    const base = { channel: "1", arbitration_id: 0x100, message_name: "M", signal_name: "Sig", unit: "u" };
    store.ingestSamples([0.2, Number.NaN, 0.1, 0.3].map((timestamp_s, k) => ({ ...base, timestamp_s, value: k })));
    for (const options of [{}, { maxPoints: 2 }, { start: Number.NaN }, { start: 0.15, end: 0.25 }]) {
      assert.deepEqual(store.signalSeries("M", "Sig", options), scan(store, options));
    }
    const ordered = new LocalTraceStore();
    ordered.ingestSamples([0.1, 0.2, 0.3].map((timestamp_s, k) => ({ ...base, timestamp_s, value: k })));
    assert.deepEqual(ordered.signalSeries("M", "Sig", { end: Number.NaN }), { t: [], v: [], unit: null, downsampled: false });
  });
});
