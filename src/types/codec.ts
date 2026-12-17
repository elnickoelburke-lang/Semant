export type QuantizationBits = 8 | 12 | 16;
export type CodecEngineMode = 'offline-edge' | 'cloud-gemini';

export interface SafetyAnomalyRegion {
  id: string;
  bbox: [number, number, number, number];
  score: number;
  reason: string;
}

export interface SafetyLayerProof {
  microThumbnailDataUrl: string;
  microThumbnailBytes: number;
  anomalies: SafetyAnomalyRegion[];
  coveragePct: number;
}

export interface SemanticEntity {
  id: string;
  numericId?: number;
  label: string;
  category:
    | 'vehicle'
    | 'person'
    | 'structure'
    | 'equipment'
    | 'terrain'
    | 'roadway'
    | 'hazard'
    | 'marker'
    | 'other';
  /** Normalized [x, y, w, h] in 0..1 */
  bbox: [number, number, number, number];
  headingDeg: number;
  /** Normalized motion estimate [vx, vy] per second */
  velocity: [number, number];
  primaryColor: string;
  secondaryColor: string;
  confidence: number;
  priority: 'critical' | 'high' | 'background';
  detail: string;
}

export interface SemanticStructure {
  id?: number;
  label: string;
  kind: 'road' | 'water' | 'terrain' | 'building' | 'conveyor' | 'crosswalk' | 'horizon' | 'surface';
  color: string;
  /** Normalized polygon or polyline points [x, y] */
  points: [number, number][];
  strokeWidth?: number;
}

export interface SemanticScenePacket {
  packetId: string;
  streamSeq?: number;
  timestampIso: string;
  sceneType: string;
  summary: string;
  camera: {
    vantage: string;
    pitchDeg: number;
    fovDeg: number;
    horizonY: number;
  };
  palette: {
    skyTop: string;
    skyBottom: string;
    groundPrimary: string;
    groundSecondary: string;
    surfacePrimary: string;
    accent: string;
    lightingKelvin: number;
  };
  structures: SemanticStructure[];
  entities: SemanticEntity[];
}

export interface QuantizationMetricsSummary {
  meanEntityIou: number;
  minEntityIou: number;
  maxCenterErrorPx: number;
  matchedEntities: number;
  totalEntities: number;
}

export interface VisualEncodeResponse {
  packet: SemanticScenePacket;
  semanticSvg: string;
  reconstructedImageDataUrl: string;
  decoderModel: string;
  codecVersion?: 2;
  engineMode?: CodecEngineMode;
  streamSeq?: number;
  crc32Verified?: boolean;
  quantizationMetrics?: QuantizationMetricsSummary;
  safetyLayer?: SafetyLayerProof;
  metrics: {
    width: number;
    height: number;
    rawRgbBytes: number;
    estimatedJpegBytes: number;
    measuredInputImageBytes?: number;
    jsonPacketBytes: number;
    binarySsvBytes: number;
    fecProtectedBytes: number;
    strataFramedBytes?: number;
    compressionVsRaw: number;
    compressionVsJpeg: number;
    encodeLatencyMs: number;
    binaryEncodeMs?: number;
    decodeLatencyMs: number;
    quantizationBits: QuantizationBits;
  };
  binaryBase64?: string;
  binaryHex: string;
  packetSegments: {
    label: string;
    byteStart: number;
    byteLength: number;
    tone: 'header' | 'camera' | 'geometry' | 'entities' | 'fec' | 'delta' | 'audio' | 'integrity';
    description: string;
  }[];
}

export interface DeltaEntityChange {
  id: string;
  numericId?: number;
  label: string;
  action: 'moved' | 'entered' | 'exited' | 'state_changed';
  prevBbox: [number, number, number, number];
  nextBbox: [number, number, number, number];
  deltaVec: [number, number];
  deltaHeadingDeg: number;
  color: string;
  note: string;
}

export interface DeltaEncodeResponse {
  deltaPacket: {
    deltaId: string;
    streamSeq?: number;
    baseKeyframeSeq?: number;
    summary: string;
    unchangedAreaPct: number;
    lightingShiftKelvin: number;
    cameraPan: [number, number];
    changes: DeltaEntityChange[];
  };
  reconstructedSvg: string;
  reconstructedImageDataUrl: string;
  decoderModel: string;
  codecVersion?: 2;
  engineMode?: CodecEngineMode;
  crc32Verified?: boolean;
  safetyLayer?: SafetyLayerProof;
  metrics: {
    rawFrameBBytes: number;
    estimatedH264PFrameBytes: number;
    measuredFrameBBytes?: number;
    jsonDeltaBytes: number;
    binaryDeltaBytes: number;
    fecProtectedBytes: number;
    strataFramedBytes?: number;
    compressionVsRaw: number;
    compressionVsH264: number;
    encodeLatencyMs: number;
    decodeLatencyMs: number;
  };
  binaryBase64?: string;
  binaryHex: string;
  autoBaseKeyframe?: {
    binaryBase64: string;
    streamSeq: number;
    safetyLayer?: SafetyLayerProof;
  };
}

export type VoiceProfile = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';

export interface AudioSemanticPacket {
  packetId: string;
  streamSeq?: number;
  meaningText: string;
  intent: string;
  prosodyStyle: string;
  voiceName: VoiceProfile;
  urgency: 'routine' | 'elevated' | 'critical';
  speakingRateWpm: number;
  backgroundNoiseSuppressedDb: number;
}

export interface AudioCodecResponse {
  packet: AudioSemanticPacket;
  reconstructedAudioBase64: string;
  reconstructedMimeType: string;
  codecVersion?: 2;
  engineMode?: CodecEngineMode;
  crc32Verified?: boolean;
  metrics: {
    durationSec: number;
    rawPcmBytes: number;
    conventionalCodecBytes: number;
    measuredSourceAudioBytes?: number | null;
    semanticBinaryBytes: number;
    fecProtectedBytes: number;
    strataFramedBytes?: number;
    rawBitrateKbps: number;
    semanticBitrateKbps: number;
    compressionVsRaw: number;
    capacityMultiplier: number;
    encodeLatencyMs: number;
    decodeLatencyMs?: number;
  };
  binaryBase64?: string;
  binaryHex: string;
}

export interface RFChannelConfig {
  bandwidthKbps: number;
  snrDb: number;
  activeTowerUsers: number;
  spectrumSliceMhz: number;
  quantizationBits: QuantizationBits;
}

export interface BenchmarkRun {
  id: string;
  timestamp: string;
  mode: 'Visual' | 'Delta' | 'Audio';
  sourceName: string;
  rawBytes: number;
  conventionalBytes: number;
  semanticBytes: number;
  compressionVsConventional: number;
  capacityMultiplier: number;
  snrDb: number;
  latencyMs: number;
  isReference?: boolean;
}
