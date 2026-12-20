/**
 * Canonical Adapter & Shared Contract Constants for Strata <-> SemantLink v2
 * (Contract v1.1.0 — see INTEGRATION_CONTRACT_v1_1.md).
 */

import type { QuantizationBits, StrataLinkHint } from '../packages/semantlink-core/types.ts';

export const INTEGRATION_CONTRACT_VERSION = '1.1.0';

/** Reserved persistent semantic-stream ID range (zero overlap with 0=PROBE, 1=datagram, 10+=file/audio, 8800=TUN). */
export const SEMANTIC_STREAM_MIN_ID = 2;
export const SEMANTIC_STREAM_MAX_ID = 9;
export const SEMANTIC_STREAM_DEFAULT_ID = 2;

/** Sliding-window and FEC resource bounds per semantic-stream. */
export const SEMANTIC_WINDOW_MAX_FRAMES = 256;
export const SEMANTIC_WINDOW_MAX_BYTES = 4 * 1024 * 1024; // 4 MB
export const SEMANTIC_FEC_MAX_BLOCKS = 64;
export const SEMANTIC_SEEN_KEYS_MAX = 12000;
export const PLI_MIN_INTERVAL_MS = 500;

export type BrainOperationalMode = 'normal' | 'congested' | 'degraded' | 'survival';
export type StrataCentralBrainMode =
  | 'nominal'
  | 'degraded-multi-path'
  | 'single-path-constrained'
  | 'offline-buffering';

export type PliReason = 'missing-keyframe' | 'decode-error' | 'late-join';

export interface StrataTelemetryMessage {
  kind: 'telemetry';
  contractVersion?: string;
  operationalMode: StrataCentralBrainMode | BrainOperationalMode;
  recommendedQuantizationBits: number;
  activePathCount: number;
  estimatedLossPct?: number;
  avgRttMs?: number;
  fecRecoveredTotal?: number;
  timestampMs?: number;
}

export interface StrataSemanticFrameMessage {
  kind: 'semantic-frame';
  contractVersion?: string;
  streamId: number;
  seq: number;
  pathSlot: number;
  magic: 'SL' | 'SD' | 'SA' | 'SE';
  recoveredByFec: boolean;
  receivedAt: number;
  payloadBase64: string;
}

export interface StrataPliMessage {
  kind: 'pli';
  contractVersion?: string;
  streamId: number;
  missingBaseSeq: number;
  lastGoodSeq: number;
  reason: PliReason;
}

export function isValidSemanticStreamId(streamId: number): boolean {
  return (
    Number.isInteger(streamId) &&
    streamId >= SEMANTIC_STREAM_MIN_ID &&
    streamId <= SEMANTIC_STREAM_MAX_ID
  );
}

export function mapStrataBrainModeToSemantLink(
  mode: string | undefined | null
): BrainOperationalMode {
  switch (mode) {
    case 'nominal':
    case 'normal':
      return 'normal';
    case 'degraded-multi-path':
    case 'congested':
      return 'congested';
    case 'single-path-constrained':
    case 'degraded':
      return 'degraded';
    case 'offline-buffering':
    case 'survival':
      return 'survival';
    default:
      return 'congested';
  }
}

/**
 * Maps Strata's live `CentralApplicationBrain` state to SemantLink v2's
 * adaptive quantization hint (`StrataLinkHint`), preserving 16-bit headroom in
 * normal mode while stepping down to 12-bit (congested) and 8-bit (degraded/survival).
 */
export function buildStrataLinkHint(
  operationalMode: BrainOperationalMode | StrataCentralBrainMode,
  availableTransportPaths: number,
  effectiveCapacityKbps?: number
): StrataLinkHint {
  const normalized = mapStrataBrainModeToSemantLink(operationalMode);
  if (availableTransportPaths === 0 || normalized === 'survival') {
    return {
      operationalMode: 'survival',
      preferredQuantizationBits: 8,
      effectiveCapacityKbps,
    };
  }
  if (normalized === 'degraded' || availableTransportPaths === 1) {
    return {
      operationalMode: 'degraded',
      preferredQuantizationBits: 8,
      effectiveCapacityKbps,
    };
  }
  if (normalized === 'congested') {
    return {
      operationalMode: 'congested',
      preferredQuantizationBits: 12,
      effectiveCapacityKbps,
    };
  }
  return {
    operationalMode: 'normal',
    effectiveCapacityKbps,
  };
}

export function recommendedQuantizationForMode(
  operationalMode: BrainOperationalMode | StrataCentralBrainMode,
  availableTransportPaths: number
): QuantizationBits {
  const hint = buildStrataLinkHint(operationalMode, availableTransportPaths);
  if (hint.preferredQuantizationBits) return hint.preferredQuantizationBits;
  return hint.operationalMode === 'congested' ? 12 : 16;
}
