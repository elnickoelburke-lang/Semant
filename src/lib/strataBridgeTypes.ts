import type { QuantizationBits } from '../types/codec';

export type StrataBridgeMode = 'local' | 'remote';
export type StrataDispatchPolicy = 'mirror' | 'fec';
export type StrataBrainMode = 'normal' | 'congested' | 'degraded' | 'survival';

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
  keyIdHex: string | null;
  remoteSha256Verified: boolean | null;
  roundTripMs: number;
  decodeMs: number;
  summary: string;
}

export interface StrataBridgeStatus {
  connected: boolean;
  mode: StrataBridgeMode;
  strataUrl: string;
  cid: string | null;
  clientIp: string | null;
  operationalMode: StrataBrainMode;
  recommendedQuantizationBits: QuantizationBits;
  activePathCount: number;
  encryptionEnabled: boolean;
  encryptionCipher: 'AES-256-GCM';
  keyIdHex: string;
  paths: StrataPathStatus[];
  totals: {
    semanticFramesSent: number;
    strataFramesSent: number;
    wireBytesSent: number;
    duplicatesDeduped: number;
    fecRecovered: number;
    crcErrors: number;
    encryptedFramesVerified: number;
    remoteSha256Verified: number;
  };
  recentFrames: StrataTransmittedFrameLog[];
  lastError: string | null;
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
