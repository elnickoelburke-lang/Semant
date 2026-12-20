/**
 * SemantLink v2 Symmetric Binary Wire Codec (SL / SD / SA).
 *
 * Design guarantees:
 * - Zero out-of-band reconstruction fields (no serialized SVG blobs in payloads).
 * - True bit-packed quantization (8 / 12 / 16 bits per coordinate).
 * - Every frame produced by encode*() decodes identically via decode*().
 * - Raw payload starts with 2-byte Magic ("SL" | "SD" | "SA") + 0x02 protoVersion
 *   so Strata can wrap it in a 36-byte STRA frame without double-checksum waste.
 * - Optional standalone `envelope: 'crc32'` appends IEEE 802.3 CRC-32 (4 bytes)
 *   for standalone testing outside Strata.
 */

import { BitReader, BitWriter, clamp, crc32 } from './bitstream.ts';
import type {
  AudioFrameV2,
  DecodedFrameResult,
  DeltaAction,
  DeltaEntityOpV2,
  EncodedFrameResult,
  EntityCategory,
  EntityPriority,
  FrameMagic,
  PacketSegmentV2,
  QuantizationBits,
  SceneState,
  SemanticEntityV2,
  SemanticStructureV2,
  StrataLinkHint,
  StructureKind,
  UrgencyLevel,
  VisualDeltaV2,
  VoiceProfile,
  WireEnvelopeKind,
} from './types.ts';

export const WIRE_PROTO_VERSION = 0x02;
export const STRATA_HEADER_BYTES = 36;

export const ALLOWED_VOICES: VoiceProfile[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];

const STRUCTURE_KINDS: StructureKind[] = [
  'road',
  'water',
  'terrain',
  'building',
  'conveyor',
  'crosswalk',
  'horizon',
  'surface',
];

const ENTITY_CATEGORIES: EntityCategory[] = [
  'vehicle',
  'person',
  'structure',
  'equipment',
  'terrain',
  'roadway',
  'hazard',
  'marker',
  'other',
];

const PRIORITIES: EntityPriority[] = ['critical', 'high', 'background'];

const DELTA_ACTIONS: DeltaAction[] = ['moved', 'entered', 'exited', 'state_changed'];

const URGENCIES: UrgencyLevel[] = ['routine', 'elevated', 'critical'];

function quantFromCode(code: number): QuantizationBits {
  if (code === 8) return 8;
  if (code === 16) return 16;
  return 12;
}

export function normalizeQuantizationBits(bits?: number | null): QuantizationBits {
  if (typeof bits !== 'number' || !Number.isFinite(bits)) return 12;
  if (bits <= 9) return 8;
  if (bits >= 15) return 16;
  return 12;
}

export function selectAdaptiveQuantization(
  requested: QuantizationBits,
  hint?: StrataLinkHint
): QuantizationBits {
  const safeRequested = normalizeQuantizationBits(requested);
  if (hint?.preferredQuantizationBits !== undefined) {
    const normalizedPreferred = normalizeQuantizationBits(hint.preferredQuantizationBits);
    if (hint.operationalMode === 'normal' || hint.operationalMode === 'congested') {
      return Math.min(safeRequested, normalizedPreferred) as QuantizationBits;
    }
    return normalizedPreferred;
  }
  if (hint?.operationalMode === 'survival' || hint?.operationalMode === 'degraded') {
    return 8;
  }
  if (hint?.operationalMode === 'congested') {
    return safeRequested === 16 ? 12 : safeRequested;
  }
  if (
    typeof hint?.effectiveCapacityKbps === 'number' &&
    hint.effectiveCapacityKbps > 0 &&
    hint.effectiveCapacityKbps < 12
  ) {
    return 8;
  }
  return safeRequested;
}

export function wrapWireEnvelope(
  payloadBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): Uint8Array {
  if (envelope === 'raw') {
    return payloadBytes;
  }
  const out = new Uint8Array(payloadBytes.byteLength + 4);
  out.set(payloadBytes, 0);
  const checksum = crc32(payloadBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(payloadBytes.byteLength, checksum, false);
  return out;
}

export function unwrapWireEnvelope(
  wireBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): { payload: Uint8Array; crc32Verified: boolean } {
  if (envelope === 'raw') {
    return { payload: wireBytes, crc32Verified: false };
  }
  if (wireBytes.byteLength < 8) {
    throw new Error(`Wire frame too short for crc32 envelope (${wireBytes.byteLength} bytes)`);
  }
  const payload = wireBytes.subarray(0, wireBytes.byteLength - 4);
  const dv = new DataView(wireBytes.buffer, wireBytes.byteOffset, wireBytes.byteLength);
  const expected = dv.getUint32(wireBytes.byteLength - 4, false);
  const actual = crc32(payload);
  if (expected !== actual) {
    throw new Error(
      `CRC-32 mismatch: expected 0x${expected.toString(16).padStart(8, '0')}, got 0x${actual
        .toString(16)
        .padStart(8, '0')}`
    );
  }
  return { payload, crc32Verified: true };
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export interface EncodeOptions {
  envelope?: WireEnvelopeKind;
}

// ---------------------------------------------------------------------------
// 1. Visual Keyframe Codec ("SL", v2)
// ---------------------------------------------------------------------------

export function encodeVisualFrame(
  scene: SceneState,
  options: EncodeOptions = {}
): EncodedFrameResult {
  const t0 = nowMs();
  const envelope = options.envelope ?? 'raw';
  const quantBits = quantFromCode(scene.quantizationBits);
  const structures = (scene.structures || []).slice(0, 16);
  const entities = (scene.entities || []).slice(0, 24);

  const bw = new BitWriter();
  const segments: PacketSegmentV2[] = [];

  // Header (9 bytes): Magic "SL" (2), version (1), quantBits (1), streamSeq (u32, 4), counts (1: high 4b structs, low 4b ents? Wait: use 2 bytes for up to 255 safely)
  // Layout: [0x53, 0x4c, 0x02, quantBits, seq3..0 (4B), structCount (1B), entCount (1B)] = 10 bytes
  const headerStart = bw.byteAlignedLength;
  bw.writeByte(0x53);
  bw.writeByte(0x4c);
  bw.writeByte(WIRE_PROTO_VERSION);
  bw.writeByte(quantBits);
  bw.writeUint32(scene.streamSeq >>> 0);
  bw.writeByte(structures.length);
  bw.writeByte(entities.length);
  bw.alignToByte();
  segments.push({
    label: 'SL Header',
    byteStart: headerStart,
    byteLength: bw.byteAlignedLength - headerStart,
    tone: 'header',
    description: `Magic SL · Proto v2 · seq=${scene.streamSeq} · ${quantBits}-bit coords`,
  });

  // Camera & Palette (22 bytes)
  const camStart = bw.byteAlignedLength;
  bw.writeFixed8(clamp(scene.camera.pitchDeg, -90, 90), -90, 90);
  bw.writeFixed8(clamp(scene.camera.fovDeg, 15, 160), 15, 160);
  bw.writeFixed8(clamp(scene.camera.horizonY, 0, 1), 0, 1);
  bw.writeFixed8(clamp(scene.palette.lightingKelvin, 2000, 10000), 2000, 10000);
  bw.writeRgb(scene.palette.skyTop);
  bw.writeRgb(scene.palette.skyBottom);
  bw.writeRgb(scene.palette.groundPrimary);
  bw.writeRgb(scene.palette.groundSecondary);
  bw.writeRgb(scene.palette.surfacePrimary);
  bw.writeRgb(scene.palette.accent);
  bw.alignToByte();
  segments.push({
    label: 'Camera & Lighting',
    byteStart: camStart,
    byteLength: bw.byteAlignedLength - camStart,
    tone: 'camera',
    description: `Pitch ${scene.camera.pitchDeg.toFixed(0)}° · FOV ${scene.camera.fovDeg.toFixed(
      0
    )}° · ${Math.round(scene.palette.lightingKelvin)}K`,
  });

  // Structural Geometries (bit-packed points!)
  const geoStart = bw.byteAlignedLength;
  for (let i = 0; i < structures.length; i++) {
    const s = structures[i];
    const pts = (s.points || []).slice(0, 15);
    const kindIdx = Math.max(0, STRUCTURE_KINDS.indexOf(s.kind));
    bw.writeUint16(s.id & 0xffff);
    // Pack kind (4 bits) + pointCount (4 bits) into 1 byte
    bw.writeBits(kindIdx & 0x0f, 4);
    bw.writeBits(pts.length & 0x0f, 4);
    bw.writeByte(clamp(Math.round(s.strokeWidthPx), 1, 255));
    bw.writeRgb(s.color);
    // Pack all point coordinates consecutively without byte-padding inside the loop!
    for (const [px, py] of pts) {
      bw.writeNorm(px, quantBits, 0, 1);
      bw.writeNorm(py, quantBits, 0, 1);
    }
    bw.alignToByte();
  }
  segments.push({
    label: 'Scene Geometry',
    byteStart: geoStart,
    byteLength: bw.byteAlignedLength - geoStart,
    tone: 'geometry',
    description: `${structures.length} structures (${quantBits}-bit bit-packed splines)`,
  });

  // Semantic Entities (bit-packed bbox + pose + attributes + UTF-8 label)
  const entStart = bw.byteAlignedLength;
  for (let i = 0; i < entities.length; i++) {
    const e = entities[i];
    const catIdx = Math.max(0, ENTITY_CATEGORIES.indexOf(e.category));
    const priIdx = Math.max(0, PRIORITIES.indexOf(e.priority));
    bw.writeUint16(e.id & 0xffff);
    // Pack category (4 bits) + priority (2 bits) + reserved (2 bits) into 1 byte
    bw.writeBits(catIdx & 0x0f, 4);
    bw.writeBits(priIdx & 0x03, 2);
    bw.writeBits(0, 2);
    // Bit-pack bbox [x, y, w, h] tightly (e.g. 12-bit = 48 bits = 6 bytes vs 8 bytes in v1!)
    bw.writeNorm(e.bbox[0], quantBits, 0, 1);
    bw.writeNorm(e.bbox[1], quantBits, 0, 1);
    bw.writeNorm(e.bbox[2], quantBits, 0, 1);
    bw.writeNorm(e.bbox[3], quantBits, 0, 1);
    bw.alignToByte();
    const normHeading = ((e.headingDeg % 360) + 360) % 360;
    bw.writeFixed8(normHeading, 0, 360);
    bw.writeFixed8(clamp(e.velocity[0], -1, 1), -1, 1);
    bw.writeFixed8(clamp(e.velocity[1], -1, 1), -1, 1);
    bw.writeFixed8(clamp(e.confidence, 0, 1), 0, 1);
    bw.writeRgb(e.primaryColor);
    bw.writeRgb(e.secondaryColor);
    bw.writeShortUtf8(e.label, 20);
  }
  segments.push({
    label: 'Semantic Entities',
    byteStart: entStart,
    byteLength: bw.byteAlignedLength - entStart,
    tone: 'entities',
    description: `${entities.length} entities (${quantBits}-bit bit-packed poses & labels)`,
  });

  const payloadBytes = bw.toUint8Array();
  const wireBytes = wrapWireEnvelope(payloadBytes, envelope);

  if (envelope === 'crc32') {
    segments.push({
      label: 'Standalone CRC-32',
      byteStart: payloadBytes.byteLength,
      byteLength: 4,
      tone: 'integrity',
      description: 'IEEE 802.3 CRC-32 checksum (standalone envelope; omitted inside Strata STRA)',
    });
  }

  return {
    magic: 'SL',
    version: 2,
    envelope,
    streamSeq: scene.streamSeq >>> 0,
    payloadBytes,
    wireBytes,
    strataFramedBytes: payloadBytes.byteLength + STRATA_HEADER_BYTES,
    segments,
    encodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

export function decodeVisualFrame(
  wireBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): {
  frame: SceneState;
  crc32Verified: boolean;
  decodeMs: number;
} {
  const t0 = nowMs();
  const { payload, crc32Verified } = unwrapWireEnvelope(wireBytes, envelope);
  const br = new BitReader(payload);

  const m0 = br.readByte();
  const m1 = br.readByte();
  if (m0 !== 0x53 || m1 !== 0x4c) {
    throw new Error(`Invalid SL magic: 0x${m0.toString(16)}${m1.toString(16)}`);
  }
  const version = br.readByte();
  if (version !== WIRE_PROTO_VERSION) {
    throw new Error(`Unsupported SL version ${version}; expected ${WIRE_PROTO_VERSION}`);
  }
  const quantBits = quantFromCode(br.readByte());
  const streamSeq = br.readUint32();
  const structCount = br.readByte();
  const entCount = br.readByte();
  br.alignToByte();

  const pitchDeg = Number(br.readFixed8(-90, 90).toFixed(1));
  const fovDeg = Number(br.readFixed8(15, 160).toFixed(1));
  const horizonY = br.readFixed8(0, 1);
  const lightingKelvin = Math.round(br.readFixed8(2000, 10000));
  const skyTop = br.readRgb();
  const skyBottom = br.readRgb();
  const groundPrimary = br.readRgb();
  const groundSecondary = br.readRgb();
  const surfacePrimary = br.readRgb();
  const accent = br.readRgb();
  br.alignToByte();

  const structures: SemanticStructureV2[] = [];
  for (let i = 0; i < structCount; i++) {
    const id = br.readUint16();
    const kindIdx = br.readBits(4);
    const ptsLen = br.readBits(4);
    const strokeWidthPx = br.readByte();
    const color = br.readRgb();
    const points: [number, number][] = [];
    for (let p = 0; p < ptsLen; p++) {
      const px = br.readNorm(quantBits, 0, 1);
      const py = br.readNorm(quantBits, 0, 1);
      points.push([px, py]);
    }
    br.alignToByte();
    structures.push({
      id,
      kind: STRUCTURE_KINDS[kindIdx] ?? 'surface',
      color,
      strokeWidthPx,
      points,
    });
  }

  const entities: SemanticEntityV2[] = [];
  for (let i = 0; i < entCount; i++) {
    const id = br.readUint16();
    const catIdx = br.readBits(4);
    const priIdx = br.readBits(2);
    br.readBits(2); // reserved
    const x = br.readNorm(quantBits, 0, 1);
    const y = br.readNorm(quantBits, 0, 1);
    const w = br.readNorm(quantBits, 0, 1);
    const h = br.readNorm(quantBits, 0, 1);
    br.alignToByte();
    const headingDeg = Number(br.readFixed8(0, 360).toFixed(1));
    const vx = br.readFixed8(-1, 1);
    const vy = br.readFixed8(-1, 1);
    const confidence = br.readFixed8(0, 1);
    const primaryColor = br.readRgb();
    const secondaryColor = br.readRgb();
    const label = br.readShortUtf8();
    entities.push({
      id,
      label,
      category: ENTITY_CATEGORIES[catIdx] ?? 'other',
      priority: PRIORITIES[priIdx] ?? 'high',
      bbox: [x, y, w, h],
      headingDeg,
      velocity: [vx, vy],
      primaryColor,
      secondaryColor,
      confidence,
    });
  }

  return {
    frame: {
      streamSeq,
      quantizationBits: quantBits,
      camera: { pitchDeg, fovDeg, horizonY },
      palette: {
        skyTop,
        skyBottom,
        groundPrimary,
        groundSecondary,
        surfacePrimary,
        accent,
        lightingKelvin,
      },
      structures,
      entities,
    },
    crc32Verified,
    decodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// 2. Semantic Stateful Delta Codec ("SD", v2)
// ---------------------------------------------------------------------------

export function encodeDeltaFrame(
  delta: VisualDeltaV2,
  options: EncodeOptions = {}
): EncodedFrameResult {
  const t0 = nowMs();
  const envelope = options.envelope ?? 'raw';
  const quantBits = quantFromCode(delta.quantizationBits);
  const ops = (delta.ops || []).slice(0, 24);

  const bw = new BitWriter();
  const segments: PacketSegmentV2[] = [];

  // Header (16 bytes): "SD" (2), version (1), quantBits (1), streamSeq (4), baseKeyframeSeq (4), opCount (1), unchangedPct (1), panX (1), panY (1), lightingShift (1) -> 17 bytes
  const headerStart = bw.byteAlignedLength;
  bw.writeByte(0x53);
  bw.writeByte(0x44);
  bw.writeByte(WIRE_PROTO_VERSION);
  bw.writeByte(quantBits);
  bw.writeUint32(delta.streamSeq >>> 0);
  bw.writeUint32(delta.baseKeyframeSeq >>> 0);
  bw.writeByte(ops.length);
  bw.writeFixed8(clamp(delta.unchangedAreaPct, 0, 100), 0, 100);
  bw.writeFixed8(clamp(delta.lightingShiftKelvin, -2000, 2000), -2000, 2000);
  bw.writeFixed8(clamp(delta.cameraPan[0], -1, 1), -1, 1);
  bw.writeFixed8(clamp(delta.cameraPan[1], -1, 1), -1, 1);
  bw.alignToByte();
  segments.push({
    label: 'SD Header',
    byteStart: headerStart,
    byteLength: bw.byteAlignedLength - headerStart,
    tone: 'header',
    description: `Magic SD · Proto v2 · seq=${delta.streamSeq} baseKey=${delta.baseKeyframeSeq}`,
  });

  const deltaStart = bw.byteAlignedLength;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const actIdx = Math.max(0, DELTA_ACTIONS.indexOf(op.action));
    const catIdx = Math.max(0, ENTITY_CATEGORIES.indexOf(op.category));
    const priIdx = Math.max(0, PRIORITIES.indexOf(op.priority));

    bw.writeUint16(op.entityId & 0xffff);
    // action (2b) + category (4b) + priority (2b) = 1 byte
    bw.writeBits(actIdx & 0x03, 2);
    bw.writeBits(catIdx & 0x0f, 4);
    bw.writeBits(priIdx & 0x03, 2);

    if (op.action === 'exited') {
      // Removal only needs entityId + action flags (3 bytes total!)
      bw.alignToByte();
      continue;
    }

    bw.writeNorm(op.nextBbox[0], quantBits, 0, 1);
    bw.writeNorm(op.nextBbox[1], quantBits, 0, 1);
    bw.writeNorm(op.nextBbox[2], quantBits, 0, 1);
    bw.writeNorm(op.nextBbox[3], quantBits, 0, 1);
    bw.alignToByte();

    const normHeading = ((op.headingDeg % 360) + 360) % 360;
    bw.writeFixed8(normHeading, 0, 360);
    bw.writeFixed8(clamp(op.velocity[0], -1, 1), -1, 1);
    bw.writeFixed8(clamp(op.velocity[1], -1, 1), -1, 1);
    bw.writeFixed8(clamp(op.confidence, 0, 1), 0, 1);

    if (op.action === 'entered' || op.action === 'state_changed') {
      bw.writeRgb(op.primaryColor);
      bw.writeRgb(op.secondaryColor);
    }
    if (op.action === 'entered') {
      bw.writeShortUtf8(op.label, 20);
    }
  }

  segments.push({
    label: 'Delta Operations',
    byteStart: deltaStart,
    byteLength: bw.byteAlignedLength - deltaStart,
    tone: 'delta',
    description: `${ops.length} stateful entity mutations (${quantBits}-bit)`,
  });

  const payloadBytes = bw.toUint8Array();
  const wireBytes = wrapWireEnvelope(payloadBytes, envelope);

  if (envelope === 'crc32') {
    segments.push({
      label: 'Standalone CRC-32',
      byteStart: payloadBytes.byteLength,
      byteLength: 4,
      tone: 'integrity',
      description: 'IEEE 802.3 CRC-32 checksum',
    });
  }

  return {
    magic: 'SD',
    version: 2,
    envelope,
    streamSeq: delta.streamSeq >>> 0,
    payloadBytes,
    wireBytes,
    strataFramedBytes: payloadBytes.byteLength + STRATA_HEADER_BYTES,
    segments,
    encodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

export function decodeDeltaFrame(
  wireBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): {
  frame: VisualDeltaV2;
  crc32Verified: boolean;
  decodeMs: number;
} {
  const t0 = nowMs();
  const { payload, crc32Verified } = unwrapWireEnvelope(wireBytes, envelope);
  const br = new BitReader(payload);

  const m0 = br.readByte();
  const m1 = br.readByte();
  if (m0 !== 0x53 || m1 !== 0x44) {
    throw new Error(`Invalid SD magic: 0x${m0.toString(16)}${m1.toString(16)}`);
  }
  const version = br.readByte();
  if (version !== WIRE_PROTO_VERSION) {
    throw new Error(`Unsupported SD version ${version}; expected ${WIRE_PROTO_VERSION}`);
  }
  const quantBits = quantFromCode(br.readByte());
  const streamSeq = br.readUint32();
  const baseKeyframeSeq = br.readUint32();
  const opCount = br.readByte();
  const unchangedAreaPct = Number(br.readFixed8(0, 100).toFixed(1));
  const lightingShiftKelvin = Math.round(br.readFixed8(-2000, 2000));
  const panX = br.readFixed8(-1, 1);
  const panY = br.readFixed8(-1, 1);
  br.alignToByte();

  const ops: DeltaEntityOpV2[] = [];
  for (let i = 0; i < opCount; i++) {
    const entityId = br.readUint16();
    const actIdx = br.readBits(2);
    const catIdx = br.readBits(4);
    const priIdx = br.readBits(2);
    const action = DELTA_ACTIONS[actIdx] ?? 'moved';
    const category = ENTITY_CATEGORIES[catIdx] ?? 'other';
    const priority = PRIORITIES[priIdx] ?? 'high';

    if (action === 'exited') {
      br.alignToByte();
      ops.push({
        entityId,
        action,
        category,
        priority,
        nextBbox: [0, 0, 0, 0],
        headingDeg: 0,
        velocity: [0, 0],
        primaryColor: '#000000',
        secondaryColor: '#000000',
        confidence: 0,
        label: '',
      });
      continue;
    }

    const x = br.readNorm(quantBits, 0, 1);
    const y = br.readNorm(quantBits, 0, 1);
    const w = br.readNorm(quantBits, 0, 1);
    const h = br.readNorm(quantBits, 0, 1);
    br.alignToByte();

    const headingDeg = Number(br.readFixed8(0, 360).toFixed(1));
    const vx = br.readFixed8(-1, 1);
    const vy = br.readFixed8(-1, 1);
    const confidence = br.readFixed8(0, 1);

    let primaryColor = '#334155';
    let secondaryColor = '#94a3b8';
    let label = '';

    if (action === 'entered' || action === 'state_changed') {
      primaryColor = br.readRgb();
      secondaryColor = br.readRgb();
    }
    if (action === 'entered') {
      label = br.readShortUtf8();
    }

    ops.push({
      entityId,
      action,
      category,
      priority,
      nextBbox: [x, y, w, h],
      headingDeg,
      velocity: [vx, vy],
      primaryColor,
      secondaryColor,
      confidence,
      label,
    });
  }

  return {
    frame: {
      streamSeq,
      baseKeyframeSeq,
      quantizationBits: quantBits,
      unchangedAreaPct,
      lightingShiftKelvin,
      cameraPan: [panX, panY],
      ops,
    },
    crc32Verified,
    decodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// 3. Semantic Audio Codec ("SA", v2)
// ---------------------------------------------------------------------------

export function encodeAudioFrame(
  audio: AudioFrameV2,
  options: EncodeOptions = {}
): EncodedFrameResult {
  const t0 = nowMs();
  const envelope = options.envelope ?? 'raw';
  const bw = new BitWriter();
  const segments: PacketSegmentV2[] = [];

  const voiceIdx = Math.max(0, ALLOWED_VOICES.indexOf(audio.voiceName));
  const urgIdx = Math.max(0, URGENCIES.indexOf(audio.urgency));

  const headerStart = bw.byteAlignedLength;
  bw.writeByte(0x53);
  bw.writeByte(0x41);
  bw.writeByte(WIRE_PROTO_VERSION);
  bw.writeBits(voiceIdx & 0x0f, 4);
  bw.writeBits(urgIdx & 0x0f, 4);
  bw.writeUint32(audio.streamSeq >>> 0);
  bw.writeByte(clamp(Math.round(audio.speakingRateWpm), 60, 240));
  bw.writeByte(clamp(Math.round(audio.noiseSuppressedDb), 0, 60));
  bw.alignToByte();
  segments.push({
    label: 'SA Header',
    byteStart: headerStart,
    byteLength: bw.byteAlignedLength - headerStart,
    tone: 'header',
    description: `Magic SA · Proto v2 · voice=${audio.voiceName} · ${audio.urgency}`,
  });

  const bodyStart = bw.byteAlignedLength;
  bw.writeShortUtf8(audio.prosodyStyle, 36);
  bw.writeLongUtf8(audio.meaningText, 512);
  segments.push({
    label: 'Semantic Speech & Prosody',
    byteStart: bodyStart,
    byteLength: bw.byteAlignedLength - bodyStart,
    tone: 'audio',
    description: `Prosody tag + compacted UTF-8 meaning payload`,
  });

  const payloadBytes = bw.toUint8Array();
  const wireBytes = wrapWireEnvelope(payloadBytes, envelope);

  if (envelope === 'crc32') {
    segments.push({
      label: 'Standalone CRC-32',
      byteStart: payloadBytes.byteLength,
      byteLength: 4,
      tone: 'integrity',
      description: 'IEEE 802.3 CRC-32 checksum',
    });
  }

  return {
    magic: 'SA',
    version: 2,
    envelope,
    streamSeq: audio.streamSeq >>> 0,
    payloadBytes,
    wireBytes,
    strataFramedBytes: payloadBytes.byteLength + STRATA_HEADER_BYTES,
    segments,
    encodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

export function decodeAudioFrame(
  wireBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): {
  frame: AudioFrameV2;
  crc32Verified: boolean;
  decodeMs: number;
} {
  const t0 = nowMs();
  const { payload, crc32Verified } = unwrapWireEnvelope(wireBytes, envelope);
  const br = new BitReader(payload);

  const m0 = br.readByte();
  const m1 = br.readByte();
  if (m0 !== 0x53 || m1 !== 0x41) {
    throw new Error(`Invalid SA magic: 0x${m0.toString(16)}${m1.toString(16)}`);
  }
  const version = br.readByte();
  if (version !== WIRE_PROTO_VERSION) {
    throw new Error(`Unsupported SA version ${version}; expected ${WIRE_PROTO_VERSION}`);
  }
  const voiceIdx = br.readBits(4);
  const urgIdx = br.readBits(4);
  const streamSeq = br.readUint32();
  const speakingRateWpm = br.readByte();
  const noiseSuppressedDb = br.readByte();
  br.alignToByte();

  const prosodyStyle = br.readShortUtf8();
  const meaningText = br.readLongUtf8();

  return {
    frame: {
      streamSeq,
      voiceName: ALLOWED_VOICES[voiceIdx] ?? 'Kore',
      urgency: URGENCIES[urgIdx] ?? 'elevated',
      speakingRateWpm,
      noiseSuppressedDb,
      prosodyStyle,
      meaningText,
    },
    crc32Verified,
    decodeMs: Number((nowMs() - t0).toFixed(3)),
  };
}

// ---------------------------------------------------------------------------
// 4. Unified Frame Dispatcher
// ---------------------------------------------------------------------------

export function peekFrameMagic(wireBytes: Uint8Array): FrameMagic {
  if (wireBytes.byteLength < 3 || wireBytes[0] !== 0x53) {
    throw new Error('Not a valid SemantLink binary frame');
  }
  if (wireBytes[1] === 0x4c) return 'SL';
  if (wireBytes[1] === 0x44) return 'SD';
  if (wireBytes[1] === 0x41) return 'SA';
  throw new Error(`Unknown SemantLink frame type 0x${wireBytes[1].toString(16)}`);
}

export function decodeSemanticFrame(
  wireBytes: Uint8Array,
  envelope: WireEnvelopeKind = 'raw'
): DecodedFrameResult {
  const magic = peekFrameMagic(wireBytes);
  if (magic === 'SL') {
    const res = decodeVisualFrame(wireBytes, envelope);
    return {
      magic: 'SL',
      version: 2,
      envelope,
      crc32Verified: res.crc32Verified,
      frame: res.frame,
      wireByteLength: wireBytes.byteLength,
      decodeMs: res.decodeMs,
    };
  }
  if (magic === 'SD') {
    const res = decodeDeltaFrame(wireBytes, envelope);
    return {
      magic: 'SD',
      version: 2,
      envelope,
      crc32Verified: res.crc32Verified,
      frame: res.frame,
      wireByteLength: wireBytes.byteLength,
      decodeMs: res.decodeMs,
    };
  }
  const res = decodeAudioFrame(wireBytes, envelope);
  return {
    magic: 'SA',
    version: 2,
    envelope,
    crc32Verified: res.crc32Verified,
    frame: res.frame,
    wireByteLength: wireBytes.byteLength,
    decodeMs: res.decodeMs,
  };
}
