import type { DecodeStatus, RawCanFrame } from "./types.ts";

/* Decode statuses as one byte per frame. */
export const STATUS_NAMES: DecodeStatus[] = ["no_database", "unknown_id", "ambiguous_id", "decode_error", "ok"];
export const STATUS_NO_DATABASE = 0;
export const STATUS_UNKNOWN_ID = 1;
export const STATUS_AMBIGUOUS_ID = 2;
export const STATUS_DECODE_ERROR = 3;
export const STATUS_OK = 4;
const STATUS_CODE = new Map<string, number>(STATUS_NAMES.map((name, code) => [name, code]));

const FLAG_EXTENDED = 1;
const FLAG_REMOTE = 2;

const BYTE_HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).toUpperCase().padStart(2, "0"));

/* Small repeated strings (channels, directions, id hex, message and DBC
 * names) stored once; frames keep an index. */
class Interner {
  values: string[] = [];
  private index = new Map<string, number>();

  intern(value: string): number {
    let code = this.index.get(value);
    if (code === undefined) {
      code = this.values.length;
      this.values.push(value);
      this.index.set(value, code);
    }
    return code;
  }
}

/* Every CAN data frame of a trace in typed columns: one entry per frame in
 * each array, the payloads packed in one byte slab. About 40 bytes per frame
 * where the former per-frame objects (14 boxed fields, one Uint8Array, a hex
 * string) cost several hundred. Message and DBC names are -1 when null. */
export class FrameTable {
  length = 0;
  ts = new Float64Array(0);
  id = new Uint32Array(0);
  flags = new Uint8Array(0);
  dlc = new Uint8Array(0);
  status = new Uint8Array(0);
  channel = new Uint16Array(0);
  direction = new Uint16Array(0);
  idHex = new Uint32Array(0);
  message = new Int32Array(0);
  dbc = new Int32Array(0);
  dataOffset = new Uint32Array(0);
  dataLength = new Uint8Array(0);
  payload = new Uint8Array(0);
  payloadLength = 0;
  channels = new Interner();
  directions = new Interner();
  idHexes = new Interner();
  names = new Interner();
  dbcs = new Interner();

  push(frame: Omit<RawCanFrame, "seq">): void {
    const i = this.length;
    if (i === this.ts.length) this.grow(Math.max(1024, i * 2));
    const data = frame.data;
    if (this.payloadLength + data.length > this.payload.length) {
      const next = new Uint8Array(Math.max(8192, (this.payloadLength + data.length) * 2));
      next.set(this.payload.subarray(0, this.payloadLength));
      this.payload = next;
    }
    this.ts[i] = frame.timestamp_s;
    this.id[i] = frame.arbitration_id;
    this.flags[i] = (frame.is_extended_id ? FLAG_EXTENDED : 0) | (frame.is_remote ? FLAG_REMOTE : 0);
    this.dlc[i] = frame.dlc;
    this.status[i] = STATUS_CODE.get(frame.decode_status) ?? STATUS_NO_DATABASE;
    this.channel[i] = this.channels.intern(frame.channel);
    this.direction[i] = this.directions.intern(frame.direction);
    this.idHex[i] = this.idHexes.intern(frame.id_hex);
    this.message[i] = frame.message_name === null ? -1 : this.names.intern(frame.message_name);
    this.dbc[i] = frame.dbc_source === null ? -1 : this.dbcs.intern(frame.dbc_source);
    this.dataOffset[i] = this.payloadLength;
    this.dataLength[i] = data.length;
    this.payload.set(data, this.payloadLength);
    this.payloadLength += data.length;
    this.length = i + 1;
  }

  /* Same row as `push` for a frame read from a trace (no database yet: no
   * message, no DBC, status no_database), without a frame object: the ASC
   * fast path calls it once per data line. `bytes[0..byteCount)` is the
   * payload; `id_hex` is formatted once per (id, extended) pair. */
  pushFields(
    timestamp_s: number,
    channel: string,
    arbitration_id: number,
    is_extended_id: boolean,
    direction: string,
    is_remote: boolean,
    dlc: number,
    bytes: Uint8Array,
    byteCount: number,
  ): void {
    const i = this.length;
    if (i === this.ts.length) this.grow(Math.max(1024, i * 2));
    if (this.payloadLength + byteCount > this.payload.length) {
      const next = new Uint8Array(Math.max(8192, (this.payloadLength + byteCount) * 2));
      next.set(this.payload.subarray(0, this.payloadLength));
      this.payload = next;
    }
    this.ts[i] = timestamp_s;
    this.id[i] = arbitration_id;
    this.flags[i] = (is_extended_id ? FLAG_EXTENDED : 0) | (is_remote ? FLAG_REMOTE : 0);
    this.dlc[i] = dlc;
    this.status[i] = STATUS_NO_DATABASE;
    this.channel[i] = this.channels.intern(channel);
    this.direction[i] = this.directions.intern(direction);
    const hexCodes = is_extended_id ? this.extendedIdHexCodes : this.standardIdHexCodes;
    let hexCode = hexCodes.get(arbitration_id);
    if (hexCode === undefined) {
      hexCode = this.idHexes.intern(arbitration_id.toString(16).toUpperCase().padStart(is_extended_id ? 8 : 3, "0"));
      hexCodes.set(arbitration_id, hexCode);
    }
    this.idHex[i] = hexCode;
    this.message[i] = -1;
    this.dbc[i] = -1;
    this.dataOffset[i] = this.payloadLength;
    this.dataLength[i] = byteCount;
    const payload = this.payload;
    let offset = this.payloadLength;
    for (let k = 0; k < byteCount; k += 1) payload[offset++] = bytes[k];
    this.payloadLength = offset;
    this.length = i + 1;
  }

  private standardIdHexCodes = new Map<number, number>();
  private extendedIdHexCodes = new Map<number, number>();

  data(i: number): Uint8Array {
    const offset = this.dataOffset[i];
    return this.payload.subarray(offset, offset + this.dataLength[i]);
  }

  dataHex(i: number): string | null {
    const length = this.dataLength[i];
    if (!length) return null;
    const offset = this.dataOffset[i];
    let hex = BYTE_HEX[this.payload[offset]];
    for (let k = 1; k < length; k += 1) hex += ` ${BYTE_HEX[this.payload[offset + k]]}`;
    return hex;
  }

  isExtended(i: number): boolean {
    return (this.flags[i] & FLAG_EXTENDED) !== 0;
  }

  isRemote(i: number): boolean {
    return (this.flags[i] & FLAG_REMOTE) !== 0;
  }

  statusName(i: number): DecodeStatus {
    return STATUS_NAMES[this.status[i]];
  }

  messageName(i: number): string | null {
    const code = this.message[i];
    return code < 0 ? null : this.names.values[code];
  }

  dbcSource(i: number): string | null {
    const code = this.dbc[i];
    return code < 0 ? null : this.dbcs.values[code];
  }

  /* Reorder the frames by timestamp the way the former import did: a stable
   * sort with `a - b` on timestamps. Frames already ordered (the usual
   * trace) are left untouched. The payload slab is not moved. */
  sortByTimestamp(): void {
    const n = this.length;
    const ts = this.ts;
    let ordered = true;
    for (let i = 0; i < n && ordered; i += 1) {
      if (!Number.isFinite(ts[i]) || (i > 0 && ts[i] < ts[i - 1])) ordered = false;
    }
    if (ordered) return;
    const order = Array.from({ length: n }, (_, i) => i);
    order.sort((a, b) => ts[a] - ts[b]);
    const permute = <T extends Float64Array | Uint32Array | Uint16Array | Uint8Array | Int32Array>(source: T): T => {
      const out = new (source.constructor as new (length: number) => T)(source.length);
      for (let p = 0; p < n; p += 1) out[p] = source[order[p]];
      return out;
    };
    this.ts = permute(this.ts);
    this.id = permute(this.id);
    this.flags = permute(this.flags);
    this.dlc = permute(this.dlc);
    this.status = permute(this.status);
    this.channel = permute(this.channel);
    this.direction = permute(this.direction);
    this.idHex = permute(this.idHex);
    this.message = permute(this.message);
    this.dbc = permute(this.dbc);
    this.dataOffset = permute(this.dataOffset);
    this.dataLength = permute(this.dataLength);
  }

  private grow(capacity: number): void {
    const resize = <T extends Float64Array | Uint32Array | Uint16Array | Uint8Array | Int32Array>(source: T): T => {
      const out = new (source.constructor as new (length: number) => T)(capacity);
      out.set(source.subarray(0, this.length) as never);
      return out;
    };
    this.ts = resize(this.ts);
    this.id = resize(this.id);
    this.flags = resize(this.flags);
    this.dlc = resize(this.dlc);
    this.status = resize(this.status);
    this.channel = resize(this.channel);
    this.direction = resize(this.direction);
    this.idHex = resize(this.idHex);
    this.message = resize(this.message);
    this.dbc = resize(this.dbc);
    this.dataOffset = resize(this.dataOffset);
    this.dataLength = resize(this.dataLength);
  }
}
