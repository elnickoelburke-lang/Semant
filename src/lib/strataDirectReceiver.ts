import {
  MissingBaseKeyframeError,
  SceneStateStore,
  decodeSemanticFrame,
  peekFrameMagic,
  renderSceneSvg,
} from '../../semantlink-v2/packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  SceneState,
} from '../../semantlink-v2/packages/semantlink-core/index.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  SEMANTIC_SEEN_KEYS_MAX,
  SEMANTIC_STREAM_DEFAULT_ID,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import type {
  NormalizedStrataSemanticFrame,
  NormalizedStrataTelemetry,
  PliReason,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import {
  decodeBase64ToBytes,
  decryptSeV1PayloadBrowser,
  isSeV1EncryptedPayload,
} from './browserWireCrypto.ts';
import {
  StrataDirectTransport,
} from './strataDirectTransport.ts';
import type {
  DirectTransportState,
  StrataDirectTransportConfig,
} from './strataDirectTransport.ts';
import type {
  DecodedReceiverAudioEvent,
  StrataLiveBroadcastEvent,
  StrataTransmittedFrameLog,
} from './strataBridgeTypes.ts';

/**
 * Independent Device 2 Semantic Reconstruction & State Engine.
 *
 * Operates completely independently of Device 1:
 * - Connects directly to Strata `/ws/strata` via `StrataDirectTransport`
 * - Decrypts `SE v1` AES-256-GCM frames locally via `browserWireCrypto`
 * - Decodes raw `SL`, `SD`, and `SA` frames locally via `semantlink-core`
 * - Maintains independent `SceneStateStore`, sequence cursor, and anti-replay table
 * - Automatically detects missing base keyframes (`MissingBaseKeyframeError`) and
 *   issues authenticated, rate-limited PLI requests over `/ws/strata`
 * - Safely quarantines malformed, tampered, or replayed frames without crashing
 */

export const MAX_SEMANTIC_FRAME_BYTES = 65535;

export interface StrataDirectReceiverConfig extends StrataDirectTransportConfig {
  /** Shared SE v1 AES-256-GCM passphrase (optional if stream is unencrypted). */
  passphrase?: string;
  /** Optional override for max SceneStateStore keyframes retained locally. */
  maxKeyframes?: number;
}

export interface DirectReceiverStats {
  contractVersion: string;
  cid: string;
  streamId: number;
  transportState: DirectTransportState;
  framesReceived: number;
  framesDecrypted: number;
  visualKeyframesDecoded: number;
  visualDeltasDecoded: number;
  audioFramesDecoded: number;
  cursorFramesRecovered: number;
  duplicatesRejected: number;
  malformedRejected: number;
  decryptFailures: number;
  pliRequestsSent: number;
  lastGoodSeq: number;
  lastKeyframeSeq: number | null;
  lastMissingBaseSeq: number | null;
  telemetry: NormalizedStrataTelemetry | null;
}

export interface DirectDecodedFrameEvent {
  broadcast: StrataLiveBroadcastEvent;
  source: 'ws' | 'cursor';
  sceneState?: SceneState;
  audioFrame?: AudioFrameV2;
  encrypted: boolean;
  stats: DirectReceiverStats;
}

export interface StrataDirectReceiverCallbacks {
  onStateChange?: (state: DirectTransportState, info?: { attempt?: number; detail?: string }) => void;
  onDecodedFrame?: (event: DirectDecodedFrameEvent) => void;
  onTelemetry?: (telemetry: NormalizedStrataTelemetry, stats: DirectReceiverStats) => void;
  onPliSent?: (pli: {
    streamId: number;
    missingBaseSeq: number;
    lastGoodSeq: number;
    reason: PliReason;
  }) => void;
  onWarningOrError?: (err: { code: string; message: string; fatal?: boolean }) => void;
}

export class StrataDirectReceiver {
  private readonly transport: StrataDirectTransport;
  private readonly sceneStore: SceneStateStore;
  private readonly callbacks: StrataDirectReceiverCallbacks;
  private readonly cid: string;
  private readonly streamId: number;
  private passphrase: string;

  /** Bounded FIFO anti-replay table (`<= 12,000` keys). */
  private readonly seenKeys = new Set<string>();
  /** Serial processing promise chain so async WebCrypto decryption preserves strict frame order. */
  private processingQueue: Promise<void> = Promise.resolve();

  private stats: DirectReceiverStats;
  private latestScene: SceneState | null = null;

  constructor(config: StrataDirectReceiverConfig, callbacks: StrataDirectReceiverCallbacks = {}) {
    this.callbacks = callbacks;
    this.passphrase = (config.passphrase ?? '').trim();
    this.sceneStore = new SceneStateStore(config.maxKeyframes ?? 256);

    this.transport = new StrataDirectTransport(config, {
      onStateChange: (state, info) => {
        this.stats.transportState = state;
        this.callbacks.onStateChange?.(state, info);
      },
      onSemanticFrame: (frame, source) => {
        this.enqueueFrame(frame, source);
      },
      onTelemetry: (telemetry) => {
        this.stats.telemetry = telemetry;
        this.callbacks.onTelemetry?.(telemetry, this.getStats());
      },
      onPliSent: (pli) => {
        this.stats.pliRequestsSent += 1;
        this.callbacks.onPliSent?.(pli);
      },
      onError: (err) => {
        this.callbacks.onWarningOrError?.(err);
      },
    });

    const info = this.transport.getSessionInfo();
    this.cid = info.cid;
    this.streamId = info.streamId ?? SEMANTIC_STREAM_DEFAULT_ID;
    this.stats = {
      contractVersion: INTEGRATION_CONTRACT_VERSION,
      cid: this.cid,
      streamId: this.streamId,
      transportState: 'disconnected',
      framesReceived: 0,
      framesDecrypted: 0,
      visualKeyframesDecoded: 0,
      visualDeltasDecoded: 0,
      audioFramesDecoded: 0,
      cursorFramesRecovered: 0,
      duplicatesRejected: 0,
      malformedRejected: 0,
      decryptFailures: 0,
      pliRequestsSent: 0,
      lastGoodSeq: 0,
      lastKeyframeSeq: null,
      lastMissingBaseSeq: null,
      telemetry: null,
    };
  }

  public setPassphrase(nextPassphrase: string): void {
    this.passphrase = nextPassphrase.trim();
  }

  public connect(): void {
    this.transport.connect();
  }

  public disconnect(): void {
    this.transport.disconnect();
  }

  public getStats(): DirectReceiverStats {
    return {
      ...this.stats,
      telemetry: this.stats.telemetry ? { ...this.stats.telemetry } : null,
    };
  }

  public getLatestScene(): SceneState | null {
    return this.latestScene;
  }

  /** Wait until all currently queued frames have finished async decryption and decoding. */
  public async flushQueue(): Promise<void> {
    await this.processingQueue;
  }

  /** Trigger an explicit authenticated HTTP cursor pull for missed frames. */
  public async syncMissedFrames(afterSeq?: number): Promise<{
    ok: boolean;
    status: number;
    fetchedCount: number;
    error?: string;
  }> {
    const res = await this.transport.fetchMissedFramesFromCursor(afterSeq);
    await this.flushQueue();
    return res;
  }

  /** Trigger an explicit authenticated, rate-limited PLI request to Strata. */
  public requestPli(
    reason: PliReason = 'missing-keyframe',
    missingBaseSeq?: number
  ): { sent: boolean; rateLimited?: boolean; reason?: string } {
    return this.transport.sendPli({
      missingBaseSeq: missingBaseSeq ?? this.stats.lastMissingBaseSeq ?? 0,
      lastGoodSeq: this.stats.lastGoodSeq,
      reason,
    });
  }

  /**
   * Direct frame ingestion helper (also exercised by offline/local tests or cursor pull).
   */
  public enqueueFrame(frame: NormalizedStrataSemanticFrame, source: 'ws' | 'cursor'): void {
    this.processingQueue = this.processingQueue
      .then(() => this.processNormalizedFrame(frame, source))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : 'Unexpected frame processing failure.';
        this.callbacks.onWarningOrError?.({ code: 'FRAME_QUEUE_ERROR', message: msg });
      });
  }

  private hasFrameKey(key: string): boolean {
    return this.seenKeys.has(key);
  }

  private rememberFrameKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      return false;
    }
    this.seenKeys.add(key);
    if (this.seenKeys.size > SEMANTIC_SEEN_KEYS_MAX) {
      const oldest = this.seenKeys.values().next().value;
      if (oldest) this.seenKeys.delete(oldest);
    }
    return true;
  }

  private async processNormalizedFrame(
    frame: NormalizedStrataSemanticFrame,
    source: 'ws' | 'cursor'
  ): Promise<void> {
    const t0 = performance.now();

    // 1. Strict stream isolation
    if (frame.streamId !== this.streamId) {
      this.stats.malformedRejected += 1;
      return;
    }

    // 2. Decode base64 safely and enforce wire size bounds
    let rawBytes: Uint8Array;
    try {
      rawBytes = decodeBase64ToBytes(frame.payloadBase64);
    } catch (err) {
      this.stats.malformedRejected += 1;
      this.callbacks.onWarningOrError?.({
        code: 'MALFORMED_BASE64',
        message: err instanceof Error ? err.message : 'Malformed base64 semantic frame.',
      });
      return;
    }

    if (rawBytes.byteLength < 4 || rawBytes.byteLength > MAX_SEMANTIC_FRAME_BYTES) {
      this.stats.malformedRejected += 1;
      this.callbacks.onWarningOrError?.({
        code: 'INVALID_FRAME_SIZE',
        message: `Rejected semantic frame with invalid size (${rawBytes.byteLength} bytes).`,
      });
      return;
    }

    // Reject already-accepted frames before decryption or state mutation, but do
    // not reserve a new key until processing succeeds. This keeps failed frames
    // retryable without allowing duplicate deltas to be applied twice.
    const dedupKey = `${frame.streamId}:${frame.seq}:${frame.magic}:${rawBytes.byteLength}`;
    if (this.hasFrameKey(dedupKey)) {
      this.stats.duplicatesRejected += 1;
      return;
    }

    // 4. Local SE v1 authenticated AES-256-GCM decryption when payload is SE-wrapped
    let plaintext = rawBytes;
    let encrypted = false;
    if (isSeV1EncryptedPayload(rawBytes) || frame.magic === 'SE') {
      if (!isSeV1EncryptedPayload(rawBytes)) {
        this.stats.malformedRejected += 1;
        this.callbacks.onWarningOrError?.({
          code: 'MALFORMED_SE_HEADER',
          message: `Frame seq=${frame.seq} claimed magic SE but has an invalid 32-byte SE v1 header.`,
        });
        return;
      }
      encrypted = true;
      if (!this.passphrase) {
        this.stats.decryptFailures += 1;
        this.callbacks.onWarningOrError?.({
          code: 'MISSING_PASSPHRASE',
          message: `Encrypted SE v1 frame seq=${frame.seq} received, but no AES-256-GCM passphrase is set on Device 2.`,
        });
        return;
      }
      try {
        plaintext = await decryptSeV1PayloadBrowser(rawBytes, this.passphrase, this.cid);
        this.stats.framesDecrypted += 1;
      } catch (err) {
        this.stats.decryptFailures += 1;
        this.callbacks.onWarningOrError?.({
          code: 'SE_DECRYPT_FAILED',
          message:
            err instanceof Error
              ? err.message
              : `SE v1 AES-256-GCM authentication failed on frame seq=${frame.seq}.`,
        });
        return;
      }
    }

    // 5. Verify inner semantic magic (SL / SD / SA) and decode locally via semantlink-core
    let innerMagic: 'SL' | 'SD' | 'SA';
    try {
      innerMagic = peekFrameMagic(plaintext);
    } catch {
      this.stats.malformedRejected += 1;
      this.callbacks.onWarningOrError?.({
        code: 'UNKNOWN_SEMANTIC_MAGIC',
        message: `Rejected frame seq=${frame.seq}: payload does not start with valid SL, SD, or SA magic.`,
      });
      return;
    }

    let decoded;
    try {
      decoded = decodeSemanticFrame(plaintext, 'raw');
    } catch (err) {
      this.stats.malformedRejected += 1;
      this.callbacks.onWarningOrError?.({
        code: 'SEMANTIC_DECODE_ERROR',
        message:
          err instanceof Error
            ? `Rejected malformed ${innerMagic} frame seq=${frame.seq}: ${err.message}`
            : `Rejected malformed ${innerMagic} frame seq=${frame.seq}.`,
      });
      return;
    }

    // 6. Apply to independent local SceneStateStore or Audio reconstructor
    let reconstructedSvg: string | undefined;
    let sceneState: SceneState | undefined;
    let decodedAudio: DecodedReceiverAudioEvent | undefined;
    let audioFrame: AudioFrameV2 | undefined;

    if (decoded.magic === 'SL') {
      sceneState = this.sceneStore.applyDecodedKeyframe(decoded.frame);
      this.latestScene = sceneState;
      this.stats.visualKeyframesDecoded += 1;
      this.stats.lastKeyframeSeq = decoded.frame.streamSeq;
      this.stats.lastMissingBaseSeq = null;
      reconstructedSvg = renderSceneSvg(sceneState, {
        showLabels: false,
        showMotionVectors: true,
      });
    } else if (decoded.magic === 'SD') {
      try {
        sceneState = this.sceneStore.applyDecodedDelta(decoded.frame);
        this.latestScene = sceneState;
        this.stats.visualDeltasDecoded += 1;
        reconstructedSvg = renderSceneSvg(sceneState, {
          showLabels: false,
          showMotionVectors: true,
        });
      } catch (err) {
        if (err instanceof MissingBaseKeyframeError) {
          this.stats.lastMissingBaseSeq = err.requestedBaseSeq;
          const pliRes = this.transport.sendPli({
            missingBaseSeq: err.requestedBaseSeq,
            lastGoodSeq: this.stats.lastGoodSeq,
            reason: 'missing-keyframe',
          });
          this.callbacks.onWarningOrError?.({
            code: 'MISSING_BASE_KEYFRAME',
            message: pliRes.sent
              ? `Missing base keyframe seq=${err.requestedBaseSeq} for delta #${decoded.frame.streamSeq}; sent PLI recovery request to Strata.`
              : `Missing base keyframe seq=${err.requestedBaseSeq} for delta #${decoded.frame.streamSeq}${pliRes.rateLimited ? ' (PLI rate-limited, awaiting keyframe)' : ''}.`,
          });
          return;
        }
        this.stats.malformedRejected += 1;
        this.callbacks.onWarningOrError?.({
          code: 'DELTA_APPLY_ERROR',
          message: err instanceof Error ? err.message : 'Failed to apply SD delta frame.',
        });
        return;
      }
    } else if (decoded.magic === 'SA') {
      this.stats.audioFramesDecoded += 1;
      audioFrame = decoded.frame;
      decodedAudio = {
        meaningText: decoded.frame.meaningText,
        urgency: decoded.frame.urgency,
        voiceName: decoded.frame.voiceName,
        speakingRateWpm: decoded.frame.speakingRateWpm,
        prosodyStyle: decoded.frame.prosodyStyle,
      };
    }

    // 7. Commit anti-replay state only after the frame has been authenticated,
    // decoded, and successfully applied. Failed decryptions and missing-base deltas
    // remain retryable; successfully accepted frames are still deduplicated.
    this.rememberFrameKey(dedupKey);

    // 8. Update sequence tracking and emit decoded event
    this.stats.framesReceived += 1;
    if (source === 'cursor') {
      this.stats.cursorFramesRecovered += 1;
    }
    if (frame.seq > this.stats.lastGoodSeq) {
      this.stats.lastGoodSeq = frame.seq;
    }
    this.transport.updateCursorSeq(frame.seq);

    const decodeMs = Math.max(0.1, Number((performance.now() - t0).toFixed(2)));
    const timestampIso = new Date(frame.receivedAtMs || Date.now()).toISOString();
    const semanticSeq = decoded.frame.streamSeq;

    const entry: StrataTransmittedFrameLog = {
      id: `D2-${frame.streamId}-${frame.seq}-${innerMagic}`,
      timestampIso,
      magic: innerMagic,
      streamId: frame.streamId,
      streamSeq: semanticSeq,
      policy: frame.recoveredByFec ? 'fec' : 'mirror',
      semanticPayloadBytes: plaintext.byteLength,
      strataTotalWireBytes: rawBytes.byteLength + 36,
      framesEmitted: 1,
      pathsUsed: [frame.pathSlot],
      droppedPathSimulated: null,
      deduped: false,
      fecRecovered: frame.recoveredByFec,
      crc32Verified: true,
      encrypted,
      remoteSha256Verified: null,
      roundTripMs: 0,
      decodeMs,
      summary: `Direct Strata ${source.toUpperCase()} · stream #${frame.streamId} seq=${frame.seq} · ${innerMagic}${encrypted ? ' (SE v1 local decrypt)' : ''}${frame.recoveredByFec ? ' · XOR-FEC' : ''}`,
    };

    const broadcast: StrataLiveBroadcastEvent = {
      eventId: entry.id,
      cid: this.cid,
      timestampIso,
      magic: innerMagic,
      streamSeq: semanticSeq,
      entry,
      reconstructedSvg,
      decodedAudio,
    };

    this.callbacks.onDecodedFrame?.({
      broadcast,
      source,
      sceneState,
      audioFrame,
      encrypted,
      stats: this.getStats(),
    });
  }
}
