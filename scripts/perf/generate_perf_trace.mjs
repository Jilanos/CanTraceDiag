#!/usr/bin/env node
/* Deterministic synthetic CAN trace + DBC for performance benchmarks.
 *
 * Unlike scripts/generate_large_asc.py (8 messages, ~16 signals, aimed at frame
 * accounting), this fixture models a realistic vehicle bus for plot/decode
 * benchmarks: 150 arbitration IDs (120 described by the DBC, 30 unknown),
 * 4-8 signals per described message (~720 DBC signals), periods from 10 ms to
 * 1 s (~6 kframes/s), slowly varying physical values, and a few error frames.
 *
 *   node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t100.asc --size 100M
 *   node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t200.asc --size 200M   (PWA target size)
 *   node scripts/perf/generate_perf_trace.mjs --out tmp/perf/t100.trc --size 100M --format trc
 *
 * The DBC is written next to the trace as perf.dbc (or --dbc). Output stays out
 * of git (*.asc / *.trc / *.dbc are ignored; keep it under tmp/).
 */
import fs from "node:fs";
import path from "node:path";

const args = parseArgs(process.argv.slice(2));
const out = args.out ?? "tmp/perf/trace.asc";
const size = parseSize(args.size ?? "10M");
const format = args.format ?? (out.endsWith(".trc") ? "trc" : "asc");
const dbcPath = args.dbc ?? path.join(path.dirname(out), "perf.dbc");

let seed = 0x5eed1234;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

const PERIODS = [0.01, 0.02, 0.05, 0.1, 1.0];
const messages = [];
for (let i = 0; i < 150; i += 1) {
  const extended = i % 10 === 7;
  const id = extended ? 0x18f00000 + i * 0x100 + 0x21 : 0x100 + i * 5;
  const described = i < 120;
  const period = PERIODS[i % PERIODS.length];
  const signals = [];
  if (described) {
    const count = 4 + (i % 5); // 4..8
    let bit = 0;
    for (let s = 0; s < count && bit < 64; s += 1) {
      const len = [16, 8, 12, 4, 16, 8, 2, 8][s % 8];
      if (bit + len > 64) break;
      signals.push({
        name: `S${i}_${s}`,
        start: bit,
        len,
        factor: [0.1, 0.25, 1, 0.01, 0.5][s % 5],
        offset: s % 3 === 0 ? -40 : 0,
        unit: ["V", "A", "rpm", "degC", "%"][s % 5],
        phase: rand() * Math.PI * 2,
        freq: 0.01 + rand() * 0.2,
      });
      bit += len;
    }
  }
  messages.push({ id, extended, described, period, dlc: 8, name: `Msg${i}`, signals, next: rand() * period });
}

fs.mkdirSync(path.dirname(out), { recursive: true });
writeDbc(dbcPath);

const fd = fs.openSync(out, "w");
let written = 0;
let pending = [];
let pendingBytes = 0;
const emit = (line) => {
  pending.push(line);
  pendingBytes += line.length;
  if (pendingBytes > 4 << 20) flush();
};
const flush = () => {
  const buf = Buffer.from(pending.join(""), "latin1");
  fs.writeSync(fd, buf);
  written += buf.length;
  pending = [];
  pendingBytes = 0;
};

if (format === "asc") {
  emit("date Mon Dec 7 10:00:00 2026\nbase hex  timestamps absolute\ninternal events logged\n// version 8.5.0\nBegin Triggerblock Mon Dec 7 10:00:00 2026\n");
} else {
  emit(";$FILEVERSION=1.1\n;$STARTTIME=46363.4166666667\n; synthetic perf trace\n");
}

// Event-driven scheduler over the message periods (simple linear min scan is
// fine for 150 messages).
const footer = format === "asc" ? "End Triggerblock\n" : "";
let frames = 0;
let errors = 0;
const payload = new Uint8Array(8);
while (written + pendingBytes < size - 200) {
  let m = messages[0];
  for (const candidate of messages) if (candidate.next < m.next) m = candidate;
  const t = m.next;
  m.next += m.period * (1 + (rand() - 0.5) * 0.002);
  fillPayload(m, t);
  const bytes = Array.from(payload, (b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
  if (format === "asc") {
    const idText = m.extended ? `${m.id.toString(16).toUpperCase()}x` : m.id.toString(16).toUpperCase();
    emit(`${t.toFixed(6).padStart(11)} 1  ${idText.padEnd(15)} Rx   d 8 ${bytes}\n`);
    if (frames % 200_000 === 199_999) {
      emit(`${t.toFixed(6).padStart(11)} 1  ErrorFrame\n`);
      errors += 1;
    }
  } else {
    const idText = m.extended ? m.id.toString(16).toUpperCase().padStart(8, "0") : m.id.toString(16).toUpperCase().padStart(4, "0");
    emit(`${String(frames + 1).padStart(7)})${(t * 1000).toFixed(1).padStart(14)}  Rx  ${idText.padStart(12)}  8  ${bytes}\n`);
  }
  frames += 1;
}
emit(footer);
flush();
// Pad with a trailing comment so the file has the exact requested size.
const remaining = size - written;
if (remaining > 0) {
  const prefix = format === "asc" ? "//" : ";";
  const pad = remaining > prefix.length + 1 ? prefix + " ".repeat(remaining - prefix.length - 1) + "\n" : " ".repeat(remaining);
  fs.writeSync(fd, Buffer.from(pad, "latin1"));
}
fs.closeSync(fd);
const dbcSignals = messages.reduce((acc, m) => acc + m.signals.length, 0);
console.log(JSON.stringify({ out, format, bytes: fs.statSync(out).size, frames, error_frames: errors, ids: messages.length, dbc: dbcPath, dbc_messages: messages.filter((m) => m.described).length, dbc_signals: dbcSignals }));

function fillPayload(m, t) {
  payload.fill(0);
  if (!m.described) {
    for (let b = 0; b < 8; b += 1) payload[b] = (Math.floor(t * 10) + b * 17) & 0xff;
    return;
  }
  for (const s of m.signals) {
    const max = 2 ** s.len - 1;
    const raw = Math.round(((Math.sin(t * s.freq * 2 * Math.PI + s.phase) + 1) / 2) * max * 0.9 + rand() * max * 0.05);
    for (let k = 0; k < s.len; k += 1) {
      const bit = s.start + k;
      if ((raw >> k) & 1) payload[bit >> 3] |= 1 << (bit & 7);
    }
  }
}

function writeDbc(file) {
  const lines = ['VERSION ""', "", "NS_ :", "", "BS_:", "", "BU_: ECU", ""];
  for (const m of messages) {
    if (!m.described) continue;
    const frameId = m.extended ? (m.id | 0x80000000) >>> 0 : m.id;
    lines.push(`BO_ ${frameId} ${m.name}: ${m.dlc} ECU`);
    for (const s of m.signals) {
      const hi = (2 ** s.len - 1) * s.factor + s.offset;
      lines.push(` SG_ ${s.name} : ${s.start}|${s.len}@1+ (${s.factor},${s.offset}) [${s.offset}|${hi}] "${s.unit}" Vector__XXX`);
    }
    lines.push("");
  }
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function parseSize(text) {
  const match = /^(\d+(?:\.\d+)?)([KMG]?)$/i.exec(String(text));
  if (!match) throw new Error(`bad --size ${text}`);
  const mult = { "": 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3 }[match[2].toUpperCase()];
  return Math.round(Number(match[1]) * mult);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) out[argv[i].replace(/^--/, "")] = argv[i + 1];
  return out;
}
