import { integrate, type IntegralPoint, type IntegralResult } from "./integral.ts";
import { extractSignal, signalValue, type Decoder } from "./decode.ts";
import { FrameTable, STATUS_NAMES, STATUS_OK } from "./frames.ts";
import type { DecodedSignalSample, NonDataEvent, RawCanFrame, SignalDefinition, TraceRow } from "./types.ts";

/* Samples of one (message, signal) pair, in ingestion order: frame order
 * then signal order within the message for decoded samples, call order for
 * samples given to ingestSamples. `ord` is that order as a number, unique
 * across every column, so merged exports keep the former tie order. */
type SignalColumn = {
  t: Float64Array;
  v: Float64Array | Array<number | string>;
  ord: Float64Array;
  id: Uint32Array;
  /** Index into `units` per sample, or null when every sample has units[0]. */
  unitIndex: Uint16Array | null;
  units: Array<string | null>;
  /** Timestamps finite and non-decreasing: the stable sort is the identity. */
  ordered: boolean;
  /** Series index, built on the first series request (undefined: not built,
   * null: a timestamp is not finite, series requests scan). */
  seriesIndex?: SeriesIndex | null;
};

/* The samples a series request may return, in the former filter-then-stable-
 * sort order: position p is the p-th finite numeric sample by time. `t` is
 * non-decreasing, so a window is two binary searches. `levels[0]` holds, per
 * block of LEVEL_FANOUT positions, the position of the first minimum and of
 * the first maximum; each further level does the same over the blocks below,
 * so a bucket's extrema cost O(LEVEL_FANOUT x levels) instead of a scan. */
type SeriesIndex = {
  sample: Uint32Array;
  t: Float64Array;
  v: Float64Array;
  levels: Array<{ min: Uint32Array; max: Uint32Array }>;
};

const LEVEL_FANOUT = 32;

type SampleRef = { col: SignalColumn; k: number };

/* Decoded samples get ord = frame * ORD_STRIDE + signal position; explicit
 * samples come after every decoded one. */
const ORD_STRIDE = 65_536;
const EXPLICIT_ORD_BASE = 2 ** 50;
/* Decoded columns kept in memory, in samples (16-24 bytes each); the least
 * recently used columns are dropped beyond it and decoded again on demand. */
const COLUMN_CACHE_SAMPLES = 24_000_000;

export class LocalTraceStore {
  private frames = new FrameTable();
  private events: NonDataEvent[] = [];
  private decoder: Decoder | null = null;
  // Samples handed over explicitly (tests, legacy callers), per signal key.
  private explicit = new Map<string, { samples: DecodedSignalSample[]; ord: number[] }>();
  private explicitCount = 0;
  private columns = new Map<string, SignalColumn>();
  private columnSamples = 0;
  private framesById: Map<number, Uint32Array> | null = null;
  // Built incrementally at ingest so /api/signals never rescans the samples:
  // message -> signal -> arbitration ids seen with that signal.
  private present = new Map<string, Map<string, Set<number>>>();
  private presentIds = new Set<number>();
  // Multiplexer values seen per arbitration id on "ok" frames (null: no
  // multiplexer), collected by decodeStatuses for the present signals.
  private muxSeen = new Map<number, Set<number | null>>();
  // Time-ordered index over frames then events (k < frames: frame k, else
  // event k - frames), built once on the first trace query after ingest.
  private rowOrder: Uint32Array | null = null;
  private rowOrderTs: Float64Array | null = null;
  private rowOrderFinite = true;

  clear(): void {
    this.frames = new FrameTable();
    this.events = [];
    this.decoder = null;
    this.explicit = new Map();
    this.explicitCount = 0;
    this.present = new Map();
    this.presentIds = new Set();
    this.muxSeen = new Map();
    this.invalidateFrames();
  }

  /* Adopt a parsed trace: frames already in trace order, events with their
   * sequence numbers. Signals are decoded later, per signal, on first use;
   * call decodeStatuses over every frame, then finishDecodeStatuses. */
  loadFrames(frames: FrameTable, events: NonDataEvent[], decoder: Decoder): void {
    this.frames = frames;
    for (const event of events) this.events.push(event);
    this.decoder = decoder;
    this.invalidateFrames();
  }

  /* Set the decode status, message and DBC of frames [from, to) as
   * decodeFrame would, without producing samples. */
  decodeStatuses(from: number, to: number): void {
    const decoder = this.decoder;
    if (!decoder) return;
    const frames = this.frames;
    const messages = decoder.messageMap;
    let lastId = -1;
    let lastMux: Set<number | null> | undefined;
    for (let i = from; i < to; i += 1) {
      const id = frames.id[i];
      const status = decoder.classify(id, frames.data(i), frames.isRemote(i));
      frames.status[i] = status;
      const message = status >= 3 ? messages?.get(id) : undefined;
      if (message) {
        frames.message[i] = frames.names.intern(message.name);
        frames.dbc[i] = frames.dbcs.intern(message.database);
      } else {
        frames.message[i] = -1;
        frames.dbc[i] = -1;
      }
      if (status !== STATUS_OK) continue;
      if (id !== lastId || !lastMux) {
        lastId = id;
        lastMux = this.muxSeen.get(id);
        if (!lastMux) this.muxSeen.set(id, (lastMux = new Set()));
      }
      lastMux.add(decoder.lastMuxValue);
    }
  }

  /* Record which signals decoded frames carry (the former per-sample
   * presence), from the multiplexer values decodeStatuses saw. */
  finishDecodeStatuses(): void {
    const decoder = this.decoder;
    if (!decoder) return;
    for (const [id, muxValues] of this.muxSeen) {
      const plan = decoder.plan(id);
      if (!plan) continue;
      for (const muxValue of muxValues) {
        for (const signal of plan.message.signals) {
          if (signal.multiplex_value !== null && signal.multiplex_value !== muxValue) continue;
          this.markPresent(plan.message.name, signal.signal_name, id);
        }
      }
    }
  }

  ingestFrames(frames: RawCanFrame[]): void {
    for (const frame of frames) this.frames.push(frame);
    this.invalidateFrames();
  }

  ingestEvents(events: NonDataEvent[]): void {
    for (const event of events) this.events.push(event);
    this.invalidateRowOrder();
  }

  /* Samples given as objects (tests and callers without a DBC decoder). They
   * are served after the decoded samples of the same signal. */
  ingestSamples(samples: DecodedSignalSample[]): void {
    for (const sample of samples) {
      const key = signalKey(sample.message_name, sample.signal_name);
      let entry = this.explicit.get(key);
      if (!entry) this.explicit.set(key, (entry = { samples: [], ord: [] }));
      entry.samples.push(sample);
      entry.ord.push(EXPLICIT_ORD_BASE + this.explicitCount);
      this.explicitCount += 1;
      this.dropColumn(key);
      this.markPresent(sample.message_name, sample.signal_name, sample.arbitration_id);
    }
  }

  summary(): Record<string, number | null | Record<string, number> | string[]> {
    const bounds = this.timeBounds();
    const frames = this.frames;
    let decoded = 0;
    const ids = new Set<number>();
    for (let i = 0; i < frames.length; i += 1) {
      if (frames.status[i] === STATUS_OK) decoded += 1;
      ids.add(frames.id[i]);
    }
    return {
      frames: frames.length,
      events: this.events.length,
      decoded_frames: decoded,
      unique_ids: ids.size,
      start_s: bounds.start_s,
      end_s: bounds.end_s,
      decode_status: this.decodeStatusCounts(),
      event_types: this.eventTypes(),
    };
  }

  eventTypes(): string[] {
    return [...new Set(this.events.map((event) => event.event_type))].sort();
  }

  eventTypeCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const event of this.events) {
      counts[event.event_type] = (counts[event.event_type] ?? 0) + 1;
    }
    return counts;
  }

  timeBounds(): { start_s: number | null; end_s: number | null } {
    const frameBounds = finiteBounds(this.frames.ts.subarray(0, this.frames.length));
    const eventBounds = finiteBounds(this.events.map((event) => event.timestamp_s));
    if (!frameBounds && !eventBounds) return { start_s: null, end_s: null };
    if (!frameBounds) return { start_s: eventBounds!.min, end_s: eventBounds!.max };
    if (!eventBounds) return { start_s: frameBounds.min, end_s: frameBounds.max };
    return {
      start_s: Math.min(frameBounds.min, eventBounds.min),
      end_s: Math.max(frameBounds.max, eventBounds.max),
    };
  }

  presentSignalKeys(): Set<string> {
    const keys = new Set<string>();
    for (const [message, bySignal] of this.present) {
      for (const [signal, ids] of bySignal) {
        for (const id of ids) keys.add(`${message}\u0000${signal}\u0000${id}`);
      }
    }
    return keys;
  }

  presentArbitrationIds(): Set<number> {
    return new Set(this.presentIds);
  }

  signalSeries(
    message: string,
    signal: string,
    options: { start?: number; end?: number; maxPoints?: number } = {},
  ): { t: number[]; v: (number | string)[]; unit: string | null; downsampled: boolean } {
    const col = this.column(message, signal);
    const { start, end } = options;
    const index = seriesIndexOf(col);
    // A bound that compares as NaN keeps every comparison false: the scan.
    if (index && comparableBound(start) && comparableBound(end)) {
      const n = index.t.length;
      const lo = start === undefined ? 0 : lowerBoundTime(index.t, start, 0, n);
      const hi = Math.max(lo, end === undefined ? n : upperBoundTime(index.t, end, 0, n));
      // No numeric sample in the window: the scan decides (empty window, or
      // text and non-finite values that the former code returned as is).
      if (hi > lo) return indexedSeries(col, index, lo, hi, options.maxPoints);
    }
    return this.scanSeries(col, options);
  }

  /* The former series algorithm: every sample filtered, sorted and
   * downsampled. Kept for columns the index does not cover. */
  private scanSeries(
    col: SignalColumn,
    options: { start?: number; end?: number; maxPoints?: number },
  ): { t: number[]; v: (number | string)[]; unit: string | null; downsampled: boolean } {
    let rows = sortedByTime(col, allIndexes(col));
    if (options.start !== undefined) rows = rows.filter((k) => col.t[k] >= options.start!);
    if (options.end !== undefined) rows = rows.filter((k) => col.t[k] <= options.end!);
    const numericRows = rows.filter((k) => {
      const value = col.v[k];
      return typeof value === "number" && Number.isFinite(value);
    });
    if (numericRows.length) rows = numericRows;
    const maxPoints = Math.max(2, options.maxPoints ?? 4_000);
    const downsampled = rows.length > maxPoints;
    if (downsampled) {
      rows = minMaxDownsample(col, rows, maxPoints);
    }
    return {
      t: rows.map((k) => col.t[k]),
      v: rows.map((k) => col.v[k]),
      unit: rows.length ? unitOf(col, rows[0]) : null,
      downsampled,
    };
  }

  nearestSample(message: string, signal: string, at: number): { timestamp_s: number; value: number | string; unit: string | null } | null {
    const col = this.column(message, signal);
    let best = -1;
    for (let k = 0; k < col.t.length; k += 1) {
      if (best < 0 || Math.abs(col.t[k] - at) < Math.abs(col.t[best] - at)) best = k;
    }
    return best >= 0 ? { timestamp_s: col.t[best], value: col.v[best], unit: unitOf(col, best) } : null;
  }

  frameSignals(timestamp_s: number, arbitration_id: number): DecodedSignalSample[] {
    const out: DecodedSignalSample[] = [];
    const frames = this.frames;
    if (this.decoder) {
      for (let i = 0; i < frames.length; i += 1) {
        if (frames.ts[i] !== timestamp_s || frames.id[i] !== arbitration_id || frames.status[i] !== STATUS_OK) continue;
        out.push(...this.decoder.decodeFrame(this.frame(i)).samples);
      }
    }
    for (const entry of this.explicit.values()) {
      for (const sample of entry.samples) {
        if (sample.timestamp_s === timestamp_s && sample.arbitration_id === arbitration_id) out.push(sample);
      }
    }
    if (this.explicit.size > 1) {
      // Explicit samples of several signals: back to their ingestion order.
      const order = new Map<DecodedSignalSample, number>();
      for (const entry of this.explicit.values()) entry.samples.forEach((sample, k) => order.set(sample, entry.ord[k]));
      out.sort((a, b) => (order.get(a) ?? -1) - (order.get(b) ?? -1));
    }
    return out;
  }

  signalStats(message: string, signal: string, start?: number, end?: number): Record<string, unknown> {
    const col = this.column(message, signal);
    const rows = this.signalRows(col, start, end);
    let unit: string | null = null;
    for (const k of rows) {
      const candidate = unitOf(col, k);
      if (candidate) {
        unit = candidate;
        break;
      }
    }
    const base = {
      message,
      signal,
      message_name: message,
      signal_name: signal,
      unit,
      total: rows.length,
      count: rows.length,
    };
    if (!rows.length) return { ...base, kind: "empty", count: 0 };
    const numeric: number[] = [];
    for (const k of rows) {
      const value = col.v[k];
      if (typeof value === "number" && Number.isFinite(value)) numeric.push(value);
    }
    if (numeric.length) {
      const bounds = finiteBounds(numeric);
      const sum = numeric.reduce((acc, value) => acc + value, 0);
      const mean = sum / numeric.length;
      const variance = numeric.length > 1
        ? numeric.reduce((acc, value) => acc + (value - mean) ** 2, 0) / (numeric.length - 1)
        : null;
      const squareMean = numeric.reduce((acc, value) => acc + value * value, 0) / numeric.length;
      return {
        ...base,
        kind: "numeric",
        count: numeric.length,
        min: bounds!.min,
        max: bounds!.max,
        mean,
        std: variance === null ? null : Math.sqrt(variance),
        rms: Math.sqrt(squareMean),
      };
    }
    const counts: Record<string, number> = {};
    for (const k of rows) {
      const key = String(col.v[k]);
      counts[key] = (counts[key] ?? 0) + 1;
    }
    const distribution = Object.entries(counts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([value, count]) => ({ value, count }));
    return { ...base, kind: "text", count: rows.length, distribution };
  }

  /* Signed trapezoidal integral between cursors a/b over full-resolution
   * samples: the interval [min, max] plus every sample at the single bracketing
   * timestamp on each side (duplicates keep stable ingestion order, since
   * Array.prototype.sort is stable). Never uses the decimated plot series. */
  signalIntegral(message: string, signal: string, a: number, b: number): IntegralResult & { message_name: string; signal_name: string } {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const col = this.column(message, signal);
    const rows = sortedByTime(col, allIndexes(col).filter((k) => Number.isFinite(col.t[k])));
    let beforeTs = -Infinity;
    let afterTs = Infinity;
    for (const k of rows) {
      const t = col.t[k];
      if (t < lo && t > beforeTs) beforeTs = t;
      if (t > hi && t < afterTs) afterTs = t;
    }
    const points: IntegralPoint[] = rows
      .filter((k) => (col.t[k] >= lo && col.t[k] <= hi) || col.t[k] === beforeTs || col.t[k] === afterTs)
      .map((k) => [col.t[k], col.v[k]]);
    let unit: string | null = null;
    for (const k of rows) {
      const candidate = unitOf(col, k);
      if (candidate) {
        unit = candidate;
        break;
      }
    }
    return { message_name: message, signal_name: signal, ...integrate(points, a, b, unit) };
  }

  exportRows(
    pairs: Array<{ message: string; signal: string }>,
    start?: number,
    end?: number,
  ): Array<{ timestamp_s: number; message: string; signal: string; value: number | string; unit: string | null }> {
    const wanted = new Map<string, { message: string; signal: string }>();
    for (const pair of pairs) wanted.set(signalKey(pair.message, pair.signal), pair);
    const refs: Array<SampleRef & { message: string; signal: string }> = [];
    for (const { message, signal } of wanted.values()) {
      const col = this.column(message, signal);
      for (let k = 0; k < col.t.length; k += 1) {
        const t = col.t[k];
        if (start !== undefined && !(t >= start)) continue;
        if (end !== undefined && !(t <= end)) continue;
        refs.push({ col, k, message, signal });
      }
    }
    return refs
      .sort((a, b) => a.col.t[a.k] - b.col.t[b.k]
        || a.message.localeCompare(b.message)
        || a.signal.localeCompare(b.signal)
        || a.col.ord[a.k] - b.col.ord[b.k])
      .map(({ col, k, message, signal }) => ({
        timestamp_s: col.t[k],
        message,
        signal,
        value: col.v[k],
        unit: unitOf(col, k),
      }));
  }

  dbcsUsed(): Array<{ source: string; frames: number }> {
    const frames = this.frames;
    const counts = new Map<string, number>();
    for (let i = 0; i < frames.length; i += 1) {
      const source = frames.dbcSource(i);
      if (!source) continue;
      counts.set(source, (counts.get(source) ?? 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([source, frames]) => ({ source, frames }));
  }

  traceRows(options: {
    offset?: number;
    limit?: number;
    start?: number;
    end?: number;
    includeFrames?: boolean;
    includeEvents?: boolean;
    idHex?: string;
    message?: string;
    direction?: string;
    decodeStatus?: string;
    eventType?: string;
    signal?: string;
  } = {}): { offset: number; limit: number; total: number; rows: TraceRow[] } {
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 200;
    const rows: TraceRow[] = [];
    const total = this.scanRows(options, (k, pos) => {
      if (pos >= offset && pos < offset + limit) rows.push(this.traceRow(k));
    }, offset + limit);
    return { offset, limit, total, rows };
  }

  /* Indexes of a column's samples in [start, end], time-ordered (the former
   * filter-then-stable-sort). */
  private signalRows(col: SignalColumn, start?: number, end?: number): number[] {
    const rows = allIndexes(col)
      .filter((k) => start === undefined || col.t[k] >= start)
      .filter((k) => end === undefined || col.t[k] <= end);
    return sortedByTime(col, rows);
  }

  /* The samples of one signal: decoded from the frames on first use, then
   * cached; samples given to ingestSamples follow the decoded ones. */
  private column(message: string, signal: string): SignalColumn {
    const key = signalKey(message, signal);
    const cached = this.columns.get(key);
    if (cached) {
      // Most recently used last, so eviction drops the oldest.
      this.columns.delete(key);
      this.columns.set(key, cached);
      return cached;
    }
    const col = this.buildColumn(message, signal, this.explicit.get(key));
    this.columns.set(key, col);
    this.columnSamples += col.t.length;
    for (const [oldKey, old] of this.columns) {
      if (this.columnSamples <= COLUMN_CACHE_SAMPLES || oldKey === key) break;
      this.columns.delete(oldKey);
      this.columnSamples -= old.t.length;
    }
    return col;
  }

  private buildColumn(
    message: string,
    signal: string,
    explicit: { samples: DecodedSignalSample[]; ord: number[] } | undefined,
  ): SignalColumn {
    const sources = this.decodeSources(message, signal);
    const frames = this.frames;
    let count = 0;
    const frameLists: Uint32Array[] = [];
    if (sources.length) {
      const byId = this.frameIndexById();
      for (const source of sources) {
        const list = byId.get(source.id);
        if (list) {
          frameLists.push(list);
          count += list.length * source.positions.length;
        }
      }
    }
    let frameOrder: Uint32Array;
    if (frameLists.length === 1) frameOrder = frameLists[0];
    else {
      frameOrder = new Uint32Array(frameLists.reduce((acc, list) => acc + list.length, 0));
      let at = 0;
      for (const list of frameLists) {
        frameOrder.set(list, at);
        at += list.length;
      }
      frameOrder.sort();
    }
    const extra = explicit?.samples.length ?? 0;
    const total = count + extra;
    const t = new Float64Array(total);
    const ord = new Float64Array(total);
    const id = new Uint32Array(total);
    const units: Array<string | null> = [];
    const unitCodes = new Map<string | null, number>();
    const unitCode = (unit: string | null): number => {
      let code = unitCodes.get(unit);
      if (code === undefined) {
        code = units.length;
        units.push(unit);
        unitCodes.set(unit, code);
      }
      return code;
    };
    const unitIndex = new Uint16Array(total);
    let numeric: Float64Array | null = extra ? null : new Float64Array(total);
    const mixed: Array<number | string> = [];
    let n = 0;
    const bySource = new Map(sources.map((source) => [source.id, source]));
    for (let p = 0; p < frameOrder.length; p += 1) {
      const f = frameOrder[p];
      if (frames.status[f] !== STATUS_OK) continue;
      const source = bySource.get(frames.id[f])!;
      const data = frames.data(f);
      let muxValue: number | null = null;
      // The multiplexer selector is compared raw, as decodeFrame does.
      if (source.mux) muxValue = extractSignal(data, source.mux.start_bit, source.mux.bit_length, source.mux.byte_order);
      for (const position of source.positions) {
        const definition = source.signals[position];
        if (definition.multiplex_value !== null && definition.multiplex_value !== muxValue) continue;
        const value = signalValue(data, definition);
        t[n] = frames.ts[f];
        ord[n] = f * ORD_STRIDE + position;
        id[n] = frames.id[f];
        unitIndex[n] = unitCode(definition.unit);
        if (numeric) numeric[n] = value;
        else mixed.push(value);
        n += 1;
      }
    }
    if (explicit) {
      explicit.samples.forEach((sample, k) => {
        t[n] = sample.timestamp_s;
        ord[n] = explicit.ord[k];
        id[n] = sample.arbitration_id;
        unitIndex[n] = unitCode(sample.unit);
        mixed.push(sample.value);
        n += 1;
      });
    }
    const size = n;
    const col: SignalColumn = {
      t: size === total ? t : t.slice(0, size),
      v: numeric ? (size === total ? numeric : numeric.slice(0, size)) : mixed,
      ord: size === total ? ord : ord.slice(0, size),
      id: size === total ? id : id.slice(0, size),
      unitIndex: units.length > 1 ? (size === total ? unitIndex : unitIndex.slice(0, size)) : null,
      units: units.length ? units : [null],
      ordered: true,
    };
    for (let k = 0; k < size && col.ordered; k += 1) {
      if (!Number.isFinite(col.t[k]) || (k > 0 && col.t[k] < col.t[k - 1])) col.ordered = false;
    }
    return col;
  }

  /* Messages (by arbitration id) that define this message/signal name pair,
   * with the positions of the signal in the message. */
  private decodeSources(message: string, signal: string) {
    const out: Array<{ id: number; signals: SignalDefinition[]; positions: number[]; mux: SignalDefinition | null }> = [];
    const messages = this.decoder?.messageMap;
    if (!messages) return out;
    for (const [id, definition] of messages) {
      if (definition.name !== message) continue;
      const positions: number[] = [];
      definition.signals.forEach((candidate, position) => {
        if (candidate.signal_name === signal) positions.push(position);
      });
      if (!positions.length) continue;
      out.push({
        id,
        signals: definition.signals,
        positions,
        mux: definition.signals.find((candidate) => candidate.is_multiplexer) ?? null,
      });
    }
    return out;
  }

  /* Frame indexes per arbitration id, in frame order, built once per trace. */
  private frameIndexById(): Map<number, Uint32Array> {
    if (this.framesById) return this.framesById;
    const frames = this.frames;
    const counts = new Map<number, number>();
    for (let i = 0; i < frames.length; i += 1) {
      const id = frames.id[i];
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const lists = new Map<number, Uint32Array>();
    const fill = new Map<number, number>();
    for (const [id, count] of counts) {
      lists.set(id, new Uint32Array(count));
      fill.set(id, 0);
    }
    for (let i = 0; i < frames.length; i += 1) {
      const id = frames.id[i];
      const at = fill.get(id)!;
      lists.get(id)![at] = i;
      fill.set(id, at + 1);
    }
    this.framesById = lists;
    return lists;
  }

  private markPresent(message: string, signal: string, id: number): void {
    this.presentIds.add(id);
    let bySignal = this.present.get(message);
    if (!bySignal) this.present.set(message, (bySignal = new Map()));
    let ids = bySignal.get(signal);
    if (!ids) bySignal.set(signal, (ids = new Set()));
    ids.add(id);
  }

  private dropColumn(key: string): void {
    const col = this.columns.get(key);
    if (!col) return;
    this.columns.delete(key);
    this.columnSamples -= col.t.length;
  }

  private invalidateFrames(): void {
    this.columns = new Map();
    this.columnSamples = 0;
    this.framesById = null;
    this.invalidateRowOrder();
  }

  locateRow(at: number, options: Parameters<LocalTraceStore["traceRows"]>[0] = {}): { index: number | null; offset: number; timestamp_s: number | null } {
    const ts = this.orderedRows().ts;
    let index = -1;
    let bestTs = NaN;
    this.scanRows(options, (k, pos) => {
      if (index < 0 || Math.abs(ts[k] - at) < Math.abs(bestTs - at)) {
        index = pos;
        bestTs = ts[k];
      }
    });
    if (index < 0) return { index: null, offset: 0, timestamp_s: null };
    return { index, offset: index, timestamp_s: bestTs };
  }

  private invalidateRowOrder(): void {
    this.rowOrder = null;
    this.rowOrderTs = null;
  }

  /* Row positions in trace order: the stable timestamp sort of [frames...,
   * events...] that traceRows used to redo on every call. `ts` is indexed by
   * row key k (not by position). */
  private orderedRows(): { order: Uint32Array; ts: Float64Array } {
    const nFrames = this.frames.length;
    const nEvents = this.events.length;
    if (!this.rowOrder || !this.rowOrderTs) {
      const n = nFrames + nEvents;
      const ts = new Float64Array(n);
      ts.set(this.frames.ts.subarray(0, nFrames));
      for (let j = 0; j < nEvents; j += 1) ts[nFrames + j] = this.events[j].timestamp_s;
      let finite = true;
      for (let k = 0; k < n && finite; k += 1) finite = Number.isFinite(ts[k]);
      const order = new Uint32Array(n);
      const frames = sortedRange(ts, 0, nFrames);
      const events = sortedRange(ts, nFrames, n);
      if (finite && frames && events) {
        // Both halves already ordered: a merge that keeps frames before events
        // on equal timestamps is exactly the stable sort of the concatenation.
        let i = 0;
        let j = nFrames;
        for (let p = 0; p < n; p += 1) {
          if (j >= n || (i < nFrames && ts[i] <= ts[j])) order[p] = i++;
          else order[p] = j++;
        }
      } else {
        const keys = Array.from({ length: n }, (_, k) => k);
        keys.sort((a, b) => ts[a] - ts[b]);
        order.set(keys);
      }
      this.rowOrder = order;
      this.rowOrderTs = ts;
      this.rowOrderFinite = finite;
    }
    return { order: this.rowOrder, ts: this.rowOrderTs };
  }

  /* Visit every row matching the trace filters, in trace order, with its
   * position among the matches. Returns the number of matches. */
  private scanRows(
    options: Parameters<LocalTraceStore["traceRows"]>[0] = {},
    visit: (k: number, pos: number) => void,
    stopVisitingAt = Infinity,
  ): number {
    const { order, ts } = this.orderedRows();
    const frames = this.frames;
    const nFrames = frames.length;
    const includeFrames = (options.includeFrames ?? true) && !options.eventType;
    const signalIds = options.signal ? this.idsForSignalFilter(options.signal) : null;
    const wantedId = options.idHex ? normalizeHex(options.idHex) : null;
    const wantedMessage = options.message?.toLowerCase();
    const wantedDirection = options.direction?.toLowerCase();
    const wantedStatus = options.decodeStatus?.toLowerCase();
    const wantedEvent = options.eventType?.toLowerCase();
    const hasFrameOnlyFilter = Boolean(wantedId || wantedMessage || wantedDirection || wantedStatus);
    const includeEvents = (options.includeEvents ?? true) && !signalIds && !hasFrameOnlyFilter;
    const start = options.start;
    const end = options.end;
    let lo = 0;
    let hi = order.length;
    if (this.rowOrderFinite) {
      // A NaN bound filters nothing in the per-row checks below; keep it so.
      if (start !== undefined && !Number.isNaN(start)) lo = lowerBound(order, ts, start, lo, hi);
      if (end !== undefined && !Number.isNaN(end)) hi = upperBound(order, ts, end, lo, hi);
    }
    const frameFilter = Boolean(signalIds || hasFrameOnlyFilter);
    if (includeFrames && includeEvents && this.rowOrderFinite) {
      // Unfiltered (time range only): every row in [lo, hi) matches.
      const stop = Math.min(hi, lo + stopVisitingAt);
      for (let p = lo; p < stop; p += 1) visit(order[p], p - lo);
      return hi - lo;
    }
    // Per-code answers of the string filters (a code is shared by many frames).
    const idHexMatch = codeFilter(frames.idHexes.values, wantedId, (hex, wanted) => normalizeHex(hex).includes(wanted));
    const messageMatch = codeFilter(frames.names.values, wantedMessage, (name, wanted) => name.toLowerCase().includes(wanted));
    const directionMatch = codeFilter(frames.directions.values, wantedDirection, (value, wanted) => value.toLowerCase() === wanted);
    const statusMatch = codeFilter(STATUS_NAMES, wantedStatus, (value, wanted) => value.toLowerCase() === wanted);
    let pos = 0;
    for (let p = lo; p < hi; p += 1) {
      const k = order[p];
      const t = ts[k];
      if (start !== undefined && t < start) continue;
      if (end !== undefined && t > end) continue;
      if (k < nFrames) {
        if (!includeFrames) continue;
        if (frameFilter) {
          if (signalIds && !signalIds.has(frames.id[k])) continue;
          if (idHexMatch && !idHexMatch[frames.idHex[k]]) continue;
          if (wantedMessage !== undefined && wantedMessage !== "") {
            const code = frames.message[k];
            // A null message name matches like "" did.
            if (code < 0 ? !"".includes(wantedMessage) : !messageMatch![code]) continue;
          }
          if (directionMatch && !directionMatch[frames.direction[k]]) continue;
          if (statusMatch && !statusMatch[frames.status[k]]) continue;
        }
      } else {
        if (!includeEvents) continue;
        if (wantedEvent && this.events[k - nFrames].event_type.toLowerCase() !== wantedEvent) continue;
      }
      if (pos < stopVisitingAt) visit(k, pos);
      pos += 1;
    }
    return pos;
  }

  private idsForSignalFilter(signal: string): Set<number> {
    const needle = signal.toLowerCase();
    const ids = new Set<number>();
    for (const bySignal of this.present.values()) {
      for (const [name, signalIds] of bySignal) {
        if (name.toLowerCase().includes(needle)) for (const id of signalIds) ids.add(id);
      }
    }
    return ids;
  }

  private traceRow(k: number): TraceRow {
    const frames = this.frames;
    if (k < frames.length) {
      return {
        timestamp_s: frames.ts[k],
        kind: "frame",
        channel: frames.channels.values[frames.channel[k]],
        id_hex: frames.idHexes.values[frames.idHex[k]],
        name: frames.messageName(k),
        direction: frames.directions.values[frames.direction[k]],
        dlc: frames.dlc[k],
        data_hex: frames.dataHex(k),
        decode_status: frames.statusName(k),
        dbc_source: frames.dbcSource(k),
        event_type: null,
        detail: null,
      };
    }
    const event = this.events[k - frames.length];
    return {
      timestamp_s: event.timestamp_s,
      kind: "event",
      channel: event.channel,
      id_hex: null,
      name: null,
      direction: null,
      dlc: null,
      data_hex: null,
      decode_status: null,
      dbc_source: null,
      event_type: event.event_type,
      detail: event.detail,
    };
  }

  private frame(i: number): RawCanFrame {
    const frames = this.frames;
    return {
      seq: i,
      timestamp_s: frames.ts[i],
      channel: frames.channels.values[frames.channel[i]],
      arbitration_id: frames.id[i],
      id_hex: frames.idHexes.values[frames.idHex[i]],
      is_extended_id: frames.isExtended(i),
      dlc: frames.dlc[i],
      data: frames.data(i),
      data_hex: frames.dataHex(i),
      direction: frames.directions.values[frames.direction[i]],
      is_remote: frames.isRemote(i),
      message_name: frames.messageName(i),
      decode_status: frames.statusName(i),
      dbc_source: frames.dbcSource(i),
    };
  }

  private decodeStatusCounts(): Record<string, number> {
    const frames = this.frames;
    const byCode = new Array<number>(STATUS_NAMES.length).fill(0);
    const firstSeen: number[] = [];
    for (let i = 0; i < frames.length; i += 1) {
      const code = frames.status[i];
      if (byCode[code] === 0) firstSeen.push(code);
      byCode[code] += 1;
    }
    // Keys in first-seen order, as the former per-frame object counting did.
    const counts: Record<string, number> = {};
    for (const code of firstSeen) counts[STATUS_NAMES[code]] = byCode[code];
    return counts;
  }
}

function signalKey(message: string, signal: string): string {
  return `${message}\u0000${signal}`;
}

function unitOf(col: SignalColumn, k: number): string | null {
  return col.unitIndex ? col.units[col.unitIndex[k]] : col.units[0];
}

function allIndexes(col: SignalColumn): number[] {
  return Array.from({ length: col.t.length }, (_, k) => k);
}

/* The stable timestamp sort the former code applied to sample objects, on
 * sample indexes. Skipped when the column is already ordered (identity). */
function sortedByTime(col: SignalColumn, rows: number[]): number[] {
  if (col.ordered) return rows;
  return rows.sort((a, b) => col.t[a] - col.t[b]);
}

/* Per interned code, whether the value passes a string filter (null: no filter). */
function codeFilter(values: readonly string[], wanted: string | null | undefined, test: (value: string, wanted: string) => boolean): boolean[] | null {
  if (!wanted) return null;
  return values.map((value) => test(value, wanted));
}

function normalizeHex(value: string): string {
  return value.trim().replace(/^0x/i, "").replace(/^0+([0-9a-f])/i, "$1").toUpperCase();
}

/* True when ts[from..to) is non-decreasing. */
function sortedRange(ts: Float64Array, from: number, to: number): boolean {
  for (let k = from + 1; k < to; k += 1) if (ts[k] < ts[k - 1]) return false;
  return true;
}

/* First position p in [lo, hi) with ts[order[p]] >= value. */
function lowerBound(order: Uint32Array, ts: Float64Array, value: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ts[order[mid]] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/* First position p in [lo, hi) with ts[order[p]] > value. */
function upperBound(order: Uint32Array, ts: Float64Array, value: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ts[order[mid]] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function finiteBounds(values: ArrayLike<number>): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (let k = 0; k < values.length; k += 1) {
    const value = values[k];
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return min === Infinity ? null : { min, max };
}

function minMaxDownsample(col: SignalColumn, rows: number[], maxPoints: number): number[] {
  const bucketCount = Math.max(1, Math.floor(maxPoints / 2));
  const bucketSize = Math.ceil(rows.length / bucketCount);
  const out: number[] = [];
  const v = col.v;
  for (let start = 0; start < rows.length; start += bucketSize) {
    const stop = Math.min(rows.length, start + bucketSize);
    let min = rows[start];
    let max = rows[start];
    for (let p = start; p < stop; p += 1) {
      const k = rows[p];
      if ((v[k] as number) < (v[min] as number)) min = k;
      if ((v[k] as number) > (v[max] as number)) max = k;
    }
    const pair = col.t[min] <= col.t[max] ? [min, max] : [max, min];
    for (const k of pair) {
      if (!out.length || out[out.length - 1] !== k) out.push(k);
    }
  }
  return out.slice(0, maxPoints).sort((a, b) => col.t[a] - col.t[b]);
}

/* The series index of a column, built once (null when a timestamp is not
 * finite: the former sort order is then not well defined, the scan applies). */
function seriesIndexOf(col: SignalColumn): SeriesIndex | null {
  if (col.seriesIndex !== undefined) return col.seriesIndex;
  const size = col.t.length;
  for (let k = 0; k < size; k += 1) {
    if (!Number.isFinite(col.t[k])) return (col.seriesIndex = null);
  }
  let order: ArrayLike<number> | null = null;
  if (!col.ordered) order = Uint32Array.from(allIndexes(col).sort((a, b) => col.t[a] - col.t[b]));
  const values = col.v;
  let count = 0;
  for (let p = 0; p < size; p += 1) {
    const value = values[order ? order[p] : p];
    if (typeof value === "number" && Number.isFinite(value)) count += 1;
  }
  const sample = new Uint32Array(count);
  const t = new Float64Array(count);
  const v = new Float64Array(count);
  let n = 0;
  for (let p = 0; p < size; p += 1) {
    const k = order ? order[p] : p;
    const value = values[k];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    sample[n] = k;
    t[n] = col.t[k];
    v[n] = value;
    n += 1;
  }
  const levels: SeriesIndex["levels"] = [];
  let width = count;
  let below: { min: Uint32Array; max: Uint32Array } | null = null;
  while (width > LEVEL_FANOUT) {
    const blocks = Math.ceil(width / LEVEL_FANOUT);
    const min = new Uint32Array(blocks);
    const max = new Uint32Array(blocks);
    for (let b = 0; b < blocks; b += 1) {
      const from = b * LEVEL_FANOUT;
      const to = Math.min(width, from + LEVEL_FANOUT);
      let lo = below ? below.min[from] : from;
      let hi = below ? below.max[from] : from;
      for (let q = from + 1; q < to; q += 1) {
        const pMin = below ? below.min[q] : q;
        const pMax = below ? below.max[q] : q;
        // Blocks are scanned left to right: strict comparisons keep the first.
        if (v[pMin] < v[lo]) lo = pMin;
        if (v[pMax] > v[hi]) hi = pMax;
      }
      min[b] = lo;
      max[b] = hi;
    }
    levels.push({ min, max });
    below = levels[levels.length - 1];
    width = blocks;
  }
  return (col.seriesIndex = { sample, t, v, levels });
}

/* Positions of the first minimum and the first maximum of index.v over
 * [from, to) (to > from): partial blocks scanned at each level, whole blocks
 * read from the level above. Ties go to the smaller position, as the
 * left-to-right scan with strict comparisons did. */
function rangeExtrema(index: SeriesIndex, from: number, to: number): [number, number] {
  const v = index.v;
  let lo = from;
  let hi = from;
  const take = (pMin: number, pMax: number): void => {
    if (v[pMin] < v[lo] || (v[pMin] === v[lo] && pMin < lo)) lo = pMin;
    if (v[pMax] > v[hi] || (v[pMax] === v[hi] && pMax < hi)) hi = pMax;
  };
  let a = from;
  let b = to;
  let level = -1;
  while (a < b) {
    const mins = level < 0 ? null : index.levels[level].min;
    const maxs = level < 0 ? null : index.levels[level].max;
    const next = level + 1 < index.levels.length;
    if (!next || b - a < 2 * LEVEL_FANOUT) {
      for (let q = a; q < b; q += 1) take(mins ? mins[q] : q, maxs ? maxs[q] : q);
      break;
    }
    while (a < b && a % LEVEL_FANOUT !== 0) {
      take(mins ? mins[a] : a, maxs ? maxs[a] : a);
      a += 1;
    }
    while (b > a && b % LEVEL_FANOUT !== 0) {
      b -= 1;
      take(mins ? mins[b] : b, maxs ? maxs[b] : b);
    }
    a /= LEVEL_FANOUT;
    b /= LEVEL_FANOUT;
    level += 1;
  }
  return [lo, hi];
}

/* signalSeries over index positions [lo, hi) (hi > lo): the scan's result,
 * bucket for bucket, without touching samples outside the window. */
function indexedSeries(
  col: SignalColumn,
  index: SeriesIndex,
  lo: number,
  hi: number,
  maxPointsOption: number | undefined,
): { t: number[]; v: (number | string)[]; unit: string | null; downsampled: boolean } {
  const length = hi - lo;
  const maxPoints = Math.max(2, maxPointsOption ?? 4_000);
  const downsampled = length > maxPoints;
  let rows: number[];
  if (!downsampled) {
    rows = Array.from(index.sample.subarray(lo, hi));
  } else {
    const bucketCount = Math.max(1, Math.floor(maxPoints / 2));
    const bucketSize = Math.ceil(length / bucketCount);
    const out: number[] = [];
    for (let start = lo; start < hi; start += bucketSize) {
      const [pMin, pMax] = rangeExtrema(index, start, Math.min(hi, start + bucketSize));
      const min = index.sample[pMin];
      const max = index.sample[pMax];
      const first = col.t[min] <= col.t[max] ? min : max;
      const second = first === min ? max : min;
      if (!out.length || out[out.length - 1] !== first) out.push(first);
      if (out[out.length - 1] !== second) out.push(second);
    }
    rows = out.slice(0, maxPoints).sort((a, b) => col.t[a] - col.t[b]);
  }
  return {
    t: rows.map((k) => col.t[k]),
    v: rows.map((k) => col.v[k]),
    unit: unitOf(col, rows[0]),
    downsampled,
  };
}

/* First position in [lo, hi) with t[p] >= value (t non-decreasing). */
function lowerBoundTime(t: Float64Array, value: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (t[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/* First position in [lo, hi) with t[p] > value (t non-decreasing). */
function upperBoundTime(t: Float64Array, value: number, lo: number, hi: number): number {
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (t[mid] <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function comparableBound(value: number | undefined): boolean {
  return value === undefined || !Number.isNaN(Number(value));
}
