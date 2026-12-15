/**
 * Strata <-> SemantLink v2 Transport Bridge & Semantic-Stream Reassembler.
 *
 * Implements Strata's exact 36-byte "STRA" wire frame + IEEE 802.3 CRC-32 +
 * systematic (k data + 1 parity) XOR-FEC framing (without requiring Strata's UI
 * or duplicating SemantLink inside Strata), plus the two critical Stage-2 fixes:
 *   1. `semantic-stream` binary mode: keeps sliding-window frames (no UTF-8
 *      corruption, no 1,200-chunk static file cap).
 *   2. Early-arrival `FEC_PARITY` baseSeq race fix: anchors `baseSeq` reliably
 *      whenever any DATA shard arrives so out-of-order parity shards still
 *      recover the exact missing sequence number.
 */

import { crc32 } from '../packages/semantlink-core/bitstream.ts';
import {
  SceneStateStore,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
} from '../packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  DecodedFrameResult,
  SceneState,
  VisualDeltaV2,
} from '../packages/semantlink-core/index.ts';

export const STRATA_HEADER_SIZE = 36;
export const STRATA_MAGIC = 0x53545241; // "STRA"

export const StrataFrameType = {
  DATA: 1,
  FEC_PARITY: 2,
  MIRROR_DUP: 3,
  PROBE: 4,
  ACK: 5,
} as const;

export const StrataPathSlot = {
  WS_PRIMARY: 0,
  HTTP_FETCH: 1,
  WS_SECONDARY: 2,
} as const;

export type StrataFrameTypeCode = (typeof StrataFrameType)[keyof typeof StrataFrameType];
export type StrataPathSlotCode = (typeof StrataPathSlot)[keyof typeof StrataPathSlot];

export interface StrataFrameInput {
  type: StrataFrameTypeCode;
  pathSlot: StrataPathSlotCode;
  flags?: number;
  cidHex: string; // 16 hex chars (8 bytes)
  streamId: number;
  globalSeq: number;
  blockId: number;
  fecK: number;
  shardIndex: number;
  payload: Uint8Array;
  originalLen?: number;
}

export interface DecodedStrataFrame {
  version: number;
  type: StrataFrameTypeCode;
  pathSlot: StrataPathSlotCode;
  flags: number;
  cidHex: string;
  streamId: number;
  globalSeq: number;
  blockId: number;
  fecK: number;
  shardIndex: number;
  originalLen: number;
  payload: Uint8Array;
  crcValid: boolean;
}

function hexTo8Bytes(cidHex: string): Uint8Array {
  const clean = cidHex.replace(/[^0-9a-fA-F]/g, '').padStart(16, '0').slice(0, 16);
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesTo16Hex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < 8; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * 36-byte Strata wire header layout (matches Strata src/protocol/wire.ts):
 *  0..3:   "STRA" magic (u32 BE)
 *  4:      version = 1
 *  5:      FrameType (1=DATA, 2=FEC_PARITY, 3=MIRROR_DUP, 4=PROBE, 5=ACK)
 *  6:      PathSlot (0=ws-primary, 1=http-fetch, 2=ws-secondary)
 *  7:      Flags (bit0=FIN, bit1=FEC_ENABLED)
 *  8..15:  ConnectionID (8 bytes)
 *  16..19: StreamID (u32 BE)
 *  20..23: GlobalSeq (u32 BE)
 *  24..27: BlockID (u32 BE)
 *  28:     FecK (u8)
 *  29:     ShardIndex (u8)
 *  30..31: OriginalPayloadLen (u16 BE)
 *  32..35: IEEE 802.3 CRC-32 over bytes 0..31 + payload
 *  36..N:  Binary Payload
 */
export function encodeStrataFrame(input: StrataFrameInput): Uint8Array {
  const out = new Uint8Array(STRATA_HEADER_SIZE + input.payload.byteLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  dv.setUint32(0, STRATA_MAGIC, false);
  out[4] = 1;
  out[5] = input.type;
  out[6] = input.pathSlot;
  out[7] = (input.flags ?? (input.fecK >= 2 ? 0x02 : 0x00)) & 0xff;
  out.set(hexTo8Bytes(input.cidHex), 8);
  dv.setUint32(16, input.streamId >>> 0, false);
  dv.setUint32(20, input.globalSeq >>> 0, false);
  dv.setUint32(24, input.blockId >>> 0, false);
  out[28] = input.fecK & 0xff;
  out[29] = input.shardIndex & 0xff;
  dv.setUint16(30, (input.originalLen ?? input.payload.byteLength) & 0xffff, false);
  out.set(input.payload, STRATA_HEADER_SIZE);

  // CRC32 over bytes 0..31 + payload
  const checksumInput = new Uint8Array(32 + input.payload.byteLength);
  checksumInput.set(out.subarray(0, 32), 0);
  checksumInput.set(input.payload, 32);
  dv.setUint32(32, crc32(checksumInput), false);

  return out;
}

export function decodeStrataFrame(raw: Uint8Array): DecodedStrataFrame | null {
  if (raw.byteLength < STRATA_HEADER_SIZE) return null;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  if (dv.getUint32(0, false) !== STRATA_MAGIC) return null;

  const expectedCrc = dv.getUint32(32, false);
  const payload = raw.subarray(STRATA_HEADER_SIZE);
  const checksumInput = new Uint8Array(32 + payload.byteLength);
  checksumInput.set(raw.subarray(0, 32), 0);
  checksumInput.set(payload, 32);
  const actualCrc = crc32(checksumInput);

  return {
    version: raw[4],
    type: raw[5] as StrataFrameTypeCode,
    pathSlot: raw[6] as StrataPathSlotCode,
    flags: raw[7],
    cidHex: bytesTo16Hex(raw.subarray(8, 16)),
    streamId: dv.getUint32(16, false),
    globalSeq: dv.getUint32(20, false),
    blockId: dv.getUint32(24, false),
    fecK: raw[28],
    shardIndex: raw[29],
    originalLen: dv.getUint16(30, false),
    payload,
    crcValid: expectedCrc === actualCrc,
  };
}

/**
 * Matches Strata src/protocol/fec.ts systematic XOR-parity block format.
 */
export function encodeStrataFecBlock(blockId: number, chunks: Uint8Array[]) {
  const k = chunks.length;
  let maxLen = 0;
  for (const c of chunks) {
    if (c.byteLength > maxLen) maxLen = c.byteLength;
  }
  const parityShard = new Uint8Array(2 + maxLen);
  let lenXor = 0;
  const dataShards = chunks.map((chunk, idx) => {
    lenXor ^= chunk.byteLength & 0xffff;
    for (let i = 0; i < chunk.byteLength; i++) {
      parityShard[2 + i] ^= chunk[i];
    }
    return { shardIndex: idx, originalLen: chunk.byteLength, data: chunk };
  });
  parityShard[0] = (lenXor >>> 8) & 0xff;
  parityShard[1] = lenXor & 0xff;
  return { blockId, k, dataShards, parityShard };
}

export function tryReconstructMissingShard(
  k: number,
  dataShards: Map<number, { originalLen: number; data: Uint8Array }>,
  parityShard: Uint8Array | null
): { shardIndex: number; data: Uint8Array } | null {
  if (!parityShard || parityShard.byteLength < 2) return null;
  if (dataShards.size !== k - 1) return null;

  let missingIdx = -1;
  for (let i = 0; i < k; i++) {
    if (!dataShards.has(i)) {
      missingIdx = i;
      break;
    }
  }
  if (missingIdx === -1) return null;

  let lenXor = ((parityShard[0] << 8) | parityShard[1]) & 0xffff;
  const maxLen = parityShard.byteLength - 2;
  const recoveredPadded = new Uint8Array(maxLen);
  recoveredPadded.set(parityShard.subarray(2), 0);

  for (const shard of dataShards.values()) {
    lenXor ^= shard.originalLen & 0xffff;
    for (let i = 0; i < shard.data.byteLength; i++) {
      recoveredPadded[i] ^= shard.data[i];
    }
  }

  if (lenXor > maxLen) return null;
  return {
    shardIndex: missingIdx,
    data: recoveredPadded.subarray(0, lenXor),
  };
}

interface SemanticFecBlockState {
  k: number;
  baseSeq: number;
  baseSeqConfirmedFromData: boolean;
  dataShards: Map<number, { originalLen: number; data: Uint8Array }>;
  parity: Uint8Array | null;
  reconstructed: boolean;
}

/**
 * Reference implementation of Strata's upgraded `semantic-stream` receiver
 * with a sliding window (default 256 frames) and early-FEC baseSeq fix, wired
 * directly into SemantLink v2's SceneStateStore.
 */
export class StrataSemanticStreamReceiver {
  private readonly seenKeys = new Set<string>();
  private readonly windowChunks = new Map<number, Uint8Array>();
  private readonly windowOrder: number[] = [];
  private readonly fecBlocks = new Map<number, SemanticFecBlockState>();
  readonly sceneStore = new SceneStateStore(64);
  readonly decodedFrames: DecodedFrameResult[] = [];

  totalFramesIn = 0;
  totalWireBytesIn = 0;
  duplicatesDeduped = 0;
  replaysRejected = 0;
  crcErrors = 0;
  fecRecoveredShards = 0;

  constructor(
    private readonly expectedCidHex: string,
    private readonly maxWindowFrames = 256
  ) {}

  private deliverBinarySemanticPayload(seq: number, payload: Uint8Array): void {
    const exact = new Uint8Array(payload);
    if (!this.windowChunks.has(seq)) {
      this.windowOrder.push(seq);
    }
    this.windowChunks.set(seq, exact);
    while (this.windowOrder.length > this.maxWindowFrames) {
      const oldest = this.windowOrder.shift();
      if (oldest !== undefined) {
        this.windowChunks.delete(oldest);
      }
    }

    const decoded = decodeSemanticFrame(exact, 'raw');
    this.decodedFrames.push(decoded);
    if (decoded.magic === 'SL') {
      this.sceneStore.applyDecodedKeyframe(decoded.frame);
    } else if (decoded.magic === 'SD') {
      this.sceneStore.applyDecodedDelta(decoded.frame);
    }
  }

  ingestStrataFrame(rawFrame: Uint8Array): {
    ok: boolean;
    duplicate?: boolean;
    replayed?: boolean;
    fecRecoveredSeq?: number | null;
    error?: string;
  } {
    const parsed = decodeStrataFrame(rawFrame);
    if (!parsed) return { ok: false, error: 'Invalid STRA frame' };
    if (!parsed.crcValid) {
      this.crcErrors += 1;
      return { ok: false, error: 'CRC-32 integrity check failed' };
    }
    if (parsed.cidHex !== this.expectedCidHex) {
      return { ok: false, error: 'CID mismatch' };
    }

    this.totalFramesIn += 1;
    this.totalWireBytesIn += rawFrame.byteLength;

    const replayKey = `${parsed.streamId}:${parsed.globalSeq}:${parsed.type}:${parsed.pathSlot}`;
    if (this.seenKeys.has(replayKey)) {
      this.replaysRejected += 1;
      return { ok: false, replayed: true, error: 'Replay rejected' };
    }
    this.seenKeys.add(replayKey);

    let duplicate = false;
    let fecRecoveredSeq: number | null = null;

    if (parsed.type === StrataFrameType.DATA || parsed.type === StrataFrameType.MIRROR_DUP) {
      const exactBytes = parsed.payload.subarray(0, parsed.originalLen);
      if (this.windowChunks.has(parsed.globalSeq)) {
        duplicate = true;
        this.duplicatesDeduped += 1;
      } else {
        this.deliverBinarySemanticPayload(parsed.globalSeq, exactBytes);
      }

      if (parsed.fecK >= 2 && parsed.fecK <= 16 && parsed.shardIndex < parsed.fecK) {
        let block = this.fecBlocks.get(parsed.blockId);
        const trueBaseSeq = parsed.globalSeq - parsed.shardIndex;
        if (!block) {
          block = {
            k: parsed.fecK,
            baseSeq: trueBaseSeq,
            baseSeqConfirmedFromData: true,
            dataShards: new Map(),
            parity: null,
            reconstructed: false,
          };
          this.fecBlocks.set(parsed.blockId, block);
        } else if (!block.baseSeqConfirmedFromData) {
          // Fixes early-arrival FEC_PARITY race when parity preceded shard 0
          block.baseSeq = trueBaseSeq;
          block.baseSeqConfirmedFromData = true;
        }
        if (!block.dataShards.has(parsed.shardIndex)) {
          block.dataShards.set(parsed.shardIndex, {
            originalLen: parsed.originalLen,
            data: new Uint8Array(exactBytes),
          });
        }
        fecRecoveredSeq = this.attemptRecovery(block);
      }
    } else if (parsed.type === StrataFrameType.FEC_PARITY) {
      if (parsed.fecK >= 2 && parsed.fecK <= 16) {
        let block = this.fecBlocks.get(parsed.blockId);
        if (!block) {
          block = {
            k: parsed.fecK,
            baseSeq: parsed.globalSeq,
            baseSeqConfirmedFromData: false,
            dataShards: new Map(),
            parity: null,
            reconstructed: false,
          };
          this.fecBlocks.set(parsed.blockId, block);
        }
        block.parity = new Uint8Array(parsed.payload);
        fecRecoveredSeq = this.attemptRecovery(block);
      }
    }

    return { ok: true, duplicate, fecRecoveredSeq };
  }

  private attemptRecovery(block: SemanticFecBlockState): number | null {
    if (block.reconstructed || !block.baseSeqConfirmedFromData) return null;
    const recovered = tryReconstructMissingShard(block.k, block.dataShards, block.parity);
    if (!recovered) return null;

    const missingSeq = block.baseSeq + recovered.shardIndex;
    block.reconstructed = true;
    block.dataShards.set(recovered.shardIndex, {
      originalLen: recovered.data.byteLength,
      data: recovered.data,
    });

    if (!this.windowChunks.has(missingSeq)) {
      this.fecRecoveredShards += 1;
      this.deliverBinarySemanticPayload(missingSeq, recovered.data);
      return missingSeq;
    }
    return null;
  }
}

/**
 * Helper to package a SemantLink frame cleanly for single-shot MIRROR_DUP across
 * two independent Strata paths (0ms FEC buffering latency).
 */
export function buildMirroredSemanticStrataFrames(
  cidHex: string,
  streamId: number,
  globalSeq: number,
  frame: SceneState | VisualDeltaV2 | AudioFrameV2,
  kind: 'SL' | 'SD' | 'SA'
): { primaryFrame: Uint8Array; secondaryMirrorFrame: Uint8Array; semanticBytes: number } {
  const encoded =
    kind === 'SL'
      ? encodeVisualFrame(frame as SceneState, { envelope: 'raw' })
      : kind === 'SD'
        ? encodeDeltaFrame(frame as VisualDeltaV2, { envelope: 'raw' })
        : encodeAudioFrame(frame as AudioFrameV2, { envelope: 'raw' });

  const primaryFrame = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex,
    streamId,
    globalSeq,
    blockId: 0,
    fecK: 1,
    shardIndex: 0,
    payload: encoded.payloadBytes,
  });

  const secondaryMirrorFrame = encodeStrataFrame({
    type: StrataFrameType.MIRROR_DUP,
    pathSlot: StrataPathSlot.WS_SECONDARY,
    cidHex,
    streamId,
    globalSeq,
    blockId: 0,
    fecK: 1,
    shardIndex: 0,
    payload: encoded.payloadBytes,
  });

  return {
    primaryFrame,
    secondaryMirrorFrame,
    semanticBytes: encoded.payloadBytes.byteLength,
  };
}
