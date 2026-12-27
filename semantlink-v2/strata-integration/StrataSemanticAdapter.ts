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
  kind?: 'telemetry';
  type?: 'telemetry';
  contractVersion?: string;
  operationalMode?: StrataCentralBrainMode | BrainOperationalMode | string;
  mode?: StrataCentralBrainMode | BrainOperationalMode | string;
  recommendedQuantizationBits: number;
  activePathCount?: number;
  activePaths?: number;
  estimatedLossPct?: number;
  avgRttMs?: number;
  rttMs?: number;
  throughputKbps?: number;
  fecRecoveredTotal?: number;
  timestampMs?: number;
}

export interface StrataSemanticFrameMessage {
  kind?: 'semantic-frame';
  type?: 'semantic-frame';
  contractVersion?: string;
  streamId: number;
  seq?: number;
  chunkIdx?: number;
  totalBytes?: number;
  pathSlot: number;
  magic: 'SL' | 'SD' | 'SA' | 'SE';
  recoveredByFec?: boolean;
  fecRecovered?: boolean;
  receivedAt?: number;
  receivedAtMs?: number;
  payloadBase64: string;
}

export interface StrataPliMessage {
  kind?: 'pli';
  type?: 'pli';
  contractVersion?: string;
  streamId: number;
  missingBaseSeq?: number;
  lastGoodSeq?: number;
  reason: PliReason;
  requestedAtMs?: number;
}

export interface NormalizedStrataTelemetry {
  contractVersion: string;
  operationalMode: BrainOperationalMode;
  recommendedQuantizationBits: number;
  activePathCount?: number;
  estimatedLossPct?: number;
  avgRttMs?: number;
  throughputKbps?: number;
  fecRecoveredTotal?: number;
  timestampMs: number;
}

export interface NormalizedStrataSemanticFrame {
  contractVersion: string;
  streamId: number;
  seq: number;
  pathSlot: number;
  magic: 'SL' | 'SD' | 'SA' | 'SE';
  recoveredByFec: boolean;
  receivedAtMs: number;
  payloadBase64: string;
}

export interface NormalizedStrataPli {
  contractVersion: string;
  streamId: number;
  missingBaseSeq: number;
  lastGoodSeq: number;
  reason: PliReason;
  requestedAtMs: number;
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
    case 'dual-active':
      return 'normal';
    case 'degraded-multi-path':
    case 'congested':
    case 'handover':
    case 'satcom-handoff':
      return 'congested';
    case 'single-path-constrained':
    case 'degraded':
      return 'degraded';
    case 'offline-buffering':
    case 'survival':
    case 'emergency':
      return 'survival';
    default:
      return 'congested';
  }
}

/**
 * Normalizes a `/ws/strata` or `/api/strata/introspect` telemetry payload across
 * both `type` (Strata Phase 3A) and `kind` (Contract v1.1) discriminators.
 */
export function normalizeStrataTelemetryMessage(
  raw: Record<string, unknown>
): NormalizedStrataTelemetry | null {
  const discriminator = raw.type ?? raw.kind;
  const hasTelemetryFields =
    typeof raw.recommendedQuantizationBits === 'number' ||
    typeof raw.operationalMode === 'string' ||
    typeof raw.mode === 'string';
  if (discriminator && discriminator !== 'telemetry') return null;
  if (!discriminator && !hasTelemetryFields) return null;

  const rawMode =
    typeof raw.operationalMode === 'string'
      ? raw.operationalMode
      : typeof raw.mode === 'string'
        ? raw.mode
        : undefined;
  const activePaths =
    typeof raw.activePathCount === 'number' && Number.isFinite(raw.activePathCount)
      ? Math.max(0, Math.round(raw.activePathCount))
      : typeof raw.activePaths === 'number' && Number.isFinite(raw.activePaths)
        ? Math.max(0, Math.round(raw.activePaths))
        : undefined;
  const avgRttMs =
    typeof raw.avgRttMs === 'number' && Number.isFinite(raw.avgRttMs)
      ? raw.avgRttMs
      : typeof raw.rttMs === 'number' && Number.isFinite(raw.rttMs)
        ? raw.rttMs
        : undefined;
  const recBits =
    typeof raw.recommendedQuantizationBits === 'number' &&
    Number.isFinite(raw.recommendedQuantizationBits)
      ? raw.recommendedQuantizationBits
      : 16;

  return {
    contractVersion:
      typeof raw.contractVersion === 'string' ? raw.contractVersion : INTEGRATION_CONTRACT_VERSION,
    operationalMode: mapStrataBrainModeToSemantLink(rawMode),
    recommendedQuantizationBits: recBits,
    activePathCount: activePaths,
    estimatedLossPct:
      typeof raw.estimatedLossPct === 'number' && Number.isFinite(raw.estimatedLossPct)
        ? raw.estimatedLossPct
        : undefined,
    avgRttMs,
    throughputKbps:
      typeof raw.throughputKbps === 'number' && Number.isFinite(raw.throughputKbps)
        ? raw.throughputKbps
        : undefined,
    fecRecoveredTotal:
      typeof raw.fecRecoveredTotal === 'number' && Number.isFinite(raw.fecRecoveredTotal)
        ? raw.fecRecoveredTotal
        : undefined,
    timestampMs:
      typeof raw.timestampMs === 'number' && Number.isFinite(raw.timestampMs)
        ? raw.timestampMs
        : Date.now(),
  };
}

/**
 * Normalizes a `/ws/strata` pushed `semantic-frame` payload across both
 * Strata Phase 3A (`type`, `chunkIdx`, `fecRecovered`, `receivedAtMs`) and
 * Contract v1.1 (`kind`, `seq`, `recoveredByFec`, `receivedAt`) field names.
 */
export function normalizeStrataSemanticFrameMessage(
  raw: Record<string, unknown>
): NormalizedStrataSemanticFrame | null {
  const discriminator = raw.type ?? raw.kind;
  if (discriminator !== 'semantic-frame') return null;
  if (typeof raw.streamId !== 'number' || typeof raw.payloadBase64 !== 'string') return null;
  const magic = raw.magic;
  if (magic !== 'SL' && magic !== 'SD' && magic !== 'SA' && magic !== 'SE') return null;

  const seq =
    typeof raw.seq === 'number' && Number.isFinite(raw.seq)
      ? raw.seq
      : typeof raw.chunkIdx === 'number' && Number.isFinite(raw.chunkIdx)
        ? raw.chunkIdx
        : 0;
  const receivedAtMs =
    typeof raw.receivedAtMs === 'number' && Number.isFinite(raw.receivedAtMs)
      ? raw.receivedAtMs
      : typeof raw.receivedAt === 'number' && Number.isFinite(raw.receivedAt)
        ? raw.receivedAt
        : Date.now();

  return {
    contractVersion:
      typeof raw.contractVersion === 'string' ? raw.contractVersion : INTEGRATION_CONTRACT_VERSION,
    streamId: raw.streamId,
    seq,
    pathSlot: typeof raw.pathSlot === 'number' && Number.isFinite(raw.pathSlot) ? raw.pathSlot : 0,
    magic,
    recoveredByFec: Boolean(raw.fecRecovered ?? raw.recoveredByFec),
    receivedAtMs,
    payloadBase64: raw.payloadBase64,
  };
}

/**
 * Normalizes an incoming `/ws/strata` `pli` control message across both `type` and `kind`.
 */
export function normalizeStrataPliMessage(
  raw: Record<string, unknown>
): NormalizedStrataPli | null {
  const discriminator = raw.type ?? raw.kind;
  if (discriminator !== 'pli') return null;
  if (typeof raw.streamId !== 'number') return null;
  const reason: PliReason =
    raw.reason === 'decode-error' || raw.reason === 'late-join' ? raw.reason : 'missing-keyframe';

  return {
    contractVersion:
      typeof raw.contractVersion === 'string' ? raw.contractVersion : INTEGRATION_CONTRACT_VERSION,
    streamId: raw.streamId,
    missingBaseSeq:
      typeof raw.missingBaseSeq === 'number' && Number.isFinite(raw.missingBaseSeq)
        ? Math.max(0, Math.floor(raw.missingBaseSeq))
        : 0,
    lastGoodSeq:
      typeof raw.lastGoodSeq === 'number' && Number.isFinite(raw.lastGoodSeq)
        ? Math.max(0, Math.floor(raw.lastGoodSeq))
        : 0,
    reason,
    requestedAtMs:
      typeof raw.requestedAtMs === 'number' && Number.isFinite(raw.requestedAtMs)
        ? raw.requestedAtMs
        : Date.now(),
  };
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
