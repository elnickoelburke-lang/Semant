import type { QuantizationBits } from '../types/codec';

export type StrataBridgeMode = 'local' | 'remote';
export type StrataDispatchPolicy = 'mirror' | 'fec';
export type StrataBrainMode = 'normal' | 'congested' | 'degraded' | 'survival';

export interface StrataLinkHint {
  operationalMode?: StrataBrainMode;
  effectiveCapacityKbps?: number;
  preferredQuantizationBits?: QuantizationBits;
}

export interface StrataPathStatus {
  slot: 0 | 1 | 2;
  id: string;
  label: string;
  transport: string;
  connected: boolean;
  severed: boolean;
  rttMs: number | null;
  framesSent: number;
  bytesSent: number;
  errors: number;
}

export interface StrataTransmittedFrameLog {
  id: string;
  timestampIso: string;
  magic: 'SL' | 'SD' | 'SA';
  streamId: number;
  streamSeq: number;
  policy: StrataDispatchPolicy;
  semanticPayloadBytes: number;
  strataTotalWireBytes: number;
  framesEmitted: number;
  pathsUsed: number[];
  droppedPathSimulated: number | null;
  deduped: boolean;
  fecRecovered: boolean;
  crc32Verified: boolean;
  encrypted: boolean;
  remoteSha256Verified: boolean | null;
  roundTripMs: number;
  decodeMs: number;
  summary: string;
}

export type StrataSemanticStreamMode =
  | 'local-concentrator'
  | 'persistent-semantic-stream'
  | 'file-fallback';

export interface StrataPliRequest {
  streamId: number;
  missingBaseSeq: number;
  lastGoodSeq: number;
  reason: 'missing-keyframe' | 'decode-error' | 'late-join';
}

export interface StrataBridgeStatus {
  connected: boolean;
  mode: StrataBridgeMode;
  strataUrl: string;
  cid: string | null;
  clientIp: string | null;
  contractVersion?: string;
  semanticStreamMode?: StrataSemanticStreamMode;
  semanticStreamId?: number;
  telemetrySource?: 'strata-live' | 'local-heuristic';
  estimatedLossPct?: number | null;
  lastTelemetryAt?: string | null;
  pliRequestsHandled?: number;
  lastPliAt?: string | null;
  operationalMode: StrataBrainMode;
  recommendedQuantizationBits: QuantizationBits;
  activePathCount: number;
  encryptionEnabled: boolean;
  keyFingerprint: string | null;
  connectedReceivers: number;
  paths: StrataPathStatus[];
  totals: {
    semanticFramesSent: number;
    strataFramesSent: number;
    wireBytesSent: number;
    duplicatesDeduped: number;
    fecRecovered: number;
    crcErrors: number;
    remoteSha256Verified: number;
    encryptedFramesSent: number;
  };
  recentFrames: StrataTransmittedFrameLog[];
  lastError: string | null;
}

export interface DecodedReceiverAudioEvent {
  meaningText: string;
  urgency: 'routine' | 'elevated' | 'critical';
  voiceName: string;
  speakingRateWpm: number;
  prosodyStyle: string;
}

export interface StrataLiveBroadcastEvent {
  eventId: string;
  cid: string;
  timestampIso: string;
  magic: 'SL' | 'SD' | 'SA';
  streamSeq: number;
  entry: StrataTransmittedFrameLog;
  reconstructedSvg?: string;
  safetyLayer?: {
    microThumbnailDataUrl: string;
    microThumbnailBytes: number;
    anomalies: Array<{
      id: string;
      bbox: [number, number, number, number];
      score: number;
      reason: string;
    }>;
    coveragePct: number;
  };
  decodedAudio?: DecodedReceiverAudioEvent;
}

export interface StrataReceiverInitPayload {
  cid: string;
  connectedReceivers: number;
  status: StrataBridgeStatus;
  latestVisualEvent: StrataLiveBroadcastEvent | null;
  recentAudioEvents: StrataLiveBroadcastEvent[];
}

export interface StrataTransmitResult {
  ok: boolean;
  entry: StrataTransmittedFrameLog;
  status: StrataBridgeStatus;
  reconstructedSvg?: string;
}

export interface StrataSelfTestCheck {
  id: string;
  name: string;
  passed: boolean;
  durationMs: number;
  detail: string;
}

export interface StrataSelfTestResult {
  ok: boolean;
  mode: StrataBridgeMode;
  checks: StrataSelfTestCheck[];
  status: StrataBridgeStatus;
}
