import { integrate, type IntegralPoint, type IntegralResult } from "./integral.ts";
import type { DecodedSignalSample, NonDataEvent, RawCanFrame, TraceRow } from "./types.ts";

export class LocalTraceStore {
  private frameSeq: number[] = [];
  private frameTs: number[] = [];
  private frameChannel: string[] = [];
  private frameId: number[] = [];
  private frameIdHex: string[] = [];
  private frameExt: boolean[] = [];
  private frameDlc: number[] = [];
  private frameData: Uint8Array[] = [];
  private frameDataHex: (string | null)[] = [];
  private frameDirection: string[] = [];
  private frameRemote: boolean[] = [];
  private frameMessage: (string | null)[] = [];
  private frameStatus: RawCanFrame["decode_status"][] = [];
  private frameDbc: (string | null)[] = [];
  private events: NonDataEvent[] = [];
  private samples: DecodedSignalSample[] = [];
  // Built incrementally at ingest so /api/signals never rescans the samples:
  // message -> signal -> arbitration ids seen with that signal.
  private present = new Map<string, Map<string, Set<number>>>();
  private presentIds = new Set<number>();
  // Time-ordered index over frames then events (k < frames: frame k, else
  // event k - frames), built once on the first trace query after ingest.
  private rowOrder: Uint32Array | null = null;
  private rowOrderTs: Float64Array | null = null;
  private rowOrderFinite = true;

  clear(): void {
    this.frameSeq = [];
    this.frameTs = [];
    this.frameChannel = [];
    this.frameId = [];
    this.frameIdHex = [];
    this.frameExt = [];
    this.frameDlc = [];
    this.frameData = [];
    this.frameDataHex = [];
    this.frameDirection = [];
    this.frameRemote = [];
    this.frameMessage = [];
    this.frameStatus = [];
    this.frameDbc = [];
    this.events = [];
    this.samples = [];
    this.present = new Map();
    this.presentIds = new Set();
    this.invalidateRowOrder();
  }

  ingestFrames(frames: RawCanFrame[]): void {
    for (const frame of frames) {
      this.frameSeq.push(frame.seq);
      this.frameTs.push(frame.timestamp_s);
      this.frameChannel.push(frame.channel);
      this.frameId.push(frame.arbitration_id);
      this.frameIdHex.push(frame.id_hex);
      this.frameExt.push(frame.is_extended_id);
      this.frameDlc.push(frame.dlc);
      this.frameData.push(frame.data);
      this.frameDataHex.push(frame.data_hex);
      this.frameDirection.push(frame.direction);
      this.frameRemote.push(frame.is_remote);
      this.frameMessage.push(frame.message_name);
      this.frameStatus.push(frame.decode_status);
      this.frameDbc.push(frame.dbc_source);
    }
    this.invalidateRowOrder();
  }

  ingestEvents(events: NonDataEvent[]): void {
    for (const event of events) this.events.push(event);
    this.invalidateRowOrder();
  }

  ingestSamples(samples: DecodedSignalSample[]): void {
    let lastMessage: string | null = null;
    let bySignal: Map<string, Set<number>> | undefined;
    for (const sample of samples) {
      this.samples.push(sample);
      this.presentIds.add(sample.arbitration_id);
      if (sample.message_name !== lastMessage || !bySignal) {
        lastMessage = sample.message_name;
        bySignal = this.present.get(lastMessage);
        if (!bySignal) this.present.set(lastMessage, (bySignal = new Map()));
      }
      let ids = bySignal.get(sample.signal_name);
      if (!ids) bySignal.set(sample.signal_name, (ids = new Set()));
      ids.add(sample.arbitration_id);
    }
  }

  summary(): Record<string, number | null | Record<string, number> | string[]> {
    const bounds = this.timeBounds();
    return {
      frames: this.frameTs.length,
      events: this.events.length,
      decoded_frames: this.frameStatus.filter((status) => status === "ok").length,
      unique_ids: new Set(this.frameId).size,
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
    const frameBounds = finiteBounds(this.frameTs);
    const eventBounds = finiteBounds(this.events.map((event) => event.timestamp_s));
    if (!frameBounds && !eventBounds) return { start_s: null, end_s: null };
    if (!frameBounds) return { start_s: eventBounds!.min, end_s: eventBounds!.max };
    if (!eventBounds) return { start_s: frameBounds.min, end_s: frameBounds.max };
    return {
      start_s: Math.min(frameBounds.min, eventBounds.min),
      end_s: Math.max(frameBounds.max, eventBounds.max),
    };
  }

  frameAt(timestamp_s: number, arbitration_id: number): RawCanFrame | null {
    const idx = this.frameTs.findIndex((ts, i) => ts === timestamp_s && this.frameId[i] === arbitration_id);
    return idx >= 0 ? this.frame(idx) : null;
  }

  nearestFrameForSignal(arbitration_id: number, at: number): RawCanFrame | null {
    let best: { idx: number; dist: number } | null = null;
    for (let i = 0; i < this.frameTs.length; i += 1) {
      if (this.frameId[i] !== arbitration_id) continue;
      const dist = Math.abs(this.frameTs[i] - at);
      if (!best || dist < best.dist) best = { idx: i, dist };
    }
    return best ? this.frame(best.idx) : null;
  }

  framesForSignal(arbitration_id: number, start?: number, end?: number): RawCanFrame[] {
    const out: RawCanFrame[] = [];
    for (let i = 0; i < this.frameTs.length; i += 1) {
      if (this.frameId[i] !== arbitration_id) continue;
      if (start !== undefined && this.frameTs[i] < start) continue;
      if (end !== undefined && this.frameTs[i] > end) continue;
      out.push(this.frame(i));
    }
    return out;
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
    let rows = this.samples
      .filter((sample) => sample.message_name === message && sample.signal_name === signal)
      .sort((a, b) => a.timestamp_s - b.timestamp_s);
    if (options.start !== undefined) rows = rows.filter((sample) => sample.timestamp_s >= options.start!);
    if (options.end !== undefined) rows = rows.filter((sample) => sample.timestamp_s <= options.end!);
    const numericRows = rows.filter((sample) => typeof sample.value === "number" && Number.isFinite(sample.value));
    if (numericRows.length) rows = numericRows;
    const maxPoints = Math.max(2, options.maxPoints ?? 4_000);
    const downsampled = rows.length > maxPoints;
    if (downsampled) {
      rows = minMaxDownsample(rows, maxPoints);
    }
    return {
      t: rows.map((sample) => sample.timestamp_s),
      v: rows.map((sample) => sample.value),
      unit: rows[0]?.unit ?? null,
      downsampled,
    };
  }

  nearestSample(message: string, signal: string, at: number): { timestamp_s: number; value: number | string; unit: string | null } | null {
    const rows = this.samples.filter((sample) => sample.message_name === message && sample.signal_name === signal);
    let best: DecodedSignalSample | null = null;
    for (const sample of rows) {
      if (!best || Math.abs(sample.timestamp_s - at) < Math.abs(best.timestamp_s - at)) best = sample;
    }
    return best ? { timestamp_s: best.timestamp_s, value: best.value, unit: best.unit } : null;
  }

  frameSignals(timestamp_s: number, arbitration_id: number): DecodedSignalSample[] {
    return this.samples.filter((sample) => sample.timestamp_s === timestamp_s && sample.arbitration_id === arbitration_id);
  }

  signalStats(message: string, signal: string, start?: number, end?: number): Record<string, unknown> {
    const rows = this.signalSamples(message, signal, start, end);
    const unit = rows.find((sample) => sample.unit)?.unit ?? null;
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
    const numeric = rows
      .map((sample) => sample.value)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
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
    for (const sample of rows) {
      const key = String(sample.value);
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
    const rows = this.samples
      .filter((sample) => sample.message_name === message && sample.signal_name === signal && Number.isFinite(sample.timestamp_s))
      .sort((x, y) => x.timestamp_s - y.timestamp_s);
    let beforeTs = -Infinity;
    let afterTs = Infinity;
    for (const sample of rows) {
      if (sample.timestamp_s < lo && sample.timestamp_s > beforeTs) beforeTs = sample.timestamp_s;
      if (sample.timestamp_s > hi && sample.timestamp_s < afterTs) afterTs = sample.timestamp_s;
    }
    const points: IntegralPoint[] = rows
      .filter((sample) => (sample.timestamp_s >= lo && sample.timestamp_s <= hi)
        || sample.timestamp_s === beforeTs || sample.timestamp_s === afterTs)
      .map((sample) => [sample.timestamp_s, sample.value]);
    const unit = rows.find((sample) => sample.unit)?.unit ?? null;
    return { message_name: message, signal_name: signal, ...integrate(points, a, b, unit) };
  }

  exportRows(
    pairs: Array<{ message: string; signal: string }>,
    start?: number,
    end?: number,
  ): Array<{ timestamp_s: number; message: string; signal: string; value: number | string; unit: string | null }> {
    const wanted = new Set(pairs.map((pair) => `${pair.message}\u0000${pair.signal}`));
    return this.samples
      .filter((sample) => wanted.has(`${sample.message_name}\u0000${sample.signal_name}`))
      .filter((sample) => start === undefined || sample.timestamp_s >= start)
      .filter((sample) => end === undefined || sample.timestamp_s <= end)
      .sort((a, b) => a.timestamp_s - b.timestamp_s || a.message_name.localeCompare(b.message_name) || a.signal_name.localeCompare(b.signal_name))
      .map((sample) => ({
        timestamp_s: sample.timestamp_s,
        message: sample.message_name,
        signal: sample.signal_name,
        value: sample.value,
        unit: sample.unit,
      }));
  }

  dbcsUsed(): Array<{ source: string; frames: number }> {
    const counts = new Map<string, number>();
    for (const source of this.frameDbc) {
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

  private signalSamples(message: string, signal: string, start?: number, end?: number): DecodedSignalSample[] {
    return this.samples
      .filter((sample) => sample.message_name === message && sample.signal_name === signal)
      .filter((sample) => start === undefined || sample.timestamp_s >= start)
      .filter((sample) => end === undefined || sample.timestamp_s <= end)
      .sort((a, b) => a.timestamp_s - b.timestamp_s);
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
    const nFrames = this.frameTs.length;
    const nEvents = this.events.length;
    if (!this.rowOrder || !this.rowOrderTs) {
      const n = nFrames + nEvents;
      const ts = new Float64Array(n);
      for (let i = 0; i < nFrames; i += 1) ts[i] = this.frameTs[i];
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
    const nFrames = this.frameTs.length;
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
    const normalizedIds = new Map<string, string>();
    let pos = 0;
    for (let p = lo; p < hi; p += 1) {
      const k = order[p];
      const t = ts[k];
      if (start !== undefined && t < start) continue;
      if (end !== undefined && t > end) continue;
      if (k < nFrames) {
        if (!includeFrames) continue;
        if (frameFilter) {
          if (signalIds && !signalIds.has(this.frameId[k])) continue;
          if (wantedId) {
            const hex = this.frameIdHex[k];
            let norm = normalizedIds.get(hex);
            if (norm === undefined) normalizedIds.set(hex, (norm = normalizeHex(hex)));
            if (!norm.includes(wantedId)) continue;
          }
          if (wantedMessage && !(this.frameMessage[k] ?? "").toLowerCase().includes(wantedMessage)) continue;
          if (wantedDirection && this.frameDirection[k].toLowerCase() !== wantedDirection) continue;
          if (wantedStatus && this.frameStatus[k].toLowerCase() !== wantedStatus) continue;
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
    const nFrames = this.frameTs.length;
    if (k < nFrames) {
      return {
        timestamp_s: this.frameTs[k],
        kind: "frame",
        channel: this.frameChannel[k],
        id_hex: this.frameIdHex[k],
        name: this.frameMessage[k],
        direction: this.frameDirection[k],
        dlc: this.frameDlc[k],
        data_hex: this.frameDataHex[k],
        decode_status: this.frameStatus[k],
        dbc_source: this.frameDbc[k],
        event_type: null,
        detail: null,
      };
    }
    const event = this.events[k - nFrames];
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
    return {
      seq: this.frameSeq[i],
      timestamp_s: this.frameTs[i],
      channel: this.frameChannel[i],
      arbitration_id: this.frameId[i],
      id_hex: this.frameIdHex[i],
      is_extended_id: this.frameExt[i],
      dlc: this.frameDlc[i],
      data: this.frameData[i],
      data_hex: this.frameDataHex[i],
      direction: this.frameDirection[i],
      is_remote: this.frameRemote[i],
      message_name: this.frameMessage[i],
      decode_status: this.frameStatus[i],
      dbc_source: this.frameDbc[i],
    };
  }

  private decodeStatusCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const status of this.frameStatus) counts[status] = (counts[status] ?? 0) + 1;
    return counts;
  }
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

function finiteBounds(values: number[]): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return min === Infinity ? null : { min, max };
}

function minMaxDownsample(rows: DecodedSignalSample[], maxPoints: number): DecodedSignalSample[] {
  const bucketCount = Math.max(1, Math.floor(maxPoints / 2));
  const bucketSize = Math.ceil(rows.length / bucketCount);
  const out: DecodedSignalSample[] = [];
  for (let start = 0; start < rows.length; start += bucketSize) {
    const bucket = rows.slice(start, start + bucketSize);
    let min = bucket[0];
    let max = bucket[0];
    for (const sample of bucket) {
      if ((sample.value as number) < (min.value as number)) min = sample;
      if ((sample.value as number) > (max.value as number)) max = sample;
    }
    const pair = min.timestamp_s <= max.timestamp_s ? [min, max] : [max, min];
    for (const sample of pair) {
      if (!out.length || out[out.length - 1] !== sample) out.push(sample);
    }
  }
  return out.slice(0, maxPoints).sort((a, b) => a.timestamp_s - b.timestamp_s);
}
