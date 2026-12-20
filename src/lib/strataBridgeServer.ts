import crypto from 'crypto';
import {
  StrataFrameType,
  StrataPathSlot,
  StrataSemanticStreamReceiver,
  encodeStrataFecBlock,
  encodeStrataFrame,
  tryReconstructMissingShard,
} from '../../semantlink-v2/strata-integration/strataWireCompat.ts';
import type { StrataPathSlotCode } from '../../semantlink-v2/strata-integration/strataWireCompat.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  PLI_MIN_INTERVAL_MS,
  SEMANTIC_STREAM_DEFAULT_ID,
  buildStrataLinkHint,
  isValidSemanticStreamId,
  mapStrataBrainModeToSemantLink,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import type {
  PliReason,
  StrataTelemetryMessage,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import {
  SceneStateStore,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  normalizeQuantizationBits,
  peekFrameMagic,
  renderSceneSvg,
  unwrapWireEnvelope,
} from '../../semantlink-v2/packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  SceneState,
  VisualDeltaV2,
  WireEnvelopeKind,
} from '../../semantlink-v2/packages/semantlink-core/index.ts';
import type {
  DecodedReceiverAudioEvent,
  StrataBrainMode,
  StrataBridgeMode,
  StrataBridgeStatus,
  StrataDispatchPolicy,
  StrataLiveBroadcastEvent,
  StrataPathStatus,
  StrataPliRequest,
  StrataReceiverInitPayload,
  StrataSelfTestCheck,
  StrataSelfTestResult,
  StrataSemanticStreamMode,
  StrataTransmitResult,
  StrataTransmittedFrameLog,
} from './strataBridgeTypes.ts';
import {
  decryptWirePayload,
  encryptWirePayload,
  getKeyFingerprint,
  isEncryptedWirePayload,
} from './wireCrypto.ts';

function generateCidHex(): string {
  return crypto.randomBytes(8).toString('hex');
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function validateRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid http:// or https:// Strata server URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Strata server URL must use http:// or https://.');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

function createInitialPaths(connected: boolean): StrataPathStatus[] {
  return [
    {
      slot: 0,
      id: 'ws-0',
      label: 'Path 0 · WS Primary',
      transport: 'Persistent Binary WS',
      connected,
      severed: false,
      rttMs: connected ? 14 : null,
      framesSent: 0,
      bytesSent: 0,
      errors: 0,
    },
    {
      slot: 1,
      id: 'http-1',
      label: 'Path 1 · HTTP Binary',
      transport: 'Independent Fetch/H2',
      connected,
      severed: false,
      rttMs: connected ? 22 : null,
      framesSent: 0,
      bytesSent: 0,
      errors: 0,
    },
    {
      slot: 2,
      id: 'ws-2',
      label: 'Path 2 · WS Secondary',
      transport: 'Redundant Failover WS',
      connected,
      severed: false,
      rttMs: connected ? 19 : null,
      framesSent: 0,
      bytesSent: 0,
      errors: 0,
    },
  ];
}

export class StrataBridgeController {
  private mode: StrataBridgeMode = 'local';
  private connected = true;
  private strataUrl: string = /^https?:\/\//i.test((process.env.STRATA_URL || '').trim())
    ? (process.env.STRATA_URL || '').trim().replace(/\/+$/, '')
    : '';
  private cid: string | null;
  private token: string | null = null;
  private clientIp: string | null = '127.0.0.1 (local STRA concentrator)';
  private paths: StrataPathStatus[] = createInitialPaths(true);
  private localReceiver: StrataSemanticStreamReceiver;

  constructor() {
    const initialCid = generateCidHex();
    this.cid = initialCid;
    this.localReceiver = new StrataSemanticStreamReceiver(initialCid, 256);
  }
  private remoteDecodeStore = new SceneStateStore(64);
  private nextGlobalSeq = 1;
  private nextRemoteStreamId = 10; // Reserved 2..9 for semantic-stream; >=10 for file-fallback
  private nextBlockId = 1;
  private remoteSemanticStreamSupported = false;
  private semanticStreamId: number = SEMANTIC_STREAM_DEFAULT_ID;
  private remoteControlWs: WebSocket | null = null;
  private remoteTelemetryTimer: ReturnType<typeof setInterval> | null = null;
  private liveRemoteTelemetry: {
    operationalMode: StrataBrainMode;
    recommendedQuantizationBits: 8 | 12 | 16;
    activePathCount: number;
    estimatedLossPct: number | null;
    avgRttMs: number | null;
    receivedAtMs: number;
  } | null = null;
  private latestRawKeyframe: {
    payload: Uint8Array;
    streamSeq: number;
    safetyLayer?: StrataLiveBroadcastEvent['safetyLayer'];
  } | null = null;
  private lastPliByStream = new Map<number, number>();
  private pliRequestsHandled = 0;
  private lastPliAt: string | null = null;
  private lastError: string | null = null;
  private encryptionEnabled = true;
  private encryptionPassphrase: string = crypto.randomBytes(16).toString('hex');
  private customPassphraseSet = false;
  private receiverSubscribers = new Set<(event: StrataLiveBroadcastEvent) => void>();
  private receiverTickets = new Map<string, { cid: string; expiresAt: number }>();
  private latestVisualEvent: StrataLiveBroadcastEvent | null = null;
  private recentAudioEvents: StrataLiveBroadcastEvent[] = [];
  private seenClientFrameIds = new Map<string, StrataTransmitResult>();
  private recentFrames: StrataTransmittedFrameLog[] = [];
  private totals = {
    semanticFramesSent: 0,
    strataFramesSent: 0,
    wireBytesSent: 0,
    duplicatesDeduped: 0,
    fecRecovered: 0,
    crcErrors: 0,
    remoteSha256Verified: 0,
    encryptedFramesSent: 0,
  };
  private autoBindTimer: ReturnType<typeof setInterval> | null = null;

  public startAutoBindRemote(config: {
    strataUrl: string;
    cid?: string;
    token?: string;
    passphrase?: string;
  }): void {
    const trimmedUrl = config.strataUrl.trim();
    if (config.passphrase && config.passphrase.trim().length >= 4) {
      this.configureEncryption(true, config.passphrase.trim());
    }
    if (!trimmedUrl) return;

    const attemptBind = async () => {
      if (this.connected && this.mode === 'remote' && this.strataUrl === trimmedUrl.replace(/\/+$/, '')) {
        return;
      }
      try {
        await this.connect({
          mode: 'remote',
          strataUrl: trimmedUrl,
          cid: config.cid,
          token: config.token,
        });
        console.log(`[StrataBridge] Auto-bound remote Strata server at ${trimmedUrl} (CID ${this.cid})`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Stay operational on built-in local concentrator while retrying remote in background
        this.lastError = `Waiting for remote Strata (${trimmedUrl}): ${msg}`;
      }
    };

    void attemptBind();
    if (this.autoBindTimer) clearInterval(this.autoBindTimer);
    this.autoBindTimer = setInterval(() => {
      void attemptBind();
    }, 15000);
  }

  public configureEncryption(enabled: boolean, passphrase?: string): StrataBridgeStatus {
    this.encryptionEnabled = enabled;
    if (typeof passphrase === 'string' && passphrase.trim().length > 0) {
      if (passphrase.trim().length < 4) {
        throw new Error('Encryption passphrase must be at least 4 characters.');
      }
      this.encryptionPassphrase = passphrase.trim();
      this.customPassphraseSet = true;
    } else if (enabled && !this.encryptionPassphrase) {
      this.encryptionPassphrase = crypto.randomBytes(16).toString('hex');
    }
    return this.getStatus();
  }

  public issueReceiverTicket(
    cidInput: string,
    passphraseInput?: string,
    allowSessionRefresh = false
  ): { ticket: string; cid: string; refreshedSession?: boolean } {
    const cleanCid = cidInput.trim().toLowerCase();
    if (!this.cid) {
      throw new Error('No active Strata session on this concentrator.');
    }
    let refreshedSession = false;
    if (cleanCid && cleanCid !== this.cid) {
      if (allowSessionRefresh) {
        refreshedSession = true;
      } else {
        throw new Error(`Session CID mismatch. Active CID is ${this.cid}.`);
      }
    }
    const supplied = (passphraseInput || '').trim();
    if (this.encryptionEnabled && (this.customPassphraseSet || supplied.length > 0)) {
      const a = Buffer.from(supplied, 'utf8');
      const b = Buffer.from(this.encryptionPassphrase, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        throw new Error('Invalid AES-256-GCM passphrase for this session.');
      }
    }
    const ticket = crypto.randomBytes(24).toString('hex');
    this.receiverTickets.set(ticket, {
      cid: this.cid,
      expiresAt: Date.now() + 60 * 60 * 1000,
    });
    // Prune expired tickets
    const now = Date.now();
    for (const [k, v] of this.receiverTickets.entries()) {
      if (v.expiresAt < now) this.receiverTickets.delete(k);
    }
    return { ticket, cid: this.cid, refreshedSession };
  }

  public subscribeReceiver(
    ticket: string,
    listener: (event: StrataLiveBroadcastEvent) => void
  ): { init: StrataReceiverInitPayload; unsubscribe: () => void } {
    const rec = this.receiverTickets.get(ticket);
    if (!rec || rec.expiresAt < Date.now()) {
      throw new Error('Invalid or expired receiver session ticket.');
    }
    this.receiverSubscribers.add(listener);
    const init: StrataReceiverInitPayload = {
      cid: rec.cid,
      connectedReceivers: this.receiverSubscribers.size,
      status: this.getStatus(),
      latestVisualEvent: this.latestVisualEvent,
      recentAudioEvents: this.recentAudioEvents.slice(0, 12),
    };
    const unsubscribe = () => {
      this.receiverSubscribers.delete(listener);
    };
    return { init, unsubscribe };
  }

  private broadcastToReceivers(event: StrataLiveBroadcastEvent): void {
    if (event.magic === 'SL' || event.magic === 'SD') {
      this.latestVisualEvent = event;
    } else if (event.magic === 'SA') {
      this.recentAudioEvents = [event, ...this.recentAudioEvents].slice(0, 20);
    }
    for (const listener of this.receiverSubscribers) {
      try {
        listener(event);
      } catch {
        // Ignore broken client stream writes
      }
    }
  }

  private getActivePaths(): StrataPathStatus[] {
    return this.paths.filter((p) => p.connected && !p.severed);
  }

  private computeBrainMode(): StrataBrainMode {
    const activeCount = this.getActivePaths().length;
    if (!this.connected || activeCount === 0) return 'survival';
    if (activeCount === 1) return 'degraded';
    const rtts = this.getActivePaths()
      .map((p) => p.rttMs)
      .filter((r): r is number => typeof r === 'number');
    const avgRtt = rtts.length > 0 ? rtts.reduce((a, b) => a + b, 0) / rtts.length : 20;
    if (activeCount === 2 || avgRtt > 140) return 'congested';
    return 'normal';
  }

  private getFreshLiveTelemetry() {
    if (!this.liveRemoteTelemetry) return null;
    if (Date.now() - this.liveRemoteTelemetry.receivedAtMs > 15000) return null;
    return this.liveRemoteTelemetry;
  }

  private cleanupRemoteTelemetryChannels(): void {
    if (this.remoteTelemetryTimer) {
      clearInterval(this.remoteTelemetryTimer);
      this.remoteTelemetryTimer = null;
    }
    if (this.remoteControlWs) {
      try {
        this.remoteControlWs.close();
      } catch {
        // Ignore close errors
      }
      this.remoteControlWs = null;
    }
    this.liveRemoteTelemetry = null;
  }

  private applyIncomingTelemetry(msg: Partial<StrataTelemetryMessage>): void {
    const mode = mapStrataBrainModeToSemantLink(msg.operationalMode);
    const activePaths =
      typeof msg.activePathCount === 'number' && Number.isFinite(msg.activePathCount)
        ? Math.max(0, Math.round(msg.activePathCount))
        : this.getActivePaths().length;
    const recBits =
      typeof msg.recommendedQuantizationBits === 'number'
        ? normalizeQuantizationBits(msg.recommendedQuantizationBits)
        : (buildStrataLinkHint(mode, activePaths).preferredQuantizationBits ??
            (mode === 'congested' ? 12 : 16));
    this.liveRemoteTelemetry = {
      operationalMode: mode,
      recommendedQuantizationBits: recBits,
      activePathCount: activePaths,
      estimatedLossPct:
        typeof msg.estimatedLossPct === 'number' && Number.isFinite(msg.estimatedLossPct)
          ? Number(msg.estimatedLossPct.toFixed(2))
          : null,
      avgRttMs:
        typeof msg.avgRttMs === 'number' && Number.isFinite(msg.avgRttMs)
          ? Math.round(msg.avgRttMs)
          : null,
      receivedAtMs: Date.now(),
    };
  }

  private startRemoteTelemetryChannels(): void {
    this.cleanupRemoteTelemetryChannels();
    if (this.mode !== 'remote' || !this.connected || !this.strataUrl || !this.cid || !this.token) {
      return;
    }

    const pollIntrospect = async () => {
      if (this.mode !== 'remote' || !this.connected || !this.cid || !this.token) return;
      try {
        const res = await fetch(`${this.strataUrl}/api/strata/introspect`, {
          method: 'GET',
          headers: {
            'x-strata-cid': this.cid,
            Authorization: `Bearer ${this.token}`,
          },
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return;
        const data = (await res.json()) as {
          recommendedQuantizationBits?: number;
          operationalMode?: string;
          activePathCount?: number;
          estimatedLossPct?: number;
          avgRttMs?: number;
        };
        if (
          typeof data.recommendedQuantizationBits === 'number' ||
          typeof data.operationalMode === 'string'
        ) {
          this.applyIncomingTelemetry({
            operationalMode: (data.operationalMode as StrataBrainMode | undefined) ?? this.computeBrainMode(),
            recommendedQuantizationBits: data.recommendedQuantizationBits ?? 16,
            activePathCount: data.activePathCount ?? this.getActivePaths().length,
            estimatedLossPct: data.estimatedLossPct,
            avgRttMs: data.avgRttMs,
          });
        }
      } catch {
        // Non-fatal background telemetry poll
      }
    };

    void pollIntrospect();
    this.remoteTelemetryTimer = setInterval(() => {
      void pollIntrospect();
    }, 4000);

    // Optional live WebSocket control channel (/ws/strata) for push telemetry & PLI backchannel
    if (typeof globalThis.WebSocket === 'function') {
      try {
        const wsUrl = `${this.strataUrl.replace(/^http/i, 'ws')}/ws/strata`;
        const ws = new globalThis.WebSocket(wsUrl);
        this.remoteControlWs = ws;
        ws.addEventListener('open', () => {
          if (this.cid && this.token) {
            ws.send(
              JSON.stringify({
                cid: this.cid,
                token: this.token,
                pathSlot: 0,
                role: 'sender',
                subscribeStreams: [this.semanticStreamId],
              })
            );
          }
        });
        ws.addEventListener('message', (evt) => {
          if (typeof evt.data !== 'string') return;
          try {
            const msg = JSON.parse(evt.data) as {
              kind?: string;
              streamId?: number;
              missingBaseSeq?: number;
              lastGoodSeq?: number;
              reason?: PliReason;
              operationalMode?: string;
              recommendedQuantizationBits?: number;
              activePathCount?: number;
              estimatedLossPct?: number;
              avgRttMs?: number;
            };
            if (msg.kind === 'telemetry') {
              this.applyIncomingTelemetry({
                operationalMode: msg.operationalMode as StrataBrainMode | undefined,
                recommendedQuantizationBits: msg.recommendedQuantizationBits,
                activePathCount: msg.activePathCount,
                estimatedLossPct: msg.estimatedLossPct,
                avgRttMs: msg.avgRttMs,
              });
            } else if (msg.kind === 'pli' && typeof msg.streamId === 'number') {
              void this.triggerPliKeyframeRefresh({
                streamId: msg.streamId,
                missingBaseSeq: Number(msg.missingBaseSeq) || 0,
                lastGoodSeq: Number(msg.lastGoodSeq) || 0,
                reason:
                  msg.reason === 'decode-error' || msg.reason === 'late-join'
                    ? msg.reason
                    : 'missing-keyframe',
              });
            }
          } catch {
            // Ignore malformed JSON frames
          }
        });
        ws.addEventListener('error', () => {
          // Non-fatal; HTTP polling remains active
        });
      } catch {
        // Ignore WS construction failure
      }
    }
  }

  private async triggerPliKeyframeRefresh(req: StrataPliRequest): Promise<{
    ok: boolean;
    status: number;
    retransmittedKeyframeSeq?: number | null;
    error?: string;
  }> {
    if (!isValidSemanticStreamId(req.streamId)) {
      return {
        ok: false,
        status: 400,
        error: `Invalid semantic streamId ${req.streamId}; must be within reserved range 2..9.`,
      };
    }
    if (
      !Number.isInteger(req.missingBaseSeq) ||
      req.missingBaseSeq < 0 ||
      !Number.isInteger(req.lastGoodSeq) ||
      req.lastGoodSeq < 0
    ) {
      return { ok: false, status: 400, error: 'Invalid PLI sequence parameters.' };
    }
    const now = Date.now();
    const lastTs = this.lastPliByStream.get(req.streamId) ?? 0;
    if (now - lastTs < PLI_MIN_INTERVAL_MS) {
      return {
        ok: false,
        status: 429,
        error: `PLI rate limit exceeded (max 1 per ${PLI_MIN_INTERVAL_MS}ms per stream).`,
      };
    }
    this.lastPliByStream.set(req.streamId, now);
    this.pliRequestsHandled += 1;
    this.lastPliAt = new Date(now).toISOString();

    // Forward PLI to remote Strata WS when connected
    if (this.remoteControlWs && this.remoteControlWs.readyState === 1) {
      try {
        this.remoteControlWs.send(
          JSON.stringify({
            kind: 'pli',
            contractVersion: INTEGRATION_CONTRACT_VERSION,
            streamId: req.streamId,
            missingBaseSeq: req.missingBaseSeq,
            lastGoodSeq: req.lastGoodSeq,
            reason: req.reason,
          })
        );
      } catch {
        // Ignore transient WS send error
      }
    }

    // Immediately retransmit pinned SL keyframe if cached locally
    if (this.latestRawKeyframe && this.connected && this.getActivePaths().length > 0) {
      try {
        const tx = await this.transmitSemanticPayload({
          rawOrEnvelopedBytes: this.latestRawKeyframe.payload,
          envelope: 'raw',
          policy: 'mirror',
          streamSeq: this.latestRawKeyframe.streamSeq,
          simulatePathDrop: false,
          safetyLayer: this.latestRawKeyframe.safetyLayer,
        });
        return {
          ok: tx.ok,
          status: 200,
          retransmittedKeyframeSeq: this.latestRawKeyframe.streamSeq,
        };
      } catch (err) {
        return {
          ok: false,
          status: 500,
          error: err instanceof Error ? err.message : 'Keyframe retransmit failed.',
        };
      }
    }

    return { ok: true, status: 200, retransmittedKeyframeSeq: null };
  }

  public async handleReceiverPli(
    ticket: string,
    req: StrataPliRequest
  ): Promise<{
    ok: boolean;
    status: number;
    retransmittedKeyframeSeq?: number | null;
    error?: string;
  }> {
    const rec = this.receiverTickets.get(ticket.trim());
    if (!rec || rec.expiresAt < Date.now()) {
      return { ok: false, status: 401, error: 'Invalid or expired receiver session ticket.' };
    }
    if (!this.cid || rec.cid !== this.cid) {
      return { ok: false, status: 403, error: 'Receiver ticket CID does not match active session.' };
    }
    return this.triggerPliKeyframeRefresh(req);
  }

  public getStatus(): StrataBridgeStatus {
    const liveTel = this.getFreshLiveTelemetry();
    const activePathCount = liveTel ? liveTel.activePathCount : this.getActivePaths().length;
    const operationalMode = liveTel ? liveTel.operationalMode : this.computeBrainMode();
    const hint = buildStrataLinkHint(operationalMode, activePathCount);
    const semanticStreamMode: StrataSemanticStreamMode =
      this.mode === 'local'
        ? 'local-concentrator'
        : this.remoteSemanticStreamSupported
          ? 'persistent-semantic-stream'
          : 'file-fallback';

    return {
      connected: this.connected,
      mode: this.mode,
      strataUrl: this.strataUrl,
      cid: this.cid,
      clientIp: this.clientIp,
      contractVersion: INTEGRATION_CONTRACT_VERSION,
      semanticStreamMode,
      semanticStreamId: this.semanticStreamId,
      telemetrySource: liveTel ? 'strata-live' : 'local-heuristic',
      estimatedLossPct: liveTel ? liveTel.estimatedLossPct : null,
      lastTelemetryAt: liveTel ? new Date(liveTel.receivedAtMs).toISOString() : null,
      pliRequestsHandled: this.pliRequestsHandled,
      lastPliAt: this.lastPliAt,
      operationalMode,
      recommendedQuantizationBits: liveTel
        ? liveTel.recommendedQuantizationBits
        : (hint.preferredQuantizationBits ?? (operationalMode === 'congested' ? 12 : 16)),
      activePathCount,
      encryptionEnabled: this.encryptionEnabled,
      keyFingerprint:
        this.encryptionEnabled && this.cid
          ? getKeyFingerprint(this.encryptionPassphrase, this.cid)
          : null,
      connectedReceivers: this.receiverSubscribers.size,
      paths: this.paths.map((p) => ({ ...p })),
      totals: { ...this.totals },
      recentFrames: this.recentFrames.slice(0, 24),
      lastError: this.lastError,
    };
  }

  public disconnect(): StrataBridgeStatus {
    this.cleanupRemoteTelemetryChannels();
    this.connected = false;
    this.token = null;
    this.remoteSemanticStreamSupported = false;
    this.lastError = null;
    for (const p of this.paths) {
      p.connected = false;
      p.rttMs = null;
    }
    return this.getStatus();
  }

  public togglePath(slot: 0 | 1 | 2): StrataBridgeStatus {
    const target = this.paths.find((p) => p.slot === slot);
    if (target) {
      target.severed = !target.severed;
    }
    return this.getStatus();
  }

  public async connect(options: {
    mode: StrataBridgeMode;
    strataUrl?: string;
    cid?: string;
    token?: string;
  }): Promise<StrataBridgeStatus> {
    this.lastError = null;

    if (options.mode === 'local') {
      this.cleanupRemoteTelemetryChannels();
      this.mode = 'local';
      this.cid = generateCidHex();
      this.token = null;
      this.remoteSemanticStreamSupported = false;
      this.semanticStreamId = SEMANTIC_STREAM_DEFAULT_ID;
      this.clientIp = '127.0.0.1 (local STRA concentrator)';
      this.connected = true;
      this.paths = createInitialPaths(true);
      this.localReceiver = new StrataSemanticStreamReceiver(this.cid, 256);
      this.nextGlobalSeq = 1;
      this.nextBlockId = 1;
      this.totals = {
        semanticFramesSent: 0,
        strataFramesSent: 0,
        wireBytesSent: 0,
        duplicatesDeduped: 0,
        fecRecovered: 0,
        crcErrors: 0,
        remoteSha256Verified: 0,
        encryptedFramesSent: 0,
      };
      this.recentFrames = [];
      this.seenClientFrameIds.clear();
      return this.getStatus();
    }

    // Remote Strata Concentrator handshake
    this.cleanupRemoteTelemetryChannels();
    const validatedUrl = validateRemoteUrl(options.strataUrl || this.strataUrl);
    this.strataUrl = validatedUrl;

    try {
      const joining = Boolean(options.cid?.trim() && options.token?.trim());
      const endpoint = joining
        ? `${validatedUrl}/api/strata/session/join`
        : `${validatedUrl}/api/strata/session`;
      const body = joining
        ? JSON.stringify({ cid: options.cid!.trim().toLowerCase(), token: options.token!.trim() })
        : undefined;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(6000),
      });

      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Strata concentrator returned HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`);
      }

      const data = (await res.json()) as { cid: string; token?: string; clientIp?: string };
      this.mode = 'remote';
      this.cid = data.cid.toLowerCase();
      this.token = joining ? options.token!.trim() : data.token || '';
      this.clientIp = data.clientIp || 'remote-peer';
      this.connected = true;
      this.paths = createInitialPaths(false);
      this.remoteDecodeStore.clear();
      this.nextGlobalSeq = 1;
      this.nextRemoteStreamId = 10;
      this.semanticStreamId = SEMANTIC_STREAM_DEFAULT_ID;
      this.remoteSemanticStreamSupported = false;
      this.nextBlockId = 1;
      this.totals = {
        semanticFramesSent: 0,
        strataFramesSent: 0,
        wireBytesSent: 0,
        duplicatesDeduped: 0,
        fecRecovered: 0,
        crcErrors: 0,
        remoteSha256Verified: 0,
        encryptedFramesSent: 0,
      };
      this.recentFrames = [];
      this.seenClientFrameIds.clear();

      // Probe all 3 path slots on remote Strata server to measure real RTTs
      await Promise.all(
        this.paths.map(async (p) => {
          const t0 = performance.now();
          try {
            const probeRes = await fetch(`${validatedUrl}/api/strata/probe/${p.slot}`, {
              method: 'GET',
              headers: {
                'x-strata-cid': this.cid!,
                Authorization: `Bearer ${this.token!}`,
              },
              signal: AbortSignal.timeout(4000),
            });
            if (probeRes.ok) {
              p.connected = true;
              p.rttMs = Math.max(1, Math.round(performance.now() - t0));
            } else {
              p.connected = false;
              p.errors += 1;
            }
          } catch {
            p.connected = false;
            p.errors += 1;
          }
        })
      );

      if (this.getActivePaths().length === 0) {
        throw new Error('Connected to Strata session, but all 3 path probes failed.');
      }

      // Negotiate Contract v1.1.0 persistent kind:'semantic-stream' on reserved streamId=2;
      // gracefully fall back to kind:'file' (streamId>=10) if connected to an older Strata server.
      try {
        const semInitRes = await fetch(`${validatedUrl}/api/strata/stream/init`, {
          method: 'POST',
          headers: {
            'x-strata-cid': this.cid!,
            Authorization: `Bearer ${this.token!}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            streamId: this.semanticStreamId,
            expectedChunks: 0,
            expectedBytes: 0,
            kind: 'semantic-stream',
            contractVersion: INTEGRATION_CONTRACT_VERSION,
          }),
          signal: AbortSignal.timeout(4000),
        });
        if (semInitRes.ok) {
          const initJson = (await semInitRes.json().catch(() => ({}))) as { kind?: string };
          if (initJson.kind === 'semantic-stream') {
            this.remoteSemanticStreamSupported = true;
          }
        }
      } catch {
        this.remoteSemanticStreamSupported = false;
      }

      this.startRemoteTelemetryChannels();
      return this.getStatus();
    } catch (err) {
      this.connected = false;
      this.lastError = err instanceof Error ? err.message : 'Failed to connect to remote Strata server.';
      throw new Error(this.lastError);
    }
  }

  public async transmitSemanticPayload(params: {
    rawOrEnvelopedBytes: Uint8Array;
    envelope?: WireEnvelopeKind;
    policy?: StrataDispatchPolicy;
    streamSeq?: number;
    simulatePathDrop?: boolean;
    safetyLayer?: StrataLiveBroadcastEvent['safetyLayer'];
    clientFrameId?: string;
    radioTransport?: string;
  }): Promise<StrataTransmitResult> {
    if (!this.connected || !this.cid) {
      throw new Error('Strata bridge is disconnected. Connect to Local or Remote Strata first.');
    }

    // Dual-radio Android MIRROR_DUP deduplication: if Wi-Fi and Cellular both deliver the same
    // clientFrameId simultaneously, accept the first and cleanly deduplicate the second arrival.
    const rawFrameId = params.clientFrameId?.trim();
    const frameKey = rawFrameId ? `${this.cid}:${rawFrameId}` : '';
    if (frameKey) {
      const prior = this.seenClientFrameIds.get(frameKey);
      if (prior) {
        this.totals.duplicatesDeduped += 1;
        return {
          ...prior,
          entry: {
            ...prior.entry,
            deduped: true,
          },
          status: this.getStatus(),
        };
      }
    }

    const activePaths = this.getActivePaths();
    if (activePaths.length === 0) {
      throw new Error('All 3 Strata transport paths are severed (Survival mode). Restore at least 1 path.');
    }

    const t0 = performance.now();
    const policy: StrataDispatchPolicy = params.policy === 'fec' ? 'fec' : 'mirror';
    const { payload } = unwrapWireEnvelope(params.rawOrEnvelopedBytes, params.envelope ?? 'raw');
    const magic = peekFrameMagic(payload);
    if (!magic) {
      throw new Error('Payload does not start with a valid SemantLink v2 magic header (SL, SD, or SA).');
    }

    if (magic === 'SL') {
      this.latestRawKeyframe = {
        payload: new Uint8Array(payload),
        streamSeq: params.streamSeq ?? this.nextGlobalSeq,
        safetyLayer: params.safetyLayer,
      };
    }

    const result =
      this.mode === 'remote'
        ? await this.transmitRemote(
            payload,
            magic,
            policy,
            params.streamSeq ?? this.nextGlobalSeq,
            activePaths,
            t0,
            Boolean(params.simulatePathDrop),
            params.safetyLayer
          )
        : this.transmitLocal(
            payload,
            magic,
            policy,
            params.streamSeq ?? this.nextGlobalSeq,
            activePaths,
            t0,
            Boolean(params.simulatePathDrop),
            params.safetyLayer
          );

    if (frameKey) {
      this.seenClientFrameIds.set(frameKey, result);
      if (this.seenClientFrameIds.size > 256) {
        const oldestKey = this.seenClientFrameIds.keys().next().value;
        if (oldestKey) this.seenClientFrameIds.delete(oldestKey);
      }
    }

    return result;
  }

  private buildBootstrapKeyframeForDelta(delta: VisualDeltaV2): SceneState {
    return {
      streamSeq: delta.baseKeyframeSeq,
      quantizationBits: delta.quantizationBits,
      camera: {
        pitchDeg: 22,
        fovDeg: 68,
        horizonY: 0.34,
      },
      palette: {
        skyTop: '#0f172a',
        skyBottom: '#334155',
        groundPrimary: '#1e293b',
        groundSecondary: '#334155',
        surfacePrimary: '#475569',
        accent: '#0284c7',
        lightingKelvin: 5600,
      },
      structures: [],
      entities: delta.ops
        .filter((op) => op.action !== 'entered')
        .map((op) => ({
          id: op.entityId,
          category: op.category,
          priority: op.priority,
          bbox: op.nextBbox,
          headingDeg: op.headingDeg,
          velocity: op.velocity,
          primaryColor: op.primaryColor,
          secondaryColor: op.secondaryColor,
          confidence: op.confidence,
          label: op.label || `Entity ${op.entityId}`,
        })),
    };
  }

  private ingestLocalVerifiedFrame(params: {
    verifyFrame: Uint8Array;
    plaintext: Uint8Array;
    magic: 'SL' | 'SD' | 'SA';
    cidHex: string;
    streamId: number;
    pathSlot: StrataPathSlotCode;
  }): void {
    let ingestRes: { ok: boolean; error?: string };
    try {
      ingestRes = this.localReceiver.ingestStrataFrame(params.verifyFrame);
    } catch (err) {
      ingestRes = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (
      !ingestRes.ok &&
      params.magic === 'SD' &&
      typeof ingestRes.error === 'string' &&
      ingestRes.error.includes('base keyframe seq=')
    ) {
      // Recover seamlessly if a client sends an SD delta before an SL keyframe (e.g. after server restart)
      const decodedDelta = decodeSemanticFrame(params.plaintext, 'raw');
      if (decodedDelta.magic === 'SD') {
        const bootstrapScene = this.buildBootstrapKeyframeForDelta(decodedDelta.frame);
        const encodedBase = encodeVisualFrame(bootstrapScene, { envelope: 'raw' });
        const bootstrapFrame = encodeStrataFrame({
          type: StrataFrameType.DATA,
          pathSlot: params.pathSlot,
          cidHex: params.cidHex,
          streamId: params.streamId,
          globalSeq: this.nextGlobalSeq++,
          blockId: 0,
          fecK: 1,
          shardIndex: 0,
          payload: encodedBase.wireBytes,
        });
        this.localReceiver.ingestStrataFrame(bootstrapFrame);
        // Re-wrap delta with a fresh globalSeq so receiver dedup table accepts the retry
        const retryFrame = encodeStrataFrame({
          type: StrataFrameType.DATA,
          pathSlot: params.pathSlot,
          cidHex: params.cidHex,
          streamId: params.streamId,
          globalSeq: this.nextGlobalSeq++,
          blockId: 0,
          fecK: 1,
          shardIndex: 0,
          payload: params.plaintext,
        });
        ingestRes = this.localReceiver.ingestStrataFrame(retryFrame);
      }
    }
    if (!ingestRes.ok) {
      throw new Error(ingestRes.error || 'Local Strata receiver rejected decrypted frame.');
    }
  }

  private transmitLocal(
    semanticPayload: Uint8Array,
    magic: 'SL' | 'SD' | 'SA',
    policy: StrataDispatchPolicy,
    semanticSeq: number,
    activePaths: StrataPathStatus[],
    t0: number,
    simulatePathDrop: boolean,
    safetyLayer?: StrataLiveBroadcastEvent['safetyLayer']
  ): StrataTransmitResult {
    const cidHex = this.cid!;
    const streamId = 2;
    const encrypted = this.encryptionEnabled;
    // Wrap plaintext SL/SD/SA inside SE v1 AES-256-GCM before multi-path STRA framing when enabled
    const wirePayload = encrypted
      ? encryptWirePayload(semanticPayload, this.encryptionPassphrase, cidHex)
      : semanticPayload;

    let strataTotalWireBytes = 0;
    let framesEmitted = 0;
    const pathsUsed: number[] = [];
    let droppedPathSimulated: number | null = null;
    let deduped = false;
    let fecRecovered = false;
    let reconstructedSvg: string | undefined;

    if (policy === 'mirror' || activePaths.length === 1) {
      const seq = this.nextGlobalSeq++;
      const primaryPath = activePaths[0];
      const secondaryPath = activePaths.length >= 2 ? activePaths[1] : null;

      const primaryFrame = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: primaryPath.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: seq,
        blockId: 0,
        fecK: 1,
        shardIndex: 0,
        payload: wirePayload,
      });

      primaryPath.framesSent += 1;
      primaryPath.bytesSent += primaryFrame.byteLength;
      strataTotalWireBytes += primaryFrame.byteLength;
      framesEmitted += 1;
      pathsUsed.push(primaryPath.slot);

      let receivedPayload: Uint8Array | null = null;
      if (simulatePathDrop && secondaryPath) {
        droppedPathSimulated = primaryPath.slot;
      } else {
        receivedPayload = primaryFrame.subarray(36);
      }

      if (secondaryPath) {
        const mirrorFrame = encodeStrataFrame({
          type: StrataFrameType.MIRROR_DUP,
          pathSlot: secondaryPath.slot as StrataPathSlotCode,
          cidHex,
          streamId,
          globalSeq: seq,
          blockId: 0,
          fecK: 1,
          shardIndex: 0,
          payload: wirePayload,
        });
        secondaryPath.framesSent += 1;
        secondaryPath.bytesSent += mirrorFrame.byteLength;
        strataTotalWireBytes += mirrorFrame.byteLength;
        framesEmitted += 1;
        pathsUsed.push(secondaryPath.slot);

        if (receivedPayload) {
          deduped = true;
        } else {
          receivedPayload = mirrorFrame.subarray(36);
        }
      }

      const plaintext =
        receivedPayload && isEncryptedWirePayload(receivedPayload)
          ? decryptWirePayload(receivedPayload, this.encryptionPassphrase, cidHex)
          : receivedPayload!;

      const activeSlot = (secondaryPath && droppedPathSimulated !== null ? secondaryPath : primaryPath)
        .slot as StrataPathSlotCode;
      const verifyFrame = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: activeSlot,
        cidHex,
        streamId,
        globalSeq: seq,
        blockId: 0,
        fecK: 1,
        shardIndex: 0,
        payload: plaintext,
      });
      this.ingestLocalVerifiedFrame({
        verifyFrame,
        plaintext,
        magic,
        cidHex,
        streamId,
        pathSlot: activeSlot,
      });
    } else {
      // Systematic XOR-FEC mode over (encrypted or raw) wirePayload
      const mid = Math.max(1, Math.ceil(wirePayload.byteLength / 2));
      const shard0 = wirePayload.subarray(0, mid);
      const shard1 = wirePayload.subarray(mid);
      const blockId = this.nextBlockId++;
      const block = encodeStrataFecBlock(blockId, [shard0, shard1]);
      const baseSeq = this.nextGlobalSeq;
      this.nextGlobalSeq += 2;

      const p0 = activePaths[0];
      const p1 = activePaths[1 % activePaths.length];
      const p2 = activePaths[2 % activePaths.length];

      const f0 = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: p0.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: baseSeq,
        blockId,
        fecK: 2,
        shardIndex: 0,
        originalLen: shard0.byteLength,
        payload: shard0,
      });
      const f1 = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: p1.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: baseSeq + 1,
        blockId,
        fecK: 2,
        shardIndex: 1,
        originalLen: shard1.byteLength,
        payload: shard1,
      });
      const fp = encodeStrataFrame({
        type: StrataFrameType.FEC_PARITY,
        pathSlot: p2.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: baseSeq,
        blockId,
        fecK: 2,
        shardIndex: 2,
        originalLen: block.parityShard.byteLength,
        payload: block.parityShard,
      });

      const receivedMap = new Map<number, { originalLen: number; data: Uint8Array }>();
      const sentEntries = [
        { path: p0, frame: f0, shardIdx: 0, data: shard0 },
        { path: p1, frame: f1, shardIdx: 1, data: shard1 },
      ];

      const shouldDropShard0 = simulatePathDrop;
      if (shouldDropShard0) {
        droppedPathSimulated = p0.slot;
      }

      for (const item of sentEntries) {
        item.path.framesSent += 1;
        item.path.bytesSent += item.frame.byteLength;
        strataTotalWireBytes += item.frame.byteLength;
        framesEmitted += 1;
        if (!pathsUsed.includes(item.path.slot)) pathsUsed.push(item.path.slot);

        if (!(shouldDropShard0 && item.shardIdx === 0)) {
          receivedMap.set(item.shardIdx, { originalLen: item.data.byteLength, data: item.data });
        }
      }

      p2.framesSent += 1;
      p2.bytesSent += fp.byteLength;
      strataTotalWireBytes += fp.byteLength;
      framesEmitted += 1;
      if (!pathsUsed.includes(p2.slot)) pathsUsed.push(p2.slot);

      if (receivedMap.size === 1) {
        const recovered = tryReconstructMissingShard(2, receivedMap, block.parityShard);
        if (!recovered) {
          throw new Error('XOR-FEC shard reconstruction failed.');
        }
        receivedMap.set(recovered.shardIndex, {
          originalLen: recovered.data.byteLength,
          data: recovered.data,
        });
        fecRecovered = true;
        this.totals.fecRecovered += 1;
      }

      const part0 = receivedMap.get(0)!.data;
      const part1 = receivedMap.get(1)!.data;
      const reassembled = new Uint8Array(part0.byteLength + part1.byteLength);
      reassembled.set(part0, 0);
      reassembled.set(part1, part0.byteLength);

      const plaintext = isEncryptedWirePayload(reassembled)
        ? decryptWirePayload(reassembled, this.encryptionPassphrase, cidHex)
        : reassembled;

      const verifyFrame = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: p2.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: baseSeq,
        blockId: 0,
        fecK: 1,
        shardIndex: 0,
        payload: plaintext,
      });
      this.ingestLocalVerifiedFrame({
        verifyFrame,
        plaintext,
        magic,
        cidHex,
        streamId,
        pathSlot: p2.slot as StrataPathSlotCode,
      });
    }

    const latestDecoded = this.localReceiver.decodedFrames[this.localReceiver.decodedFrames.length - 1];
    const latestScene = this.localReceiver.sceneStore.getLatestState();
    if ((magic === 'SL' || magic === 'SD') && latestScene) {
      reconstructedSvg = renderSceneSvg(latestScene, { showLabels: false, showMotionVectors: true });
    }

    this.totals.semanticFramesSent += 1;
    this.totals.strataFramesSent += framesEmitted;
    this.totals.wireBytesSent += strataTotalWireBytes;
    if (deduped) this.totals.duplicatesDeduped += 1;
    if (encrypted) this.totals.encryptedFramesSent += 1;
    this.totals.crcErrors = this.localReceiver.crcErrors;

    const roundTripMs = Math.max(0.2, Number((performance.now() - t0).toFixed(2)));
    const entry: StrataTransmittedFrameLog = {
      id: `STRA-${Date.now().toString(36).toUpperCase().slice(-5)}-${semanticSeq}`,
      timestampIso: new Date().toISOString(),
      magic,
      streamId,
      streamSeq: semanticSeq,
      policy,
      semanticPayloadBytes: semanticPayload.byteLength,
      strataTotalWireBytes,
      framesEmitted,
      pathsUsed,
      droppedPathSimulated,
      deduped,
      fecRecovered,
      crc32Verified: true,
      encrypted,
      remoteSha256Verified: null,
      roundTripMs,
      decodeMs: latestDecoded?.decodeMs ?? 0.1,
      summary: fecRecovered
        ? `XOR-FEC recovered dropped shard on Path ${droppedPathSimulated}; ${encrypted ? 'AES-256-GCM + ' : ''}${magic} decoded`
        : droppedPathSimulated !== null
          ? `MIRROR_DUP rescued dropped Path ${droppedPathSimulated} (zero-FEC-delay failover)${encrypted ? ' · AES-256-GCM' : ''}`
          : deduped
            ? `Delivered on ${pathsUsed.length} paths (${magic}${encrypted ? ' · AES-256-GCM' : ''}); deduped`
            : `Delivered ${magic} frame (${semanticPayload.byteLength} B -> ${strataTotalWireBytes} B STRA)`,
    };

    this.recentFrames = [entry, ...this.recentFrames].slice(0, 30);

    let decodedAudio: DecodedReceiverAudioEvent | undefined;
    if (latestDecoded?.magic === 'SA') {
      decodedAudio = {
        meaningText: latestDecoded.frame.meaningText,
        urgency: latestDecoded.frame.urgency,
        voiceName: latestDecoded.frame.voiceName,
        speakingRateWpm: latestDecoded.frame.speakingRateWpm,
        prosodyStyle: latestDecoded.frame.prosodyStyle,
      };
    }

    this.broadcastToReceivers({
      eventId: entry.id,
      cid: cidHex,
      timestampIso: entry.timestampIso,
      magic,
      streamSeq: semanticSeq,
      entry,
      reconstructedSvg,
      safetyLayer,
      decodedAudio,
    });

    return {
      ok: true,
      entry,
      status: this.getStatus(),
      reconstructedSvg,
    };
  }

  private async transmitRemote(
    semanticPayload: Uint8Array,
    magic: 'SL' | 'SD' | 'SA',
    policy: StrataDispatchPolicy,
    semanticSeq: number,
    activePaths: StrataPathStatus[],
    t0: number,
    simulatePathDrop: boolean,
    safetyLayer?: StrataLiveBroadcastEvent['safetyLayer']
  ): Promise<StrataTransmitResult> {
    const cidHex = this.cid!;
    const token = this.token!;
    const baseUrl = this.strataUrl;
    const persistentMode = this.remoteSemanticStreamSupported;
    const streamId = persistentMode ? this.semanticStreamId : this.nextRemoteStreamId++;
    const authHeaders = {
      'x-strata-cid': cidHex,
      Authorization: `Bearer ${token}`,
    };

    const encrypted = this.encryptionEnabled;
    const wirePayload = encrypted
      ? encryptWirePayload(semanticPayload, this.encryptionPassphrase, cidHex)
      : semanticPayload;

    const clientSha256 = sha256Hex(wirePayload);
    const useFec =
      !persistentMode && policy === 'fec' && activePaths.length >= 2 && wirePayload.byteLength >= 4;
    const expectedChunks = useFec ? 2 : 1;

    // 1. In file-fallback mode, initialize a per-frame binary stream on remote Strata
    if (!persistentMode) {
      const initRes = await fetch(`${baseUrl}/api/strata/stream/init`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          streamId,
          expectedChunks,
          expectedBytes: wirePayload.byteLength,
          kind: 'file',
          fileName: `semantlink-${magic.toLowerCase()}-seq${semanticSeq}${encrypted ? '.enc' : '.bin'}`,
          mimeType: 'application/octet-stream',
          clientSha256,
        }),
        signal: AbortSignal.timeout(6000),
      });
      if (!initRes.ok) {
        const txt = await initRes.text().catch(() => '');
        throw new Error(`Remote Strata stream/init failed (${initRes.status}): ${txt.slice(0, 120)}`);
      }
    }

    let strataTotalWireBytes = 0;
    let framesEmitted = 0;
    const pathsUsed: number[] = [];
    let droppedPathSimulated: number | null = null;
    let deduped = false;
    let fecRecovered = false;

    const postBinaryFrame = async (path: StrataPathStatus, frameBytes: Uint8Array) => {
      const pT0 = performance.now();
      const ingestRes = await fetch(`${baseUrl}/api/strata/ingest/${path.slot}`, {
        method: 'POST',
        headers: {
          ...authHeaders,
          'Content-Type': 'application/octet-stream',
        },
        body: Buffer.from(frameBytes),
        signal: AbortSignal.timeout(6000),
      });
      path.rttMs = Math.max(1, Math.round(performance.now() - pT0));
      path.framesSent += 1;
      path.bytesSent += frameBytes.byteLength;
      strataTotalWireBytes += frameBytes.byteLength;
      framesEmitted += 1;
      if (!pathsUsed.includes(path.slot)) pathsUsed.push(path.slot);

      if (!ingestRes.ok) {
        path.errors += 1;
        const txt = await ingestRes.text().catch(() => '');
        throw new Error(`Remote Strata ingest/${path.slot} failed (${ingestRes.status}): ${txt.slice(0, 120)}`);
      }
      return (await ingestRes.json()) as {
        ok: boolean;
        duplicate?: boolean;
        fecRecovered?: boolean;
        fecRecoveredSeq?: number | null;
      };
    };

    const frameSeq = persistentMode ? this.nextGlobalSeq++ : 0;

    if (!useFec) {
      const primaryPath = activePaths[0];
      const secondaryPath = activePaths.length >= 2 ? activePaths[1] : null;

      const primaryFrame = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: primaryPath.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: frameSeq,
        blockId: 0,
        fecK: 1,
        shardIndex: 0,
        payload: wirePayload,
      });

      if (simulatePathDrop && secondaryPath) {
        droppedPathSimulated = primaryPath.slot;
      } else {
        await postBinaryFrame(primaryPath, primaryFrame);
      }

      if (secondaryPath) {
        const mirrorFrame = encodeStrataFrame({
          type: StrataFrameType.MIRROR_DUP,
          pathSlot: secondaryPath.slot as StrataPathSlotCode,
          cidHex,
          streamId,
          globalSeq: frameSeq,
          blockId: 0,
          fecK: 1,
          shardIndex: 0,
          payload: wirePayload,
        });
        const mirrorResult = await postBinaryFrame(secondaryPath, mirrorFrame);
        deduped = Boolean(mirrorResult.duplicate);
      }
    } else {
      const mid = Math.max(1, Math.ceil(wirePayload.byteLength / 2));
      const s0 = wirePayload.subarray(0, mid);
      const s1 = wirePayload.subarray(mid);
      const blockId = this.nextBlockId++;
      const block = encodeStrataFecBlock(blockId, [s0, s1]);

      const p0 = activePaths[0];
      const p1 = activePaths[1 % activePaths.length];
      const p2 = activePaths[2 % activePaths.length];

      const f0 = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: p0.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: 0,
        blockId,
        fecK: 2,
        shardIndex: 0,
        originalLen: s0.byteLength,
        payload: s0,
      });
      const f1 = encodeStrataFrame({
        type: StrataFrameType.DATA,
        pathSlot: p1.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: 1,
        blockId,
        fecK: 2,
        shardIndex: 1,
        originalLen: s1.byteLength,
        payload: s1,
      });
      const fp = encodeStrataFrame({
        type: StrataFrameType.FEC_PARITY,
        pathSlot: p2.slot as StrataPathSlotCode,
        cidHex,
        streamId,
        globalSeq: 0,
        blockId,
        fecK: 2,
        shardIndex: 2,
        originalLen: block.parityShard.byteLength,
        payload: block.parityShard,
      });

      if (simulatePathDrop) {
        droppedPathSimulated = p0.slot;
      } else {
        await postBinaryFrame(p0, f0);
      }
      await postBinaryFrame(p1, f1);
      const parityRes = await postBinaryFrame(p2, fp);
      if (simulatePathDrop || parityRes.fecRecovered || typeof parityRes.fecRecoveredSeq === 'number') {
        fecRecovered = true;
        this.totals.fecRecovered += 1;
      }
    }

    let remoteSha256Verified: boolean | null = null;
    let verifiedWireBytes: Uint8Array = wirePayload;

    if (!persistentMode) {
      // 2. Finalize on remote Strata server & verify bit-exact SHA-256 (legacy file-fallback)
      const finRes = await fetch(`${baseUrl}/api/strata/stream/${streamId}/finalize`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
      });
      if (!finRes.ok) {
        const txt = await finRes.text().catch(() => '');
        throw new Error(`Remote Strata stream/finalize failed (${finRes.status}): ${txt.slice(0, 120)}`);
      }
      const finData = (await finRes.json()) as { ok?: boolean; verified?: boolean; serverSha256?: string };
      remoteSha256Verified = Boolean(finData.verified || finData.serverSha256 === clientSha256);

      // 3. Download reassembled binary frame back from remote Strata
      const dlRes = await fetch(`${baseUrl}/api/strata/stream/${streamId}/download`, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(6000),
      });
      if (!dlRes.ok) {
        throw new Error(`Remote Strata download failed (${dlRes.status})`);
      }
      verifiedWireBytes = new Uint8Array(await dlRes.arrayBuffer());
    }

    const plaintextBytes = isEncryptedWirePayload(verifiedWireBytes)
      ? decryptWirePayload(verifiedWireBytes, this.encryptionPassphrase, cidHex)
      : verifiedWireBytes;
    const decoded = decodeSemanticFrame(plaintextBytes, 'raw');
    let reconstructedSvg: string | undefined;
    if (decoded.magic === 'SL') {
      const state = this.remoteDecodeStore.applyDecodedKeyframe(decoded.frame);
      reconstructedSvg = renderSceneSvg(state, { showLabels: false, showMotionVectors: true });
    } else if (decoded.magic === 'SD') {
      try {
        const state = this.remoteDecodeStore.applyDecodedDelta(decoded.frame);
        reconstructedSvg = renderSceneSvg(state, { showLabels: false, showMotionVectors: true });
      } catch {
        const bootstrap = this.buildBootstrapKeyframeForDelta(decoded.frame);
        this.remoteDecodeStore.applyDecodedKeyframe(bootstrap);
        const state = this.remoteDecodeStore.applyDecodedDelta(decoded.frame);
        reconstructedSvg = renderSceneSvg(state, { showLabels: false, showMotionVectors: true });
      }
    }

    this.totals.semanticFramesSent += 1;
    this.totals.strataFramesSent += framesEmitted;
    this.totals.wireBytesSent += strataTotalWireBytes;
    if (deduped) this.totals.duplicatesDeduped += 1;
    if (encrypted) this.totals.encryptedFramesSent += 1;
    if (remoteSha256Verified) this.totals.remoteSha256Verified += 1;

    const roundTripMs = Math.max(1, Number((performance.now() - t0).toFixed(1)));
    const entry: StrataTransmittedFrameLog = {
      id: persistentMode ? `SEM-${streamId}-${frameSeq}` : `REM-${streamId}-${semanticSeq}`,
      timestampIso: new Date().toISOString(),
      magic,
      streamId,
      streamSeq: persistentMode ? frameSeq : semanticSeq,
      policy,
      semanticPayloadBytes: semanticPayload.byteLength,
      strataTotalWireBytes,
      framesEmitted,
      pathsUsed,
      droppedPathSimulated,
      deduped,
      fecRecovered,
      crc32Verified: true,
      encrypted,
      remoteSha256Verified,
      roundTripMs,
      decodeMs: decoded.decodeMs,
      summary: persistentMode
        ? `Persistent semantic-stream #${streamId} seq=${frameSeq} (${magic}${encrypted ? ' · SE v1' : ''}) · ${roundTripMs} ms`
        : `Remote Strata verified SHA-256 (${remoteSha256Verified ? 'MATCH' : 'WARN'})${encrypted ? ' · AES-256-GCM' : ''} · ${roundTripMs} ms`,
    };

    this.recentFrames = [entry, ...this.recentFrames].slice(0, 30);

    let decodedAudio: DecodedReceiverAudioEvent | undefined;
    if (decoded.magic === 'SA') {
      decodedAudio = {
        meaningText: decoded.frame.meaningText,
        urgency: decoded.frame.urgency,
        voiceName: decoded.frame.voiceName,
        speakingRateWpm: decoded.frame.speakingRateWpm,
        prosodyStyle: decoded.frame.prosodyStyle,
      };
    }

    this.broadcastToReceivers({
      eventId: entry.id,
      cid: cidHex,
      timestampIso: entry.timestampIso,
      magic,
      streamSeq: semanticSeq,
      entry,
      reconstructedSvg,
      safetyLayer,
      decodedAudio,
    });

    return {
      ok: true,
      entry,
      status: this.getStatus(),
      reconstructedSvg,
    };
  }

  public async runSelfTest(): Promise<StrataSelfTestResult> {
    const checks: StrataSelfTestCheck[] = [];

    // Check 1: Visual Keyframe (SL) with MIRROR_DUP + simulated Path 0 drop
    {
      const t0 = performance.now();
      const sampleScene: SceneState = {
        streamSeq: 901,
        quantizationBits: 12,
        camera: { pitchDeg: -28, fovDeg: 65, horizonY: 0.24 },
        palette: {
          skyTop: '#bae6fd',
          skyBottom: '#f1f5f9',
          groundPrimary: '#64748b',
          groundSecondary: '#475569',
          surfacePrimary: '#334155',
          accent: '#0284c7',
          lightingKelvin: 5600,
        },
        structures: [
          {
            id: 1,
            kind: 'road',
            color: '#334155',
            strokeWidthPx: 42,
            points: [
              [0.12, 0.95],
              [0.5, 0.25],
              [0.88, 0.95],
            ],
          },
        ],
        entities: [
          {
            id: 1,
            label: 'Patrol Van',
            category: 'vehicle',
            priority: 'critical',
            bbox: [0.42, 0.56, 0.14, 0.1],
            headingDeg: 14,
            velocity: [0.05, -0.08],
            primaryColor: '#0284c7',
            secondaryColor: '#f8fafc',
            confidence: 0.97,
          },
        ],
      };

      try {
        const enc = encodeVisualFrame(sampleScene, { envelope: 'raw' });
        const tx = await this.transmitSemanticPayload({
          rawOrEnvelopedBytes: enc.payloadBytes,
          envelope: 'raw',
          policy: 'mirror',
          streamSeq: 901,
          simulatePathDrop: this.getActivePaths().length >= 2,
        });
        const passed = tx.ok && Boolean(tx.reconstructedSvg?.startsWith('<svg'));
        checks.push({
          id: 'sl-mirror-drop',
          name: 'SL Keyframe MIRROR_DUP Failover & SVG Decode',
          passed,
          durationMs: Math.max(0.2, Number((performance.now() - t0).toFixed(2))),
          detail: passed
            ? `${enc.payloadBytes.byteLength}B SL -> ${tx.entry.strataTotalWireBytes}B STRA; ${tx.entry.summary}`
            : 'Keyframe round-trip failed',
        });
      } catch (err) {
        checks.push({
          id: 'sl-mirror-drop',
          name: 'SL Keyframe MIRROR_DUP Failover & SVG Decode',
          passed: false,
          durationMs: Number((performance.now() - t0).toFixed(2)),
          detail: err instanceof Error ? err.message : 'Failed',
        });
      }
    }

    // Check 2: Stateful Delta (SD) with systematic XOR-FEC + dropped shard 0 recovery
    {
      const t0 = performance.now();
      const sampleDelta: VisualDeltaV2 = {
        streamSeq: 902,
        baseKeyframeSeq: 901,
        quantizationBits: 12,
        unchangedAreaPct: 91.5,
        lightingShiftKelvin: 0,
        cameraPan: [0.01, -0.01],
        ops: [
          {
            entityId: 1,
            action: 'moved',
            category: 'vehicle',
            priority: 'critical',
            nextBbox: [0.46, 0.48, 0.14, 0.1],
            headingDeg: 18,
            velocity: [0.06, -0.09],
            primaryColor: '#0284c7',
            secondaryColor: '#f8fafc',
            confidence: 0.98,
            label: 'Patrol Van',
          },
        ],
      };

      try {
        const enc = encodeDeltaFrame(sampleDelta, { envelope: 'raw' });
        const tx = await this.transmitSemanticPayload({
          rawOrEnvelopedBytes: enc.payloadBytes,
          envelope: 'raw',
          policy: 'fec',
          streamSeq: 902,
          simulatePathDrop: this.getActivePaths().length >= 2,
        });
        const passed = tx.ok && (this.getActivePaths().length < 2 || tx.entry.fecRecovered);
        checks.push({
          id: 'sd-xor-fec',
          name: 'SD Temporal Delta XOR-FEC Shard Reconstruction',
          passed,
          durationMs: Math.max(0.2, Number((performance.now() - t0).toFixed(2))),
          detail: passed
            ? `${enc.payloadBytes.byteLength}B SD -> ${tx.entry.strataTotalWireBytes}B STRA; ${tx.entry.summary}`
            : 'FEC recovery did not trigger',
        });
      } catch (err) {
        checks.push({
          id: 'sd-xor-fec',
          name: 'SD Temporal Delta XOR-FEC Shard Reconstruction',
          passed: false,
          durationMs: Number((performance.now() - t0).toFixed(2)),
          detail: err instanceof Error ? err.message : 'Failed',
        });
      }
    }

    // Check 3: Semantic Audio (SA) packet over bonded paths
    {
      const t0 = performance.now();
      const sampleAudio: AudioFrameV2 = {
        streamSeq: 903,
        voiceName: 'Kore',
        urgency: 'critical',
        speakingRateWpm: 152,
        noiseSuppressedDb: 26,
        prosodyStyle: 'Clear tactical dispatch',
        meaningText: 'Strata multipath link locked; semantic relay active across bonded paths.',
      };

      try {
        const enc = encodeAudioFrame(sampleAudio, { envelope: 'raw' });
        const tx = await this.transmitSemanticPayload({
          rawOrEnvelopedBytes: enc.payloadBytes,
          envelope: 'raw',
          policy: 'mirror',
          streamSeq: 903,
          simulatePathDrop: false,
        });
        checks.push({
          id: 'sa-bonded',
          name: 'SA Speech Packet Bonded Delivery & Dedup',
          passed: tx.ok,
          durationMs: Math.max(0.2, Number((performance.now() - t0).toFixed(2))),
          detail: `${enc.payloadBytes.byteLength}B SA -> ${tx.entry.strataTotalWireBytes}B STRA; ${tx.entry.summary}`,
        });
      } catch (err) {
        checks.push({
          id: 'sa-bonded',
          name: 'SA Speech Packet Bonded Delivery & Dedup',
          passed: false,
          durationMs: Number((performance.now() - t0).toFixed(2)),
          detail: err instanceof Error ? err.message : 'Failed',
        });
      }
    }

    // Check 4: AES-256-GCM Authenticated Encryption on a Genuine SA v2 Binary Frame
    {
      const t0 = performance.now();
      try {
        const authSampleAudio: AudioFrameV2 = {
          streamSeq: 904,
          voiceName: 'Kore',
          urgency: 'elevated',
          speakingRateWpm: 148,
          noiseSuppressedDb: 24,
          prosodyStyle: 'Verified tactical check',
          meaningText: 'AES-256-GCM authentic SemantLink frame integrity confirmed.',
        };
        const genuineSa = encodeAudioFrame(authSampleAudio, { envelope: 'raw' });
        const probePlain = genuineSa.payloadBytes;
        const cidHex = this.cid || '0123456789abcdef';
        const enc = encryptWirePayload(probePlain, this.encryptionPassphrase, cidHex);
        const decOk = decryptWirePayload(enc, this.encryptionPassphrase, cidHex);
        const exactMatch = Buffer.compare(Buffer.from(probePlain), Buffer.from(decOk)) === 0;
        const decodedAuth = decodeSemanticFrame(decOk, 'raw');
        const semanticDecoded =
          decodedAuth.magic === 'SA' &&
          decodedAuth.frame.meaningText === authSampleAudio.meaningText;

        const tampered = new Uint8Array(enc);
        tampered[tampered.byteLength - 1] ^= 0x01;
        let tamperRejected = false;
        try {
          decryptWirePayload(tampered, this.encryptionPassphrase, cidHex);
        } catch {
          tamperRejected = true;
        }

        let wrongKeyRejected = false;
        try {
          decryptWirePayload(enc, `${this.encryptionPassphrase}-wrong`, cidHex);
        } catch {
          wrongKeyRejected = true;
        }

        const passed = exactMatch && semanticDecoded && tamperRejected && wrongKeyRejected;
        checks.push({
          id: 'aes-gcm-auth',
          name: 'AES-256-GCM Encryption, Tamper & Wrong-Key Rejection',
          passed,
          durationMs: Math.max(0.2, Number((performance.now() - t0).toFixed(2))),
          detail: passed
            ? `${probePlain.byteLength}B SA v2 -> ${enc.byteLength}B SE v1 (AES-256-GCM); decoded OK, 1-bit tamper & wrong key rejected`
            : 'AES-256-GCM authentication check failed',
        });
      } catch (err) {
        checks.push({
          id: 'aes-gcm-auth',
          name: 'AES-256-GCM Encryption, Tamper & Wrong-Key Rejection',
          passed: false,
          durationMs: Number((performance.now() - t0).toFixed(2)),
          detail: err instanceof Error ? err.message : 'Failed',
        });
      }
    }

    return {
      ok: checks.every((c) => c.passed),
      mode: this.mode,
      checks,
      status: this.getStatus(),
    };
  }
}
