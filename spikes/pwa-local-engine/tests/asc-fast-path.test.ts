import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { AscScanner } from "../src/asc.ts";
import { FrameTable } from "../src/frames.ts";
import type { NonDataEvent } from "../src/types.ts";

const FIX = path.resolve("tests/fixtures");

/* Counts the frames that bypassed the fast path. */
class CountingTable extends FrameTable {
  slowPushes = 0;
  override push(frame: Parameters<FrameTable["push"]>[0]): void {
    this.slowPushes += 1;
    super.push(frame);
  }
}

type Parsed = { table: CountingTable; events: Array<Omit<NonDataEvent, "seq">>; base: string; parsedLines: number };

/* The former import loop: `feed` for every line, frames through `push`. */
function parseGeneral(text: string): Parsed {
  const scanner = new AscScanner();
  const table = new CountingTable();
  const events: Array<Omit<NonDataEvent, "seq">> = [];
  for (const line of text.split(/\r?\n/)) {
    const item = scanner.feed(line);
    if (!item) continue;
    if (item.kind === "frame") table.push(item.frame);
    else events.push(item.event);
  }
  return { table, events, base: scanner.base, parsedLines: scanner.parsedLines };
}

function parseFast(text: string): Parsed {
  const scanner = new AscScanner();
  const table = new CountingTable();
  const events: Array<Omit<NonDataEvent, "seq">> = [];
  for (const line of text.split(/\r?\n/)) {
    const event = scanner.feedFrames(line, table);
    if (event) events.push(event);
  }
  return { table, events, base: scanner.base, parsedLines: scanner.parsedLines };
}

function columns(table: FrameTable): Record<string, unknown> {
  const n = table.length;
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    rows.push({
      ts: Object.is(table.ts[i], -0) ? "-0" : table.ts[i],
      id: table.id[i],
      flags: table.flags[i],
      dlc: table.dlc[i],
      status: table.status[i],
      channel: table.channels.values[table.channel[i]],
      direction: table.directions.values[table.direction[i]],
      idHex: table.idHexes.values[table.idHex[i]],
      message: table.message[i],
      dbc: table.dbc[i],
      data: Array.from(table.data(i)),
      dataHex: table.dataHex(i),
    });
  }
  return { length: n, rows, payloadLength: table.payloadLength };
}

function assertSameParse(text: string): Parsed {
  const general = parseGeneral(text);
  const fast = parseFast(text);
  assert.deepEqual(columns(fast.table), columns(general.table));
  assert.deepEqual(fast.events, general.events);
  assert.equal(fast.base, general.base);
  assert.equal(fast.parsedLines, general.parsedLines);
  return fast;
}

/* Deterministic PRNG so a failure reproduces. */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("ASC fast data-line path", () => {
  for (const name of fs.readdirSync(FIX).filter((file) => file.endsWith(".asc"))) {
    it(`matches the general parser on ${name}`, () => {
      assertSameParse(fs.readFileSync(path.join(FIX, name), "utf8"));
    });
  }

  it("takes the common Vector data lines without the general path", () => {
    const text = [
      "base hex  timestamps absolute",
      "   0.000264 1  17D             Rx   d 8 60 21 9A 09 2E 00 00 00",
      "   0.000698 1  18F02521x       Rx   d 8 DC C9 69 00 8B 8B 4A 24",
      "   0.001000 2  7ff             Tx   D 2 aa bB  Length = 1 BitCount = 2 ID = 2047",
      "\t12\t3\t100\tRx\tr\t4",
      "   0.002 1 100 Rx d 0",
    ].join("\n");
    const fast = assertSameParse(text);
    assert.equal(fast.table.length, 5);
    assert.equal(fast.table.slowPushes, 0);
  });

  it("matches the general parser on edge-case data lines", () => {
    const lines = [
      "   1. 1 100 Rx d 1 05",
      "   .5 1 100 Rx d 1 05",
      "   -0.5 1 100 Rx d 1 05",
      "   1e-3 1 100 Rx d 1 05",
      "   0.1 1 100 Rx d 1 05\r",
      "   0.1 1 100 Rx d 1 05 \r tail",
      "   0.1 1 100 Rx d 2 05\r06",
      "   0.1 1 100 Rx d 1 05 trailing text",
      "   0.1 1 100 Rx d 1 05 trailing nbsp",
      "   0.1 1 100 Rx d 1 05",
      "   0.1\u000b1 100 Rx d 1 05",
      "   0.1 1 100 Rx d 1 0x5",
      "   0.1 1 100 Rx d 1 100",
      "   0.1 1 100 Rx d 1 000000FF",
      "   0.1 1 100 Rx d 3 01 02",
      "   0.1 1 100 Rx d 2 01 02 03 04",
      "   0.1 1 100 Rx d 2 01 ZZ",
      "   0.1 1 100 Rx d 2 ZZ 01",
      "   0.1 1 100 Rx r 2 ZZ 01",
      "   0.1 1 100 Rx r 2 01 02",
      "   0.1 1 100 Rx d 65 01",
      "   0.1 1 100 Rx d 64 01",
      "   0.1 1 100 Rx d 0008 01",
      "   0.1 1 100 Rx d 8x 01",
      "   0.1 1 100 Rx x 1 01",
      "   0.1 1 100 rx d 1 01",
      "   0.1 1 100 RX d 1 01",
      "   0.1 1 100 Rxx d 1 01",
      "   0.1 1 100 Rx dd 1 01",
      "   0.1 1 100x Rx d 1 01",
      "   0.1 1 100X Rx d 1 01",
      "   0.1 1 100xx Rx d 1 01",
      "   0.1 1 x Rx d 1 01",
      "   0.1 1 FFFFFFFF Rx d 1 01",
      "   0.1 1 1FFFFFFFF Rx d 1 01",
      "   0.1 1 0000000000100 Rx d 1 01",
      "   0.1 1 G00 Rx d 1 01",
      "   0.1 12 100 Rx d 1 01",
      "   0.1 CAN1 100 Rx d 1 01",
      "   0.1 1 100 Rx",
      "   0.1 1 100 Rx d",
      "   0.1 1 100 Rx d ",
      "   0.1 1 ErrorFrame",
      "   0.1 ErrorFrame",
      "   0.1 CANFD 1 Rx 100 1 0 8 8 00 11 22 33 44 55 66 77",
      "   0.1 1 Statistic: D 0 R 0",
      "   0.1 CAN 1 Status:chip status error active",
      "   0.1 Start of measurement",
      "0.1 1 100 Rx d 1 01",
      "   0.1  1   100   Rx   d   1   01   ",
      "// 0.1 1 100 Rx d 1 01",
      "date 0.1 1 100 Rx d 1 01",
    ];
    assertSameParse(["base hex  timestamps absolute", ...lines].join("\n"));
    assertSameParse(["base dec  timestamps absolute", ...lines, "   0.1 1 1552 Rx d 2 255 256", "   0.1 1 1552 Rx d 2 9 19", "   0.1 1 1552 Rx d 1 A0"].join("\n"));
  });

  it("matches the general parser on randomly mutated data lines", () => {
    const random = rng(20261207);
    const pick = <T,>(values: T[]): T => values[Math.floor(random() * values.length)];
    const tokenPool = [
      "0.000264", "12", "1.", ".5", "1", "2", "CAN", "17D", "18F02521x", "7FFx", "x", "1FFFFFFFFF", "Rx", "Tx", "rx",
      "d", "D", "r", "R", "e", "0", "1", "8", "64", "65", "0008", "00", "FF", "ff", "1FF", "0x1", "ZZ", "255", "256",
      "ErrorFrame", "Status:", "CANFD", "Length", "=", " ", "\r", " ", "\t",
    ];
    const lines = ["base hex  timestamps absolute"];
    for (let k = 0; k < 4000; k += 1) {
      if (k === 2000) lines.push("base dec  timestamps absolute");
      const dlc = Math.floor(random() * 10);
      const tokens = [pick(["0.000264", "1.25", "3"]), pick(["1", "2", "12"]), pick(["17D", "18F02521x", "100", "1552"]), pick(["Rx", "Tx"]), pick(["d", "d", "d", "r"]), String(dlc)];
      for (let b = 0; b < Math.min(dlc, 8); b += 1) tokens.push(pick(["00", "11", "99", "12", "9"]));
      const mutations = random() < 0.4 ? 0 : 1 + Math.floor(random() * 2);
      for (let m = 0; m < mutations; m += 1) {
        const at = Math.floor(random() * tokens.length);
        const choice = random();
        if (choice < 0.5) tokens[at] = pick(tokenPool);
        else if (choice < 0.75) tokens.splice(at, 1);
        else tokens.splice(at, 0, pick(tokenPool));
      }
      lines.push(`${pick(["   ", "", "\t"])}${tokens.join(pick([" ", "  ", "\t"]))}`);
    }
    const fast = assertSameParse(lines.join("\n"));
    assert.ok(fast.table.length > 1000, "the sample keeps enough valid frames to compare");
    assert.ok(fast.table.slowPushes < fast.table.length, "the sample exercises the fast path");
  });
});
