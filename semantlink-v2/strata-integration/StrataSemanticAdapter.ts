/**
 * Reference Adapter for Strata `src/transport/StrataClient.ts` <-> SemantLink v2.
 *
 * Matches the exact types, `CentralApplicationBrain`, `encodeStrataFrame`, and
 * `PathSlot` interfaces observed in `StrataClient.ts`.
 * Drop these methods directly into `StrataTransportClient` (and the `semantic-stream`
 * handler into Strata `server.ts`) to complete Stage 2 integration.
 */

import type { StrataLinkHint } from '../packages/semantlink-core/types.ts';

export type BrainOperationalMode = 'normal' | 'congested' | 'degraded' | 'survival';

/**
 * Maps Strata's live `CentralApplicationBrain` state to SemantLink v2's
 * adaptive quantization hint (`StrataLinkHint`), so degraded/congested paths
 * automatically drop from 16-bit -> 12-bit -> 8-bit coordinates.
 */
export function buildStrataLinkHint(
  operationalMode: BrainOperationalMode,
  availableTransportPaths: number,
  effectiveCapacityKbps?: number
): StrataLinkHint {
  if (availableTransportPaths === 0 || operationalMode === 'survival') {
    return {
      operationalMode: 'survival',
      preferredQuantizationBits: 8,
      effectiveCapacityKbps,
    };
  }
  if (operationalMode === 'degraded' || availableTransportPaths === 1) {
    return {
      operationalMode: 'degraded',
      preferredQuantizationBits: 8,
      effectiveCapacityKbps,
    };
  }
  if (operationalMode === 'congested') {
    return {
      operationalMode: 'congested',
      preferredQuantizationBits: 12,
      effectiveCapacityKbps,
    };
  }
  return {
    operationalMode: 'normal',
    preferredQuantizationBits: 12,
    effectiveCapacityKbps,
  };
}

/**
 * Exact code additions for Strata's `src/transport/StrataClient.ts`:
 *
 * 1. In `ServerSessionState.streams[].kind`:
 *    kind: 'file' | 'audio' | 'datagram' | 'semantic-stream';
 *
 * 2. Add `pendingBinaryOutbox: Array<{ streamId: number; payload: Uint8Array; mirror: boolean; queuedAt: number }> = [];`
 *    and `private semanticSeq = 0;` + `private semanticStreamInitialized = false;`.
 *
 * 3. Add hardware admission helpers mirroring `claimVoiceRecordingPort()`:
 *
 *    public claimCameraPort(): { allowed: boolean; reason: string } {
 *      const res = this.brain.requestAdmission(
 *        { opId: 'camera-capture', kind: 'semantic-stream', label: 'Camera / Visual Semantic Capture' },
 *        this.paths,
 *        this.serverIntrospection
 *      );
 *      this.logEvent('autopilot', `Central Brain [${res.outcome.toUpperCase()}]: ${res.reason}`);
 *      this.emit();
 *      return { allowed: res.allowed, reason: res.reason };
 *    }
 *
 *    public releaseCameraPort() {
 *      this.brain.releaseOperation('camera-capture');
 *      this.emit();
 *    }
 *
 * 4. Add `getSemantLinkHint(): StrataLinkHint`:
 *    Returns `buildStrataLinkHint(brainSnap.operationalMode, brainSnap.resourceHeadroom.availableTransportPaths)`.
 *
 * 5. Add `sendSemanticPacket(payload: Uint8Array, options?: { streamId?: number; mirror?: boolean })`:
 *    - Reserves `streamId = options?.streamId ?? 2` as `kind: 'semantic-stream'`.
 *    - Ensures `POST /api/strata/stream/init` has registered `streamId=2` with `kind: 'semantic-stream'` once per CID.
 *    - Encodes `FrameType.DATA` with `fecK: 0, shardIndex: 0, originalLen: payload.byteLength, payload`.
 *    - If `mirror !== false && active.length >= 2`, sends `FrameType.MIRROR_DUP` on a second path for 0-ms loss recovery.
 *    - If `active.length === 0`, queues binary `payload` into `pendingBinaryOutbox` and flushes in `drainPendingOutbox()`.
 *
 * 6. In `openWebSocketPath` -> `ws.onmessage`:
 *    Add `else if (msg.kind === 'semantic-frame')` to deliver `{ streamId, seq, pathSlot, recoveredByFec, payloadBase64 }`
 *    to registered semantic frame subscribers without UTF-8 conversion.
 */
export const SEMANTIC_STREAM_DEFAULT_ID = 2;
