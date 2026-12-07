import { AscScanner, forEachTextLine, ImportCancelledError, parseAscText, type AscItem } from "./asc.ts";
import { parseTrcLine, parseTrcText, type TrcItem } from "./trc.ts";
import { DbcCatalog } from "./dbc.ts";
import { Decoder } from "./decode.ts";
import { LocalTraceStore } from "./store.ts";
import type { ImportProgress, NonDataEvent, RawCanFrame } from "./types.ts";

export class LocalPwaBackend {
  store = new LocalTraceStore();
  catalog = new DbcCatalog();
  lastJob: ImportProgress = { phase: "idle", progress: 0, cancellable: false };
  ambiguousIds: Record<number, string[]> = {};
  resolution: Record<number, string> = {};
  traceName: string | null = null;
  dbcNames: string[] = [];

  async importText(traceText: string, dbcs: { name: string; text: string }[], resolution: Record<number, string> = {}, traceName = ""): Promise<Record<string, unknown>> {
    const conflicts = this.prepareImport(dbcs, resolution);
    if (conflicts) return conflicts;

    this.lastJob = { phase: "indexing", progress: 0.2, cancellable: true };
    const parsed = isTrc(traceName, traceText) ? parseTrcText(traceText) : parseAscText(traceText);
    const items: Array<AscItem | TrcItem> = [];
    for (const frame of parsed.frames) items.push({ kind: "frame", frame });
    for (const event of parsed.events) items.push({ kind: "event", event });
    this.ingestItems(items, this.decoder(resolution));
    return this.completeImport();
  }

  /* Import a trace straight from a File/Blob, chunk by chunk.
   *
   * Same result as `importText` on the file's text, but the trace is never
   * held as one string (no maximum-string-length ceiling), progress is
   * reported per chunk and per decode slice, and `shouldCancel` is honoured
   * between chunks and decode slices. Run in a worker (engine-worker.ts) the
   * page's main thread does none of this work. A cancelled or failed import
   * leaves the engine empty: the previous trace is purged before reading so
   * two traces are never held at once. */
  async importFile(
    file: Blob,
    dbcs: { name: string; text: string }[],
    resolution: Record<number, string> = {},
    traceName = "",
    control: ImportControl = {},
  ): Promise<Record<string, unknown>> {
    const report = (job: ImportProgress) => {
      this.lastJob = job;
      control.onProgress?.(job);
    };
    const shouldCancel = control.shouldCancel ?? (() => false);
    const sizeRejection = localTraceSizeRejection(file.size);
    if (sizeRejection) throw new Error(sizeRejection);
    const conflicts = this.prepareImport(dbcs, resolution);
    if (conflicts) {
      control.onProgress?.(this.lastJob);
      return conflicts;
    }
    try {
      const head = await file.slice(0, 64 * 1024).text();
      const trc = isTrc(traceName, head);
      const scanner = new AscScanner();
      // Frames first, then events, as importText builds them: the stable
      // timestamp sort then breaks frame/event ties the same way.
      const frameItems: Array<AscItem | TrcItem> = [];
      const eventItems: Array<AscItem | TrcItem> = [];
      const totalMb = formatMb(file.size);
      report({ phase: "indexing", progress: 0.05, cancellable: true, detail: `Reading trace 0% (0 / ${totalMb} MiB)` });
      await forEachTextLine(file, (line) => {
        const item = trc ? parseTrcLine(line) : scanner.feed(line);
        if (!item) return;
        if (item.kind === "frame") frameItems.push(item);
        else eventItems.push(item);
      }, {
        shouldCancel,
        chunkSize: control.chunkSize,
        onProgress: (read, total) => {
          const fraction = total ? read / total : 1;
          report({
            phase: "indexing",
            progress: Math.min(0.6, 0.05 + 0.55 * fraction),
            cancellable: true,
            detail: `Reading trace ${Math.round(fraction * 100)}% (${formatMb(read)} / ${totalMb} MiB)`,
          });
        },
      });
      for (const item of eventItems) frameItems.push(item);
      eventItems.length = 0;
      await this.ingestItemsAsync(frameItems, this.decoder(resolution), report, shouldCancel);
      if (shouldCancel()) throw new ImportCancelledError();
      const result = this.completeImport();
      control.onProgress?.(this.lastJob);
      return result;
    } catch (error) {
      this.purgeTrace();
      if (error instanceof ImportCancelledError) {
        report({ phase: "cancelled", progress: 1, cancellable: false, detail: "Import cancelled; no trace is loaded." });
        throw new ImportCancelledError("Import cancelled; no trace is loaded.");
      }
      report({ phase: "failed", progress: 1, cancellable: false, detail: error instanceof Error ? error.message : String(error) });
      throw error;
    }
  }

  private prepareImport(dbcs: { name: string; text: string }[], resolution: Record<number, string>): Record<string, unknown> | null {
    this.purge();
    this.lastJob = { phase: "loading_dbc", progress: 0.05, cancellable: true };
    this.dbcNames = dbcs.map((dbc) => dbc.name);
    for (const dbc of dbcs) this.catalog.loadText(dbc.text, dbc.name);
    this.ambiguousIds = this.catalog.findAmbiguousIds();
    this.resolution = resolution;
    const unresolved = Object.keys(this.ambiguousIds)
      .map(Number)
      .filter((id) => resolution[id] === undefined);
    if (!unresolved.length) return null;
    this.lastJob = { phase: "awaiting_resolution", progress: 0.95, cancellable: false };
    return { needs_resolution: true, conflicts: this.conflictPayload() };
  }

  private decoder(resolution: Record<number, string>): Decoder {
    return new Decoder(this.catalog.messageIndex(resolution), new Set(Object.keys(this.ambiguousIds).map(Number)));
  }

  private completeImport(): Record<string, unknown> {
    this.lastJob = { phase: "complete", progress: 1, cancellable: false };
    return {
      needs_resolution: false,
      summary: this.store.summary(),
      ambiguous_ids: this.hexKeyedAmbiguousIds(),
      resolution: this.hexKeyedResolution(),
    };
  }

  status(): Record<string, unknown> {
    const summary = this.store.summary();
    return {
      loaded: Number(summary.frames) > 0,
      summary,
      ambiguous_ids: this.hexKeyedAmbiguousIds(),
      resolution: this.hexKeyedResolution(),
      event_types: summary.event_types,
    };
  }

  signals(): Record<string, unknown> {
    const present = this.store.presentSignalKeys();
    const presentIds = this.store.presentArbitrationIds();
    // Match the server contract used by the explorer: preserve the import
    // order so every loaded DBC has its own independently collapsible group.
    const databases = [...new Set(this.dbcNames)];
    return {
      databases,
      active_database: databases[0] ?? null,
      signals: this.catalog.signals().map((signal) => ({
        ...signal,
        id_hex: idHex(signal.arbitration_id, signal.is_extended_id),
        present: present.has(`${signal.message_name}\u0000${signal.signal_name}\u0000${signal.arbitration_id}`)
          || presentIds.has(signal.arbitration_id),
      })),
    };
  }

  trace(params: {
    offset?: number;
    cursor?: string;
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
  } = {}): Record<string, unknown> {
    const limit = params.limit ?? 200;
    const offset = cursorToOffset(params.cursor) ?? params.offset ?? 0;
    const result = this.store.traceRows({ ...params, offset, limit });
    const prevOffset = Math.max(0, offset - limit);
    const nextOffset = offset + result.rows.length;
    return {
      ...result,
      start_index: offset,
      next_cursor: nextOffset < result.total ? String(nextOffset) : null,
      prev_cursor: offset > 0 ? String(prevOffset) : null,
    };
  }

  traceLocate(at: number, params: Parameters<LocalPwaBackend["trace"]>[0] = {}): Record<string, unknown> {
    const loc = this.store.locateRow(at, params);
    return { ...loc, cursor: loc.index === null ? null : String(loc.index) };
  }

  series(message: string, signal: string, params: { start?: number; end?: number; maxPoints?: number } = {}): Record<string, unknown> {
    return this.store.signalSeries(message, signal, params);
  }

  cursor(message: string, signal: string, at: number): Record<string, unknown> | null {
    return this.store.nearestSample(message, signal, at);
  }

  cursors(signals: Array<{ message: string; signal: string }>, a?: number | null, b?: number | null): Record<string, unknown> {
    const values = (at: number | null | undefined) => {
      if (at === null || at === undefined) return {};
      return Object.fromEntries(signals.map(({ message, signal }) => [
        `${message}.${signal}`,
        this.cursor(message, signal, at),
      ]));
    };
    return { a: values(a), b: values(b) };
  }

  frameSignals(at: number, id: number): Record<string, unknown> {
    return { signals: this.store.frameSignals(at, id) };
  }

  signalStats(message: string, signal: string, start?: number, end?: number): Record<string, unknown> {
    return this.store.signalStats(message, signal, start, end);
  }

  signalIntegral(message: string, signal: string, a: number, b: number): Record<string, unknown> {
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error("Cursor bounds must be finite numbers.");
    return this.store.signalIntegral(message, signal, a, b);
  }

  report(): Record<string, unknown> {
    const summary = this.store.summary();
    if (Number(summary.frames) === 0 && Number(summary.events) === 0) {
      throw new Error("No trace loaded.");
    }
    const start = summary.start_s as number | null;
    const end = summary.end_s as number | null;
    const status = summary.decode_status as Record<string, number>;
    const eventCounts = this.store.eventTypeCounts();
    return {
      trace_path: this.traceName ?? "browser-local trace",
      dbc_paths: this.dbcNames,
      dbcs_used: this.store.dbcsUsed(),
      start_s: start,
      end_s: end,
      duration_s: start === null || end === null ? null : end - start,
      frames: summary.frames,
      events: summary.events,
      decoded_frames: summary.decoded_frames,
      unique_ids: summary.unique_ids,
      decode_status: status,
      anomalies: {
        unknown_id: status.unknown_id ?? 0,
        ambiguous_id: status.ambiguous_id ?? 0,
        decode_error: status.decode_error ?? 0,
        asc_events: eventCounts,
      },
    };
  }

  exportCsv(
    signals: Array<{ message: string; signal: string }>,
    options: { start?: number; end?: number; format?: string } = {},
  ): string {
    if (!signals.length) throw new Error("Select at least one signal to export.");
    if (options.format === "parquet") {
      throw new Error("Parquet export is deferred in the static browser PWA because it needs a browser-side Parquet/WASM writer.");
    }
    const rows = this.store.exportRows(signals, options.start, options.end);
    if (options.format === "csv_wide") return wideCsv(rows, signals);
    return longCsv(rows);
  }

  importJob(): ImportProgress {
    return this.lastJob;
  }

  /** Drop the loaded trace but keep the DBC catalog and the last job state. */
  purgeTrace(): void {
    this.store.clear();
  }

  purge(): void {
    this.store.clear();
    this.catalog = new DbcCatalog();
    this.ambiguousIds = {};
    this.resolution = {};
    this.traceName = null;
    this.dbcNames = [];
    this.lastJob = { phase: "idle", progress: 0, cancellable: false };
  }

  private ingestItems(items: Array<AscItem | TrcItem>, decoder: Decoder): void {
    let frameSeq = 0;
    let eventSeq = 0;
    const frames: RawCanFrame[] = [];
    const events: NonDataEvent[] = [];
    for (const item of items.sort((a, b) => timestamp(a) - timestamp(b))) {
      if (item.kind === "frame") {
        const decoded = decoder.decodeFrame({ ...item.frame, seq: frameSeq });
        frames.push(decoded.frame);
        this.store.ingestSamples(decoded.samples);
        frameSeq += 1;
      } else {
        events.push({ ...item.event, seq: eventSeq });
        eventSeq += 1;
      }
    }
    this.store.ingestFrames(frames);
    this.store.ingestEvents(events);
  }

  /* ingestItems in slices: between slices it reports decode progress, yields
   * to the event loop (so a cancel message can arrive) and checks the cancel
   * flag. Same frame order, sequence numbers and store calls as ingestItems. */
  private async ingestItemsAsync(
    items: Array<AscItem | TrcItem>,
    decoder: Decoder,
    report: (job: ImportProgress) => void,
    shouldCancel: () => boolean,
  ): Promise<void> {
    report({ phase: "decoding", progress: 0.6, cancellable: true, detail: "Sorting frames" });
    await yieldToEventLoop();
    if (shouldCancel()) throw new ImportCancelledError();
    items.sort((a, b) => timestamp(a) - timestamp(b));
    let frameSeq = 0;
    let eventSeq = 0;
    const frames: RawCanFrame[] = [];
    const events: NonDataEvent[] = [];
    const total = items.length;
    let sliceStart = now();
    for (let index = 0; index < total; index += 1) {
      const item = items[index];
      if (item.kind === "frame") {
        const decoded = decoder.decodeFrame({ ...item.frame, seq: frameSeq });
        frames.push(decoded.frame);
        this.store.ingestSamples(decoded.samples);
        frameSeq += 1;
      } else {
        events.push({ ...item.event, seq: eventSeq });
        eventSeq += 1;
      }
      if ((index & 4095) === 4095 && now() - sliceStart > 50) {
        const fraction = (index + 1) / total;
        report({
          phase: "decoding",
          progress: Math.min(0.95, 0.6 + 0.35 * fraction),
          cancellable: true,
          detail: `Decoding frames ${Math.round(fraction * 100)}%`,
        });
        await yieldToEventLoop();
        if (shouldCancel()) throw new ImportCancelledError();
        sliceStart = now();
      }
    }
    items.length = 0;
    report({ phase: "decoding", progress: 0.96, cancellable: true, detail: "Indexing trace rows" });
    await yieldToEventLoop();
    if (shouldCancel()) throw new ImportCancelledError();
    this.store.ingestFrames(frames);
    this.store.ingestEvents(events);
  }

  private conflictPayload(): Array<{ id_hex: string; options: Array<{ database: string; message: string }> }> {
    return Object.entries(this.ambiguousIds).map(([id, choices]) => ({
      id_hex: idHex(Number(id), false),
      options: choices.map((choice) => {
        const [database, message] = choice.split(":");
        return { database: choice, message: message || database };
      }),
    }));
  }

  private hexKeyedAmbiguousIds(): Record<string, string[]> {
    return Object.fromEntries(Object.entries(this.ambiguousIds).map(([id, choices]) => [idHex(Number(id), false), choices]));
  }

  private hexKeyedResolution(): Record<string, string> {
    return Object.fromEntries(Object.entries(this.resolution).map(([id, choice]) => [idHex(Number(id), false), choice]));
  }
}

/* Trace formats the browser-local engine can read.
 *
 * The engine parses text: it reads a whole trace into a JS string and holds
 * every frame in memory, with no DuckDB to spill to. Vector BLF is a zlib
 * container, so importing one locally would mean shipping a binary reader in
 * the static bundle *and* holding the decompressed object stream in memory on
 * top of the frames it produces. That is the constraint that settles it -- the
 * static PWA does not import BLF, and says so before the file is read rather
 * than failing somewhere inside the parser. Server-backed CanTraceDiag imports
 * BLF; see spikes/pwa-local-engine/blf-capability-decision-2026-08-28.md.
 */
export const LOCAL_TRACE_SUFFIXES = [".asc", ".trc"] as const;

/** Why this trace cannot be imported locally, or null when it can be. */
export function localTraceRejection(name: string): string | null {
  const lowered = name.toLowerCase();
  if (LOCAL_TRACE_SUFFIXES.some((suffix) => lowered.endsWith(suffix))) return null;
  if (lowered.endsWith(".blf")) {
    return "Binary BLF traces are not supported in the browser app. Open this recording with the CanTraceDiag server, which imports BLF.";
  }
  if (lowered.endsWith(".mf4")) {
    // Same constraint as BLF, plus MDF4 recovery of unfinalized recordings
    // needs a disposable on-disk copy the browser engine does not have.
    return "MF4 recordings are not supported in the browser app. Open this recording with the CanTraceDiag server (server mode), which imports MF4 and can save it as ASC.";
  }
  return `Unsupported trace format: choose an ${LOCAL_TRACE_SUFFIXES.join(" or ")} file.`;
}

/* Largest trace the browser engine accepts, in bytes (inclusive).
 *
 * The engine holds every frame and every decoded sample in the tab's memory.
 * The supported size is 200 MB of ASC (owner decision 2026-12-07). Measured
 * with the worker engine (docs/perf-audit-2026-12.md, "Fixes applied"): peak
 * renderer RSS 3.1 GB at 200 MiB and 4.2 GB at 300 MiB, while a 500 MiB trace
 * crashed the renderer out of memory at 4.8 GB. 256 MiB keeps about 1 GB of
 * that margin. Larger files are refused before any read rather than failing
 * late or importing nothing. */
export const MAX_LOCAL_TRACE_BYTES = 256 * 1024 * 1024;

/** Why a trace of this size cannot be imported locally, or null when it can be. */
export function localTraceSizeRejection(size: number): string | null {
  if (size <= MAX_LOCAL_TRACE_BYTES) return null;
  return `This trace is ${formatMb(size)} MiB. The browser app opens traces up to `
    + `${formatMb(MAX_LOCAL_TRACE_BYTES)} MiB. Open it with the CanTraceDiag server `
    + "(server mode), which imports ASC traces up to 1 GiB.";
}

export type ImportControl = {
  onProgress?: (job: ImportProgress) => void;
  shouldCancel?: () => boolean;
  /** Bytes per read; tests use small chunks to cross line boundaries. */
  chunkSize?: number;
};

function formatMb(bytes: number): string {
  return String(Math.round(bytes / (1024 * 1024)));
}

function now(): number {
  return globalThis.performance?.now() ?? Date.now();
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function timestamp(item: AscItem | TrcItem): number {
  return item.kind === "frame" ? item.frame.timestamp_s : item.event.timestamp_s;
}

function isTrc(name: string, text: string): boolean {
  return name.toLowerCase().endsWith(".trc") || /^\s*;\$FILEVERSION=1\.1\b/m.test(text);
}

function idHex(id: number, extended: boolean): string {
  return extended ? id.toString(16).toUpperCase().padStart(8, "0") : id.toString(16).toUpperCase().padStart(3, "0");
}

function cursorToOffset(cursor: string | undefined): number | undefined {
  if (!cursor) return undefined;
  const parsed = Number(cursor);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function longCsv(rows: Array<{ timestamp_s: number; message: string; signal: string; value: number | string; unit: string | null }>): string {
  const lines = [["timestamp_s", "message", "signal", "value", "unit"].join(",")];
  for (const row of rows) {
    lines.push([row.timestamp_s, row.message, row.signal, row.value, row.unit ?? ""].map(csvCell).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function wideCsv(
  rows: Array<{ timestamp_s: number; message: string; signal: string; value: number | string }>,
  signals: Array<{ message: string; signal: string }>,
): string {
  const labels = signals.map((signal) => `${signal.message}.${signal.signal}`);
  const lines = [["timestamp_s", ...labels].map(csvCell).join(",")];
  let currentTs: number | null = null;
  let current = new Map<string, number | string>();
  const flush = () => {
    if (currentTs === null) return;
    lines.push([currentTs, ...labels.map((label) => current.get(label) ?? "")].map(csvCell).join(","));
  };
  for (const row of rows) {
    if (currentTs !== null && row.timestamp_s !== currentTs) {
      flush();
      current = new Map();
    }
    currentTs = row.timestamp_s;
    current.set(`${row.message}.${row.signal}`, row.value);
  }
  flush();
  return `${lines.join("\n")}\n`;
}
