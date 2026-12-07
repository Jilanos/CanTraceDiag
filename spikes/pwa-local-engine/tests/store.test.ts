import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LocalTraceStore } from "../src/store.ts";
import type { DecodedSignalSample, RawCanFrame } from "../src/types.ts";

function frame(timestamp_s: number, id = 0x100): RawCanFrame {
  return {
    seq: 0,
    timestamp_s,
    channel: "1",
    arbitration_id: id,
    id_hex: id.toString(16).toUpperCase().padStart(3, "0"),
    is_extended_id: false,
    dlc: 1,
    data: Uint8Array.from([0]),
    data_hex: "00",
    direction: "Rx",
    is_remote: false,
    message_name: "M",
    decode_status: "ok",
    dbc_source: "fixture.dbc",
  };
}

function sample(timestamp_s: number, value: number | string): DecodedSignalSample {
  return {
    timestamp_s,
    channel: "1",
    arbitration_id: 0x100,
    message_name: "M",
    signal_name: "Sig",
    value,
    unit: "u",
  };
}

describe("LocalTraceStore parity behavior", () => {
  it("locateRow chooses the nearest row and clamps beyond the last row", () => {
    const store = new LocalTraceStore();
    store.ingestFrames([frame(0), frame(0.5), frame(1)]);
    assert.deepEqual(store.locateRow(0.74), { index: 1, offset: 1, timestamp_s: 0.5 });
    assert.deepEqual(store.locateRow(9), { index: 2, offset: 2, timestamp_s: 1 });
  });

  it("frame filters exclude events and id filters are substring/case-insensitive", () => {
    const store = new LocalTraceStore();
    store.ingestFrames([frame(0, 0x100), frame(0.2, 0x210)]);
    store.ingestEvents([{ seq: 0, timestamp_s: 0.1, channel: "1", event_type: "ErrorFrame", detail: "bus" }]);
    const byId = store.traceRows({ idHex: "10", limit: 100 });
    assert.equal(byId.total, 2);
    assert.deepEqual(new Set(byId.rows.map((row) => row.kind)), new Set(["frame"]));
    const byEvent = store.traceRows({ eventType: "ErrorFrame", limit: 100 });
    assert.equal(byEvent.total, 1);
    assert.equal(byEvent.rows[0].kind, "event");
  });

  it("signalSeries drops non-numeric values and keeps extrema while downsampling", () => {
    const store = new LocalTraceStore();
    store.ingestSamples([
      sample(0, 1),
      sample(0.01, "bad"),
      sample(0.02, 1000),
      sample(0.03, 2),
      sample(0.04, 3),
    ]);
    const series = store.signalSeries("M", "Sig", { maxPoints: 3 });
    assert.equal(series.downsampled, true);
    assert.ok(!series.v.includes("bad"));
    assert.ok(series.v.includes(1000));
  });

  it("signalStats exposes Python-compatible names while preserving legacy aliases", () => {
    const store = new LocalTraceStore();
    store.ingestSamples([sample(0, 1), sample(0.01, 2)]);
    const stats = store.signalStats("M", "Sig");
    assert.equal(stats.message_name, "M");
    assert.equal(stats.signal_name, "Sig");
    assert.equal(stats.message, "M");
    assert.equal(stats.signal, "Sig");
    assert.equal(stats.count, 2);
  });

  it("summarizes and computes stats without spreading large arrays into Math", () => {
    const store = new LocalTraceStore();
    const count = 140_000;
    const frames: RawCanFrame[] = [];
    const samples: DecodedSignalSample[] = [];
    for (let i = 0; i < count; i += 1) {
      frames.push(frame(i / 1000));
      samples.push(sample(i / 1000, i));
    }
    store.ingestFrames(frames);
    store.ingestSamples(samples);

    const summary = store.summary();
    assert.equal(summary.frames, count);
    assert.equal(summary.start_s, 0);
    assert.equal(summary.end_s, (count - 1) / 1000);

    const stats = store.signalStats("M", "Sig");
    assert.equal(stats.count, count);
    assert.equal(stats.min, 0);
    assert.equal(stats.max, count - 1);
  });
});

/* Reference for the indexed trace paging: the former traceRows/locateRow
 * (build every row, stable sort by timestamp, slice). */
type TraceOptions = NonNullable<Parameters<LocalTraceStore["traceRows"]>[0]>;
type RefEvent = { seq: number; timestamp_s: number; channel: string; event_type: string; detail: string };

function referenceRows(frames: RawCanFrame[], events: RefEvent[], samples: DecodedSignalSample[], o: TraceOptions) {
  const norm = (v: string) => v.trim().replace(/^0x/i, "").replace(/^0+([0-9a-f])/i, "$1").toUpperCase();
  const signalIds = o.signal
    ? new Set(samples.filter((s) => s.signal_name.toLowerCase().includes(o.signal!.toLowerCase())).map((s) => s.arbitration_id))
    : null;
  const wantedId = o.idHex ? norm(o.idHex) : null;
  const msg = o.message?.toLowerCase();
  const dir = o.direction?.toLowerCase();
  const st = o.decodeStatus?.toLowerCase();
  const ev = o.eventType?.toLowerCase();
  const frameOnly = Boolean(wantedId || msg || dir || st);
  const rows: Array<{ timestamp_s: number; kind: string; key: string }> = [];
  if ((o.includeFrames ?? true) && !ev) {
    frames.forEach((f) => {
      if (o.start !== undefined && f.timestamp_s < o.start) return;
      if (o.end !== undefined && f.timestamp_s > o.end) return;
      if (signalIds && !signalIds.has(f.arbitration_id)) return;
      if (wantedId && !norm(f.id_hex).includes(wantedId)) return;
      if (msg && !(f.message_name ?? "").toLowerCase().includes(msg)) return;
      if (dir && f.direction.toLowerCase() !== dir) return;
      if (st && f.decode_status.toLowerCase() !== st) return;
      rows.push({ timestamp_s: f.timestamp_s, kind: "frame", key: `f${parseInt(f.data_hex!.replaceAll(" ", ""), 16)}` });
    });
  }
  if ((o.includeEvents ?? true) && !signalIds && !frameOnly) {
    events.forEach((e) => {
      if (o.start !== undefined && e.timestamp_s < o.start) return;
      if (o.end !== undefined && e.timestamp_s > o.end) return;
      if (ev && e.event_type.toLowerCase() !== ev) return;
      rows.push({ timestamp_s: e.timestamp_s, kind: "event", key: e.detail });
    });
  }
  return rows.sort((a, b) => a.timestamp_s - b.timestamp_s);
}

describe("LocalTraceStore indexed trace paging", () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const ids = [0x100, 0x210, 0x1f0, 0x7ff];
  const frames: RawCanFrame[] = [];
  for (let i = 0; i < 600; i += 1) {
    // Unsorted on purpose, with many equal timestamps.
    const f = frame(Math.round(rand() * 200) / 100, ids[i % ids.length]);
    f.seq = i;
    f.direction = i % 3 ? "Rx" : "Tx";
    f.decode_status = i % 5 ? "ok" : "unknown_id";
    f.message_name = i % 5 ? `Msg${i % ids.length}` : null;
    // The store derives data_hex from the payload: the frame number is the key.
    f.data = Uint8Array.from([i >> 8, i & 0xff]);
    f.data_hex = [...f.data].map((byte) => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    frames.push(f);
  }
  const events: RefEvent[] = Array.from({ length: 40 }, (_, i) => ({
    seq: i,
    timestamp_s: Math.round(rand() * 200) / 100,
    channel: "1",
    event_type: i % 2 ? "ErrorFrame" : "BusOff",
    detail: `e${i}`,
  }));
  const samples: DecodedSignalSample[] = frames
    .filter((f) => f.decode_status === "ok")
    .map((f) => ({ ...sample(f.timestamp_s, 1), arbitration_id: f.arbitration_id, message_name: f.message_name!, signal_name: `Sig${f.arbitration_id}` }));
  const store = new LocalTraceStore();
  store.ingestFrames(frames);
  store.ingestEvents(events);
  store.ingestSamples(samples);
  const keyOf = (r: { kind: string; data_hex: string | null; detail: string | null }) =>
    r.kind === "frame" ? `f${parseInt(r.data_hex!.replaceAll(" ", ""), 16)}` : r.detail!;
  const cases: TraceOptions[] = [
    {},
    { start: 0.5, end: 1.2 },
    { start: 1.2 },
    { end: 0.3 },
    { start: Number.NaN },
    { idHex: "0x210" },
    { idHex: "1" },
    { message: "msg1" },
    { direction: "TX", start: 0.4 },
    { decodeStatus: "unknown_id" },
    { eventType: "errorframe" },
    { signal: "sig2" },
    { signal: "nomatch" },
    { includeEvents: false },
    { includeFrames: false, end: 1 },
  ];

  // Same rows ingested already time-ordered: exercises the merge path.
  const byTime = <T extends { timestamp_s: number }>(xs: T[]) => [...xs].sort((a, b) => a.timestamp_s - b.timestamp_s);
  const sortedFrames = byTime(frames);
  const sortedEvents = byTime(events);
  const sortedStore = new LocalTraceStore();
  sortedStore.ingestFrames(sortedFrames);
  sortedStore.ingestEvents(sortedEvents);
  sortedStore.ingestSamples(samples);

  it("pages match the full sort-and-slice reference on time-ordered input", () => {
    for (const o of cases) {
      const ref = referenceRows(sortedFrames, sortedEvents, samples, o);
      for (const [offset, limit] of [[0, 1000], [37, 50]]) {
        const got = sortedStore.traceRows({ ...o, offset, limit });
        assert.equal(got.total, ref.length, JSON.stringify(o));
        assert.deepEqual(got.rows.map(keyOf), ref.slice(offset, offset + limit).map((r) => r.key), JSON.stringify(o));
      }
    }
  });

  it("pages match the full sort-and-slice reference for every filter", () => {
    for (const o of cases) {
      const ref = referenceRows(frames, events, samples, o);
      for (const [offset, limit] of [[0, 200], [37, 50], [ref.length - 3, 10], [ref.length + 5, 10]]) {
        const got = store.traceRows({ ...o, offset: Math.max(0, offset), limit });
        assert.equal(got.total, ref.length, JSON.stringify(o));
        assert.deepEqual(
          got.rows.map(keyOf),
          ref.slice(Math.max(0, offset), Math.max(0, offset) + limit).map((r) => r.key),
          JSON.stringify({ o, offset, limit }),
        );
      }
    }
  });

  it("locateRow matches the reference nearest row for every filter", () => {
    for (const o of cases) {
      const ref = referenceRows(frames, events, samples, o);
      for (const at of [-1, 0, 0.333, 1, 1.005, 5]) {
        let index = 0;
        for (let i = 1; i < ref.length; i += 1) {
          if (Math.abs(ref[i].timestamp_s - at) < Math.abs(ref[index].timestamp_s - at)) index = i;
        }
        const expected = ref.length
          ? { index, offset: index, timestamp_s: ref[index].timestamp_s }
          : { index: null, offset: 0, timestamp_s: null };
        assert.deepEqual(store.locateRow(at, o), expected, JSON.stringify({ o, at }));
      }
    }
  });

  it("tracks present signals at ingest and rebuilds the index after new frames", () => {
    const keys = store.presentSignalKeys();
    const expected = new Set(samples.map((s) => `${s.message_name}\u0000${s.signal_name}\u0000${s.arbitration_id}`));
    assert.deepEqual([...keys].sort(), [...expected].sort());
    assert.deepEqual([...store.presentArbitrationIds()].sort(), [...new Set(samples.map((s) => s.arbitration_id))].sort());
    const extra = new LocalTraceStore();
    extra.ingestFrames([frame(1), frame(0)]);
    assert.deepEqual(extra.traceRows().rows.map((r) => r.timestamp_s), [0, 1]);
    extra.ingestFrames([frame(0.5)]);
    assert.deepEqual(extra.traceRows().rows.map((r) => r.timestamp_s), [0, 0.5, 1]);
    extra.clear();
    assert.equal(extra.traceRows().total, 0);
    assert.equal(extra.presentSignalKeys().size, 0);
  });
});
