import type { DecodedSignalSample, MessageDefinition, RawCanFrame, SignalDefinition } from "./types.ts";
import { STATUS_AMBIGUOUS_ID, STATUS_DECODE_ERROR, STATUS_NO_DATABASE, STATUS_OK, STATUS_UNKNOWN_ID } from "./frames.ts";

/* What decodeFrame needs to know about one signal to tell, from the payload
 * length alone, whether extracting it would throw. */
type SignalFit = {
  signal: SignalDefinition;
  /** Payload bytes extractSignal reads (highest byte index + 1); Infinity when the length is unsupported. */
  need: number;
};

export type MessagePlan = {
  message: MessageDefinition;
  mux: SignalFit | null;
  signals: SignalFit[];
};

export class Decoder {
  private messages: Map<number, MessageDefinition> | null;
  private ambiguousIds: Set<number>;

  private plans = new Map<number, MessagePlan>();
  /** Multiplexer value of the last frame classify() found "ok" (null without multiplexer). */
  lastMuxValue: number | null = null;

  constructor(messages: Map<number, MessageDefinition> | null, ambiguousIds = new Set<number>()) {
    this.messages = messages;
    this.ambiguousIds = ambiguousIds;
  }

  get messageMap(): Map<number, MessageDefinition> | null {
    return this.messages;
  }

  plan(id: number): MessagePlan | null {
    let plan = this.plans.get(id);
    if (plan) return plan;
    const message = this.messages?.get(id);
    if (!message) return null;
    const muxSignal = message.signals.find((signal) => signal.is_multiplexer);
    plan = {
      message,
      mux: muxSignal ? signalFit(muxSignal) : null,
      signals: message.signals.map(signalFit),
    };
    this.plans.set(id, plan);
    return plan;
  }

  /* The decode status decodeFrame would give this frame, without decoding
   * its signals: describeFrame's checks, then whether any extraction would
   * throw (decodeFrame turns that into "decode_error"). Allocates nothing. */
  classify(id: number, data: Uint8Array, isRemote: boolean): number {
    if (!this.messages) return STATUS_NO_DATABASE;
    const plan = this.plan(id);
    if (!plan) return this.ambiguousIds.has(id) ? STATUS_AMBIGUOUS_ID : STATUS_UNKNOWN_ID;
    const length = data.length;
    if (length < plan.message.dlc && !isRemote) return STATUS_DECODE_ERROR;
    let muxValue: number | null = null;
    if (plan.mux) {
      if (plan.mux.need > length) return STATUS_DECODE_ERROR;
      const mux = plan.mux.signal;
      muxValue = extractSignal(data, mux.start_bit, mux.bit_length, mux.byte_order);
    }
    for (const fit of plan.signals) {
      const multiplex = fit.signal.multiplex_value;
      if (multiplex !== null && multiplex !== muxValue) continue;
      if (fit.need > length) return STATUS_DECODE_ERROR;
    }
    this.lastMuxValue = muxValue;
    return STATUS_OK;
  }

  describeFrame(frame: RawCanFrame): RawCanFrame {
    if (!this.messages) return { ...frame, decode_status: "no_database", message_name: null, dbc_source: null };
    if (this.ambiguousIds.has(frame.arbitration_id) && !this.messages.has(frame.arbitration_id)) {
      return { ...frame, decode_status: "ambiguous_id", message_name: null, dbc_source: null };
    }
    const message = this.messages.get(frame.arbitration_id);
    if (!message) return { ...frame, decode_status: "unknown_id", message_name: null, dbc_source: null };
    if (frame.data.length < message.dlc && !frame.is_remote) {
      return { ...frame, decode_status: "decode_error", message_name: message.name, dbc_source: message.database };
    }
    return { ...frame, decode_status: "ok", message_name: message.name, dbc_source: message.database };
  }

  decodeFrame(frame: RawCanFrame): { frame: RawCanFrame; samples: DecodedSignalSample[] } {
    const updated = this.describeFrame(frame);
    if (updated.decode_status !== "ok" || !this.messages) return { frame: updated, samples: [] };
    const message = this.messages.get(frame.arbitration_id);
    if (!message) return { frame: updated, samples: [] };
    const samples: DecodedSignalSample[] = [];
    try {
      const muxSignal = message.signals.find((signal) => signal.is_multiplexer);
      const muxValue = muxSignal
        ? extractSignal(frame.data, muxSignal.start_bit, muxSignal.bit_length, muxSignal.byte_order)
        : null;
      for (const signal of message.signals) {
        if (signal.multiplex_value !== null && signal.multiplex_value !== muxValue) continue;
        const raw = extractSignal(frame.data, signal.start_bit, signal.bit_length, signal.byte_order);
        const signed = signal.signed ? signExtend(raw, signal.bit_length) : raw;
        samples.push({
          timestamp_s: frame.timestamp_s,
          channel: frame.channel,
          arbitration_id: frame.arbitration_id,
          message_name: message.name,
          signal_name: signal.signal_name,
          value: signed * signal.factor + signal.offset,
          unit: signal.unit,
        });
      }
      return { frame: updated, samples };
    } catch {
      return {
        frame: { ...updated, decode_status: "decode_error" },
        samples: [],
      };
    }
  }

  decodeSignal(frame: RawCanFrame, messageName: string, signalName: string): DecodedSignalSample | null {
    const decoded = this.decodeFrame(frame);
    return decoded.samples.find((sample) => (
      sample.message_name === messageName && sample.signal_name === signalName
    )) ?? null;
  }
}

/* Physical value of one signal of an "ok" frame, computed exactly as
 * decodeFrame does. */
export function signalValue(data: Uint8Array, signal: SignalDefinition): number {
  const raw = extractSignal(data, signal.start_bit, signal.bit_length, signal.byte_order);
  const signed = signal.signed ? signExtend(raw, signal.bit_length) : raw;
  return signed * signal.factor + signal.offset;
}

function signalFit(signal: SignalDefinition): SignalFit {
  const bits = signal.bit_length;
  if (bits <= 0 || bits > 52) return { signal, need: Infinity };
  if (signal.byte_order === "little") {
    // extractSignal only rejects byte indexes past the payload end here.
    return { signal, need: Math.floor((signal.start_bit + bits - 1) / 8) + 1 };
  }
  let high = -1;
  let bitIndex = signal.start_bit;
  for (let i = 0; i < bits; i += 1) {
    const byteIndex = Math.floor(bitIndex / 8);
    if (byteIndex < 0) return { signal, need: Infinity };
    if (byteIndex > high) high = byteIndex;
    const bitInByte = bitIndex % 8;
    bitIndex = bitInByte === 0 ? bitIndex + 15 : bitIndex - 1;
  }
  return { signal, need: high + 1 };
}

export function extractSignal(
  data: Uint8Array,
  startBit: number,
  bitLength: number,
  byteOrder: "little" | "big",
): number {
  if (bitLength <= 0 || bitLength > 52) throw new Error("Unsupported signal length");
  if (byteOrder === "big") return extractBigEndianSignal(data, startBit, bitLength);
  let raw = 0;
  for (let i = 0; i < bitLength; i += 1) {
    const bitIndex = startBit + i;
    const byteIndex = Math.floor(bitIndex / 8);
    if (byteIndex >= data.length) throw new Error("Signal exceeds payload");
    const bitInByte = bitIndex % 8;
    const bit = (data[byteIndex] >> bitInByte) & 1;
    raw += bit * 2 ** i;
  }
  return raw;
}

function extractBigEndianSignal(data: Uint8Array, startBit: number, bitLength: number): number {
  let raw = 0;
  let bitIndex = startBit;
  for (let i = 0; i < bitLength; i += 1) {
    const byteIndex = Math.floor(bitIndex / 8);
    if (byteIndex < 0 || byteIndex >= data.length) throw new Error("Signal exceeds payload");
    const bitInByte = bitIndex % 8;
    const bit = (data[byteIndex] >> bitInByte) & 1;
    raw = raw * 2 + bit;
    bitIndex = bitInByte === 0 ? bitIndex + 15 : bitIndex - 1;
  }
  return raw;
}

function signExtend(value: number, bits: number): number {
  const sign = 2 ** (bits - 1);
  return value & sign ? value - 2 ** bits : value;
}
