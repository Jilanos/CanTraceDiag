import type { FrameTable } from "./frames.ts";
import type { NonDataEvent, RawCanFrame } from "./types.ts";

const TIMESTAMP = /^\s*(\d+(?:\.\d+)?)\s+(.*)$/;

export type AscItem = { kind: "frame"; frame: Omit<RawCanFrame, "seq"> }
  | { kind: "event"; event: Omit<NonDataEvent, "seq"> };

export type AscParseResult = {
  base: "hex" | "dec";
  frames: RawCanFrame[];
  events: NonDataEvent[];
};

export class AscScanner {
  base: "hex" | "dec" = "hex";
  parsedLines = 0;

  feed(rawLine: string): AscItem | null {
    const stripped = rawLine.trim();
    if (!stripped) return null;

    const lowered = stripped.toLowerCase();
    if (lowered.startsWith("base")) {
      this.base = lowered.includes("dec") ? "dec" : "hex";
      return null;
    }
    if (isHeader(stripped)) return null;

    const match = TIMESTAMP.exec(rawLine.replace(/\n$/, ""));
    if (!match) return null;
    this.parsedLines += 1;

    const timestamp = Number(match[1]);
    const rest = match[2].trim();
    return parseBody(timestamp, rest, this.base);
  }

  /* `feed` for an import that stores frames in a FrameTable: every frame
   * line is pushed into `frames` and only events are returned. A plain data
   * frame line takes `pushDataLine`, which reads it by character codes and
   * allocates nothing but the timestamp text; any other line, or a data
   * line the fast path does not accept, goes through `feed` unchanged. */
  feedFrames(rawLine: string, frames: FrameTable): Omit<NonDataEvent, "seq"> | null {
    if (pushDataLine(rawLine, this.base === "hex" ? 16 : 10, frames)) {
      this.parsedLines += 1;
      return null;
    }
    const item = this.feed(rawLine);
    if (!item) return null;
    if (item.kind === "frame") {
      frames.push(item.frame);
      return null;
    }
    return item.event;
  }
}

const SCRATCH_BYTES = new Uint8Array(64);
const ONE_CHAR = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));

/* Hex digit value of a character code, or -1. */
function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  const lower = code | 32;
  if (lower >= 97 && lower <= 102) return lower - 87;
  return -1;
}

/* Fast path for the common ASC data line
 *   `<ts> <channel> <id>[x] Rx|Tx d|r <dlc> <byte>... [anything]`
 * Returns true after pushing the frame. Returns false, having pushed
 * nothing, as soon as the line leaves that shape, so the caller parses it
 * with the general `feed` path. The accepted subset is chosen so that `feed`
 * would give the same frame: ASCII only, tokens separated by spaces or tabs,
 * a decimal channel (so not an ErrorFrame, Status or CANFD line), an id of at
 * most 8 hex (10 decimal) digits, DLC 0..64, every payload byte read by
 * `feed` valid and <= 255, and no character the timestamp regex rejects
 * (CR, U+2028, U+2029) anywhere in the line. */
function pushDataLine(line: string, base: number, frames: FrameTable): boolean {
  const n = line.length;
  let i = 0;
  let c = 0;
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  // Timestamp: digits, optionally a dot and digits.
  const tsStart = i;
  while (i < n && (c = line.charCodeAt(i)) >= 48 && c <= 57) i += 1;
  if (i === tsStart || i === n) return false;
  if (c === 46) {
    i += 1;
    const fracStart = i;
    while (i < n && (c = line.charCodeAt(i)) >= 48 && c <= 57) i += 1;
    if (i === fracStart || i === n) return false;
  }
  if (c !== 32 && c !== 9) return false;
  const tsEnd = i;

  // Channel: decimal digits.
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  const channelStart = i;
  while (i < n && (c = line.charCodeAt(i)) >= 48 && c <= 57) i += 1;
  if (i === channelStart || i === n || (c !== 32 && c !== 9)) return false;
  const channelEnd = i;

  // Arbitration id: digits of the trace base, then an optional x suffix.
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  const idStart = i;
  let id = 0;
  while (i < n) {
    c = line.charCodeAt(i);
    const digit = base === 16 ? hexValue(c) : (c >= 48 && c <= 57 ? c - 48 : -1);
    if (digit < 0) break;
    id = id * base + digit;
    i += 1;
  }
  const idDigits = i - idStart;
  if (idDigits === 0 || idDigits > (base === 16 ? 8 : 10) || i === n) return false;
  let extended = false;
  if (c === 120 || c === 88) {
    extended = true;
    i += 1;
    if (i === n) return false;
    c = line.charCodeAt(i);
  }
  if (c !== 32 && c !== 9) return false;

  // Direction: Rx or Tx.
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  if (i + 2 >= n) return false;
  let direction: string;
  if (c === 82 && line.charCodeAt(i + 1) === 120) direction = "Rx";
  else if (c === 84 && line.charCodeAt(i + 1) === 120) direction = "Tx";
  else return false;
  i += 2;
  c = line.charCodeAt(i);
  if (c !== 32 && c !== 9) return false;

  // Kind: d or r, either case.
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  if (i + 1 >= n) return false;
  const kind = c | 32;
  if (kind !== 100 && kind !== 114) return false;
  i += 1;
  c = line.charCodeAt(i);
  if (c !== 32 && c !== 9) return false;
  const remote = kind === 114;

  // DLC: 1 to 3 decimal digits, at most 64.
  while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
  const dlcStart = i;
  let dlc = 0;
  while (i < n && (c = line.charCodeAt(i)) >= 48 && c <= 57) {
    dlc = dlc * 10 + (c - 48);
    i += 1;
  }
  if (i === dlcStart || i - dlcStart > 3 || dlc > 64) return false;
  if (i < n && c !== 32 && c !== 9) return false;

  // Payload: up to `dlc` byte tokens; fewer when the line ends first.
  let count = 0;
  while (count < dlc) {
    while (i < n && ((c = line.charCodeAt(i)) === 32 || c === 9)) i += 1;
    if (i === n) break;
    const byteStart = i;
    let value = 0;
    while (i < n) {
      c = line.charCodeAt(i);
      if (c === 32 || c === 9) break;
      const digit = base === 16 ? hexValue(c) : (c >= 48 && c <= 57 ? c - 48 : -1);
      if (digit < 0) return false;
      value = value * base + digit;
      if (value > 255) return false;
      i += 1;
    }
    if (i === byteStart) return false;
    SCRATCH_BYTES[count] = value;
    count += 1;
  }
  // The rest of the line is ignored by `feed`, but a CR, U+2028 or U+2029
  // anywhere makes its timestamp regex reject the whole line.
  for (; i < n; i += 1) {
    c = line.charCodeAt(i);
    if (c === 13 || c === 0x2028 || c === 0x2029) return false;
  }

  const channel = channelEnd - channelStart === 1 ? ONE_CHAR[line.charCodeAt(channelStart)] : line.slice(channelStart, channelEnd);
  frames.pushFields(
    Number(line.slice(tsStart, tsEnd)),
    channel,
    id,
    extended,
    direction,
    remote,
    dlc,
    SCRATCH_BYTES,
    remote ? 0 : count,
  );
  return true;
}

export function parseAscText(text: string): AscParseResult {
  const scanner = new AscScanner();
  const frames: RawCanFrame[] = [];
  const events: NonDataEvent[] = [];
  let frameSeq = 0;
  let eventSeq = 0;

  for (const line of text.split(/\r?\n/)) {
    const item = scanner.feed(line);
    if (!item) continue;
    if (item.kind === "frame") {
      frames.push({ ...item.frame, seq: frameSeq });
      frameSeq += 1;
    } else {
      events.push({ ...item.event, seq: eventSeq });
      eventSeq += 1;
    }
  }
  return { base: scanner.base, frames, events };
}

/** Raised when a chunked read is stopped by its `shouldCancel` callback. */
export class ImportCancelledError extends Error {
  constructor(message = "Import cancelled.") {
    super(message);
    this.name = "ImportCancelledError";
  }
}

export type ChunkedReadOptions = {
  chunkSize?: number;
  /** Called after each chunk with the bytes read so far. */
  onProgress?: (bytesRead: number, totalBytes: number) => void;
  /** Checked before each chunk read; true stops the read with ImportCancelledError. */
  shouldCancel?: () => boolean;
};

/* Read a text trace chunk by chunk and hand every line (without its line
 * break) to `onLine`. Only one chunk and one partial line are held at a time,
 * so the file size is not bounded by the maximum JS string length, and every
 * chunk read is an await followed by a macrotask turn: the caller's event loop
 * can deliver a cancel between chunks. Line splitting matches `text.split(/\r?\n/)` on the whole text. */
export async function forEachTextLine(
  file: Blob,
  onLine: (line: string) => void,
  options: ChunkedReadOptions = {},
): Promise<void> {
  const chunkSize = options.chunkSize ?? 8 * 1024 * 1024;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let carry = "";
  let offset = 0;
  while (offset < file.size) {
    if (options.shouldCancel?.()) throw new ImportCancelledError();
    const next = Math.min(offset + chunkSize, file.size);
    const buffer = await file.slice(offset, next).arrayBuffer();
    offset = next;
    const text = decoder.decode(buffer, { stream: offset < file.size });
    const lines = (carry + text).split(/\r?\n/);
    carry = lines.pop() ?? "";
    for (const line of lines) onLine(line);
    options.onProgress?.(offset, file.size);
    // A macrotask turn per chunk: a read that resolves at once (in-memory
    // Blob) still lets a cancel message in before the next chunk.
    if (offset < file.size) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (options.shouldCancel?.()) throw new ImportCancelledError();
  carry += decoder.decode();
  onLine(carry);
}

export async function importAscFile(
  file: Blob,
  onBatch: (batch: AscItem[]) => void,
  options: { chunkSize?: number; batchSize?: number; onProgress?: (progress: number) => void } = {},
): Promise<{ base: "hex" | "dec"; frames: number; events: number }> {
  const batchSize = options.batchSize ?? 25_000;
  const scanner = new AscScanner();
  let frames = 0;
  let events = 0;
  let batch: AscItem[] = [];

  const flush = () => {
    if (!batch.length) return;
    onBatch(batch);
    batch = [];
  };
  await forEachTextLine(file, (line) => {
    const item = scanner.feed(line);
    if (!item) return;
    if (item.kind === "frame") frames += 1;
    else events += 1;
    batch.push(item);
    if (batch.length >= batchSize) flush();
  }, {
    chunkSize: options.chunkSize,
    onProgress: (read, total) => options.onProgress?.(total ? read / total : 1),
  });
  flush();
  return { base: scanner.base, frames, events };
}

function parseBody(timestamp_s: number, rest: string, baseName: "hex" | "dec"): AscItem | null {
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  if (tokens[0].toLowerCase().startsWith("errorframe")) {
    return { kind: "event", event: { timestamp_s, channel: null, event_type: "ErrorFrame", detail: rest || null } };
  }
  if (tokens.length >= 2 && tokens[1].toLowerCase().startsWith("errorframe")) {
    return { kind: "event", event: { timestamp_s, channel: tokens[0], event_type: "ErrorFrame", detail: tokens.slice(2).join(" ") || null } };
  }
  if (looksLikeStatus(tokens)) {
    return { kind: "event", event: { timestamp_s, channel: statusChannel(tokens), event_type: "Status", detail: tokens.join(" ") } };
  }
  if (tokens[0]?.toUpperCase() === "CANFD" || tokens[1]?.toUpperCase() === "CANFD") {
    return { kind: "event", event: { timestamp_s, channel: null, event_type: "CANFD", detail: rest } };
  }

  const frame = parseDataFrame(timestamp_s, tokens, baseName);
  if (frame) return { kind: "frame", frame };
  return { kind: "event", event: { timestamp_s, channel: null, event_type: "Other", detail: rest } };
}

function parseDataFrame(
  timestamp_s: number,
  tokens: string[],
  baseName: "hex" | "dec",
): Omit<RawCanFrame, "seq"> | null {
  if (tokens.length < 5) return null;
  const numericBase = baseName === "hex" ? 16 : 10;
  const channel = tokens[0];
  const idToken = tokens[1];
  const is_extended_id = /x$/i.test(idToken);
  const arbitration_id = parseIntSafe(is_extended_id ? idToken.slice(0, -1) : idToken, numericBase);
  if (arbitration_id === null) return null;
  const direction = tokens[2];
  if (direction !== "Rx" && direction !== "Tx") return null;
  const kind = tokens[3].toLowerCase();
  if (kind !== "d" && kind !== "r") return null;
  const dlc = parseIntSafe(tokens[4], 10);
  if (dlc === null || dlc < 0 || dlc > 64) return null;

  const values = tokens.slice(5, 5 + dlc).map((token) => parseIntSafe(token, numericBase));
  if (values.some((v) => v === null || v < 0 || v > 255)) return null;
  const data = kind === "r" ? new Uint8Array() : Uint8Array.from(values as number[]);

  return {
    timestamp_s,
    channel,
    arbitration_id,
    id_hex: idHex(arbitration_id, is_extended_id),
    is_extended_id,
    dlc,
    data,
    data_hex: data.length ? Array.from(data, (byte) => byte.toString(16).toUpperCase().padStart(2, "0")).join(" ") : null,
    direction,
    is_remote: kind === "r",
    message_name: null,
    decode_status: "no_database",
    dbc_source: null,
  };
}

export function idHex(arbitration_id: number, is_extended_id: boolean): string {
  return arbitration_id.toString(16).toUpperCase().padStart(is_extended_id ? 8 : 3, "0");
}

function parseIntSafe(token: string, base: number): number | null {
  const pattern = base === 16 ? /^[0-9a-fA-F]+$/ : /^\d+$/;
  if (!pattern.test(token)) return null;
  const value = Number.parseInt(token, base);
  return Number.isFinite(value) ? value : null;
}

function isHeader(stripped: string): boolean {
  const lowered = stripped.toLowerCase();
  if (lowered.startsWith("//")) return true;
  if (lowered.startsWith("begin triggerblock") || lowered.startsWith("end triggerblock")) return true;
  const first = stripped.split(/\s+/, 1)[0]?.toLowerCase();
  return ["date", "base", "no", "measurement", "internal", "version"].includes(first);
}

function looksLikeStatus(tokens: string[]): boolean {
  return tokens.slice(0, 4).some((token) => token.toLowerCase().startsWith("status"));
}

function statusChannel(tokens: string[]): string | null {
  if (tokens[0] === "CAN" && tokens[1]) return tokens[1];
  if (/^\d+$/.test(tokens[0])) return tokens[0];
  return null;
}
