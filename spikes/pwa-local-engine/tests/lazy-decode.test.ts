import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseAscText } from "../src/asc.ts";
import { DbcCatalog } from "../src/dbc.ts";
import { Decoder } from "../src/decode.ts";
import { LocalPwaBackend } from "../src/local-backend.ts";
import { LocalTraceStore } from "../src/store.ts";
import type { DecodedSignalSample, RawCanFrame } from "../src/types.ts";

/* The engine keeps frames in typed columns, computes decode statuses at
 * import without decoding signals, and decodes a signal on first use. The
 * reference is the former eager path: decodeFrame on every frame, every
 * sample handed to the store as an object. Both must answer every query the
 * same way. */

const FIX = path.resolve("tests/fixtures");

// Multiplexer, big-endian, signed, a signal past the payload end (decode
// error), a short payload, a remote frame, a 60-bit signal, a signal name
// repeated in one message, one message name on three ids with three units,
// out-of-order and equal timestamps.
const MUX_DBC = `VERSION ""

BO_ 768 MuxMsg: 8 ECU
 SG_ Sel M : 0|8@1+ (1,0) [0|255] "" Vector__XXX
 SG_ A m0 : 8|16@1+ (0.5,1) [0|1000] "V" Vector__XXX
 SG_ B m1 : 15|16@0+ (1,0) [0|65535] "A" Vector__XXX
 SG_ C : 24|8@1- (2,0) [-256|254] "degC" Vector__XXX
 SG_ D m2 : 56|16@1+ (1,0) [0|1] "" Vector__XXX

BO_ 769 BadLen: 8 ECU
 SG_ X : 56|16@1+ (1,0) [0|1] "" Vector__XXX

BO_ 770 Short: 4 ECU
 SG_ Y : 0|16@1+ (1,0) [0|65535] "rpm" Vector__XXX
 SG_ Y : 16|16@1+ (3,0) [0|65535] "rpm2" Vector__XXX

BO_ 771 Shared: 8 ECU
 SG_ Z : 0|8@1+ (1,0) [0|255] "u1" Vector__XXX
`;
const MUX_DBC_2 = `VERSION ""

BO_ 772 Shared: 8 ECU
 SG_ Z : 8|8@1+ (10,0) [0|2550] "u2" Vector__XXX
 SG_ W : 0|60@1+ (1,0) [0|1] "" Vector__XXX
BO_ 773 Shared: 2 ECU
 SG_ Z : 0|8@1+ (1,0) [0|255] "u3" Vector__XXX
`;
const MUX_ASC = `date Tue Jul 15 10:00:00 2026
base hex  timestamps absolute
Begin Triggerblock Tue Jul 15 10:00:00 2026
   0.000000 1  300             Rx   d 8 00 10 64 F0 00 00 00 00
   0.010000 1  300             Rx   d 8 01 20 6E 80 00 00 00 00
   0.005000 1  303             Rx   d 8 07 08 00 00 00 00 00 00
   0.010000 1  304             Tx   d 8 07 08 00 00 00 00 00 00
   0.010000 1  305             Rx   d 2 09 08
   0.012000 2  302             Rx   d 4 01 02 03 04
   0.013000 2  302             Rx   d 2 01 02
   0.014000 2  302             Rx   r 4
   0.015000 1  301             Rx   d 8 01 02 03 04 05 06 07 08
   0.016000 1  300             Rx   d 8 02 20 6E 80 00 00 01 02
   0.016000 1  300             Rx   d 3 00 01 02
   0.017000 1  300             Rx   d 8 05 20 6E 7F 00 00 01 02
   0.020000 1  ErrorFrame
   0.020000 1  303             Rx   d 8 09 08 00 00 00 00 00 00
   0.020000 1  303             Rx   d 8 0A 08 00 00 00 00 00 00
   0.001000 1  300             Rx   d 8 01 FF FF 01 00 00 00 00
   0.030000 1  7FFx            Rx   d 8 DE AD BE EF 00 00 00 00
   0.040000 CAN 1 Status:chip status error active
   0.050000 1  300             Rx   d 8 00 40 50 00 00 00 00 00
End Triggerblock
`;

type Dbc = { name: string; text: string };

/* The former import: stable sort, decodeFrame per frame, samples as objects. */
function eagerStore(trace: string, dbcs: Dbc[]): LocalTraceStore {
  const catalog = new DbcCatalog();
  for (const dbc of dbcs) catalog.loadText(dbc.text, dbc.name);
  const decoder = new Decoder(catalog.messageIndex({}), new Set(Object.keys(catalog.findAmbiguousIds()).map(Number)));
  const parsed = parseAscText(trace);
  const sortedFrames = [...parsed.frames].sort((a, b) => a.timestamp_s - b.timestamp_s);
  const sortedEvents = [...parsed.events].sort((a, b) => a.timestamp_s - b.timestamp_s).map((event, seq) => ({ ...event, seq }));
  const frames: RawCanFrame[] = [];
  const samples: DecodedSignalSample[] = [];
  sortedFrames.forEach((frame, seq) => {
    const decoded = decoder.decodeFrame({ ...frame, seq });
    frames.push(decoded.frame);
    samples.push(...decoded.samples);
  });
  const store = new LocalTraceStore();
  store.ingestFrames(frames);
  store.ingestEvents(sortedEvents);
  store.ingestSamples(samples);
  return store;
}

async function compare(trace: string, dbcs: Dbc[]): Promise<number> {
  const backend = new LocalPwaBackend();
  await backend.importFile(new Blob([trace]), dbcs, {}, "trace.asc", { chunkSize: 97 });
  const lazy = backend.store;
  const eager = eagerStore(trace, dbcs);
  assert.deepEqual(lazy.summary(), eager.summary());
  assert.deepEqual(lazy.dbcsUsed(), eager.dbcsUsed());
  assert.deepEqual([...lazy.presentSignalKeys()].sort(), [...eager.presentSignalKeys()].sort());
  assert.deepEqual([...lazy.presentArbitrationIds()].sort(), [...eager.presentArbitrationIds()].sort());
  for (const options of [{ limit: 1000 }, { offset: 2, limit: 5, signal: "s" }, { decodeStatus: "decode_error" }, { message: "a" }]) {
    assert.deepEqual(lazy.traceRows(options), eager.traceRows(options), JSON.stringify(options));
  }
  const { start_s, end_s } = lazy.timeBounds();
  const t0 = start_s ?? 0;
  const span = (end_s ?? 1) - t0;
  const pairs = [...new Map(backend.catalog.signals().map((s) => [`${s.message_name}.${s.signal_name}`, { message: s.message_name, signal: s.signal_name }])).values()];
  for (const { message, signal } of pairs) {
    const label = `${message}.${signal}`;
    for (const options of [{}, { maxPoints: 3 }, { start: t0 + span * 0.2, end: t0 + span * 0.6, maxPoints: 4 }]) {
      assert.deepEqual(lazy.signalSeries(message, signal, options), eager.signalSeries(message, signal, options), label);
    }
    for (const at of [t0, t0 + span * 0.41, 0.0105, 1e9]) {
      assert.deepEqual(lazy.nearestSample(message, signal, at), eager.nearestSample(message, signal, at), label);
    }
    assert.deepEqual(lazy.signalStats(message, signal), eager.signalStats(message, signal), label);
    assert.deepEqual(lazy.signalStats(message, signal, t0 + span * 0.1, t0 + span * 0.7), eager.signalStats(message, signal, t0 + span * 0.1, t0 + span * 0.7), label);
    assert.deepEqual(lazy.signalIntegral(message, signal, t0 + span * 0.25, t0 + span * 0.75), eager.signalIntegral(message, signal, t0 + span * 0.25, t0 + span * 0.75), label);
  }
  assert.deepEqual(lazy.exportRows(pairs), eager.exportRows(pairs));
  assert.deepEqual(lazy.exportRows(pairs.slice(0, 4), t0 + span * 0.1, t0 + span * 0.5), eager.exportRows(pairs.slice(0, 4), t0 + span * 0.1, t0 + span * 0.5));
  for (const row of lazy.traceRows({ limit: 200 }).rows) {
    if (row.kind !== "frame") continue;
    const id = Number.parseInt(row.id_hex!, 16);
    assert.deepEqual(lazy.frameSignals(row.timestamp_s, id), eager.frameSignals(row.timestamp_s, id), `${row.timestamp_s} ${row.id_hex}`);
  }
  return pairs.length;
}

describe("lazy per-signal decode", () => {
  it("answers like the eager decode on multiplexed, malformed and shared-name messages", async () => {
    const signals = await compare(MUX_ASC, [{ name: "mux.dbc", text: MUX_DBC }, { name: "mux2.dbc", text: MUX_DBC_2 }]);
    assert.equal(signals, 9);
  });

  it("answers like the eager decode on the ASC fixtures", async () => {
    const dbc = { name: "sample.dbc", text: fs.readFileSync(path.join(FIX, "sample.dbc"), "utf8") };
    for (const name of ["sample.asc", "sample_dec.asc", "same_timestamp.asc", "malformed.asc", "repeated_events.asc"]) {
      await compare(fs.readFileSync(path.join(FIX, name), "utf8"), [dbc]);
    }
    await compare(fs.readFileSync(path.join(FIX, "sample.asc"), "utf8"), []);
  });

  it("decodes a signal only when it is queried", async () => {
    const backend = new LocalPwaBackend();
    await backend.importText(MUX_ASC, [{ name: "mux.dbc", text: MUX_DBC }, { name: "mux2.dbc", text: MUX_DBC_2 }]);
    const columns = (backend.store as unknown as { columns: Map<string, unknown> }).columns;
    assert.equal(columns.size, 0);
    backend.series("MuxMsg", "B");
    assert.deepEqual([...columns.keys()], ["MuxMsg\u0000B"]);
  });
});
