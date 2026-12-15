/**
 * SemantLink v2 Wire-Faithful Binary Codec Types.
 *
 * Strictly zero out-of-band reconstruction fields (no serialized SVG blobs,
 * no stubbed XOR FEC bytes). Visual and delta frames reconstruct deterministically
 * from decoded wire bytes; Strata provides framing (36B STRA), CRC-32, and FEC.
 */

export type QuantizationBits = 8 | 12 | 16;

export type FrameMagic = 'SL' | 'SD' | 'SA';

export type WireEnvelopeKind = 'raw' | 'crc32';

export type EntityCategory =
  | 'vehicle'
  | 'person'
  | 'structure'
  | 'equipment'
  | 'terrain'
  | 'roadway'
  | 'hazard'
  | 'marker'
  | 'other';

export type EntityPriority = 'critical' | 'high' | 'background';

export type StructureKind =
  | 'road'
  | 'water'
  | 'terrain'
  | 'building'
  | 'conveyor'
  | 'crosswalk'
  | 'horizon'
  | 'surface';

export type DeltaAction = 'moved' | 'entered' | 'exited' | 'state_changed';

export type VoiceProfile = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';

export type UrgencyLevel = 'routine' | 'elevated' | 'critical';

export interface SemanticStructureV2 {
  id: number;
  kind: StructureKind;
  color: string;
  strokeWidthPx: number;
  /** Normalized [x, y] points in [0, 1] */
  points: [number, number][];
}

export interface SemanticEntityV2 {
  id: number;
  label: string;
  category: EntityCategory;
  priority: EntityPriority;
  /** Normalized [x, y, w, h] in [0, 1] */
  bbox: [number, number, number, number];
  /** Heading in degrees [-180, 180] or [0, 360) */
  headingDeg: number;
  /** Normalized velocity [vx, vy] in [-1, 1] */
  velocity: [number, number];
  primaryColor: string;
  secondaryColor: string;
  confidence: number;
}

export interface SceneCameraV2 {
  pitchDeg: number;
  fovDeg: number;
  horizonY: number;
}

export interface ScenePaletteV2 {
  skyTop: string;
  skyBottom: string;
  groundPrimary: string;
  groundSecondary: string;
  surfacePrimary: string;
  accent: string;
  lightingKelvin: number;
}

/**
 * Canonical visual scene representation that round-trips symmetrically
 * through SL binary keyframes and SD binary deltas.
 */
export interface SceneState {
  streamSeq: number;
  quantizationBits: QuantizationBits;
  camera: SceneCameraV2;
  palette: ScenePaletteV2;
  structures: SemanticStructureV2[];
  entities: SemanticEntityV2[];
}

export interface DeltaEntityOpV2 {
  entityId: number;
  action: DeltaAction;
  category: EntityCategory;
  priority: EntityPriority;
  nextBbox: [number, number, number, number];
  headingDeg: number;
  velocity: [number, number];
  primaryColor: string;
  secondaryColor: string;
  confidence: number;
  label: string;
}

export interface VisualDeltaV2 {
  streamSeq: number;
  baseKeyframeSeq: number;
  quantizationBits: QuantizationBits;
  unchangedAreaPct: number;
  lightingShiftKelvin: number;
  cameraPan: [number, number];
  ops: DeltaEntityOpV2[];
}

export interface AudioFrameV2 {
  streamSeq: number;
  voiceName: VoiceProfile;
  urgency: UrgencyLevel;
  speakingRateWpm: number;
  noiseSuppressedDb: number;
  prosodyStyle: string;
  meaningText: string;
}

export interface PacketSegmentV2 {
  label: string;
  byteStart: number;
  byteLength: number;
  tone: 'header' | 'camera' | 'geometry' | 'entities' | 'delta' | 'audio' | 'integrity';
  description: string;
}

export interface EncodedFrameResult {
  magic: FrameMagic;
  version: 2;
  envelope: WireEnvelopeKind;
  streamSeq: number;
  /** Pure SL/SD/SA frame bytes (without standalone CRC32 footer) */
  payloadBytes: Uint8Array;
  /** Wire bytes emitted according to `envelope` ('raw' === payloadBytes, 'crc32' === payloadBytes + 4B CRC32) */
  wireBytes: Uint8Array;
  /** Equivalent byte count if wrapped in Strata's 36-byte STRA frame header */
  strataFramedBytes: number;
  segments: PacketSegmentV2[];
  encodeMs: number;
}

export type DecodedFrameResult =
  | {
      magic: 'SL';
      version: 2;
      envelope: WireEnvelopeKind;
      crc32Verified: boolean;
      frame: SceneState;
      wireByteLength: number;
      decodeMs: number;
    }
  | {
      magic: 'SD';
      version: 2;
      envelope: WireEnvelopeKind;
      crc32Verified: boolean;
      frame: VisualDeltaV2;
      wireByteLength: number;
      decodeMs: number;
    }
  | {
      magic: 'SA';
      version: 2;
      envelope: WireEnvelopeKind;
      crc32Verified: boolean;
      frame: AudioFrameV2;
      wireByteLength: number;
      decodeMs: number;
    };

/**
 * Feedback hint from Strata CentralApplicationBrain to SemantLink encoder
 * so quantization and delta cadence adapt dynamically to real link capacity.
 */
export interface StrataLinkHint {
  operationalMode?: 'normal' | 'congested' | 'degraded' | 'survival';
  effectiveCapacityKbps?: number;
  preferredQuantizationBits?: QuantizationBits;
  maxPayloadBytes?: number;
}

export interface SemantLinkCapabilitiesManifest {
  service: 'semantlink-v2';
  codecVersion: 2;
  wireMagics: FrameMagic[];
  quantizationModes: QuantizationBits[];
  requiredHardwarePorts: ('camera-io' | 'mic-io')[];
  endpoints: {
    health: string;
    capabilities: string;
    encodeVisual: string;
    encodeDelta: string;
    encodeAudio: string;
    decode: string;
  };
  geminiConfigured: boolean;
  models: {
    visionSemantic: string;
    audioTranscribe: string;
    audioSemantic: string;
    audioSynthesize: string;
  };
}
