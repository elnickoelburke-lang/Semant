import {
  INTEGRATION_CONTRACT_VERSION,
  PLI_MIN_INTERVAL_MS,
  SEMANTIC_STREAM_DEFAULT_ID,
  isValidSemanticStreamId,
  normalizeStrataSemanticFrameMessage,
  normalizeStrataTelemetryMessage,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import type {
  NormalizedStrataSemanticFrame,
  NormalizedStrataTelemetry,
  PliReason,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter.ts';

/**
 * Transport & Session Layer for Independent Device 2 Receiver.
 *
 * Responsibilities (strictly separated from crypto & semantic decoding):
 * - Validate Strata concentrator URL (http:// / https:// only) and reserved streamId (2..9)
 * - Open & authenticate direct `/ws/strata` WebSocket connection as `role: 'receiver'`
 * - Deliver normalized Contract v1.1.0 `semantic-frame` and `telemetry` messages
 * - Provide authenticated HTTP cursor fallback (`GET /api/strata/stream/:streamId/frames?afterSeq=<n>`)
 * - Enforce client-side rate-limited PLI backchannel transmission (`>= 500 ms` per stream)
 * - Manage exponential-backoff auto-reconnection with missed-frame cursor catch-up
 */

export type DirectTransportState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting';

export interface StrataDirectTransportConfig {
  strataUrl: string;
  cid: string;
  token: string;
  streamId?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  autoReconnect?: boolean;
  /** Optional custom WebSocket constructor (defaults to globalThis.WebSocket). */
  webSocketImpl?: typeof WebSocket;
  /** Optional custom fetch implementation (defaults to globalThis.fetch). */
  fetchImpl?: typeof fetch;
}

export interface StrataDirectTransportCallbacks {
  onStateChange?: (state: DirectTransportState, info?: { attempt?: number; detail?: string }) => void;
  onSemanticFrame?: (frame: NormalizedStrataSemanticFrame, source: 'ws' | 'cursor') => void;
  onTelemetry?: (telemetry: NormalizedStrataTelemetry) => void;
  onAuthConfirmed?: (info: { cid: string; streamId: number }) => void;
  onError?: (error: { code: string; message: string; fatal?: boolean }) => void;
  onPliSent?: (pli: { streamId: number; missingBaseSeq: number; lastGoodSeq: number; reason: PliReason }) => void;
}

export function validateStrataConcentratorUrl(rawUrl: string): {
  httpBaseUrl: string;
  wsUrl: string;
} {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Enter a Strata concentrator URL (http:// or https://).');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid Strata concentrator URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Strata concentrator URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Strata concentrator URL must not embed credentials.');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const httpBaseUrl = `${parsed.origin}${cleanPath}`;
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${parsed.host}${cleanPath}/ws/strata`;
  return { httpBaseUrl, wsUrl };
}

export function validateSessionCid(cid: string): string {
  const clean = cid.trim().toLowerCase();
  if (!/^[0-9a-f]{8,32}$/.test(clean)) {
    throw new Error('Strata Session CID must be a valid hex string (8-32 hex characters).');
  }
  return clean;
}

export class StrataDirectTransport {
  private readonly httpBaseUrl: string;
  private readonly wsUrl: string;
  private readonly cid: string;
  private readonly token: string;
  private readonly streamId: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly autoReconnect: boolean;
  private readonly wsCtor: typeof WebSocket;
  private readonly fetchFn: typeof fetch;
  private readonly callbacks: StrataDirectTransportCallbacks;

  private state: DirectTransportState = 'disconnected';
  private ws: WebSocket | null = null;
  private manualDisconnect = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPliSentAtMs = 0;
  private pliSentCount = 0;
  private lastCursorSeq = 0;
  private hasConnectedOnce = false;

  constructor(config: StrataDirectTransportConfig, callbacks: StrataDirectTransportCallbacks = {}) {
    const validated = validateStrataConcentratorUrl(config.strataUrl);
    this.httpBaseUrl = validated.httpBaseUrl;
    this.wsUrl = validated.wsUrl;
    this.cid = validateSessionCid(config.cid);
    const cleanToken = config.token.trim();
    if (!cleanToken) {
      throw new Error('Strata session Bearer token is required for receiver authentication.');
    }
    this.token = cleanToken;

    const streamId = config.streamId ?? SEMANTIC_STREAM_DEFAULT_ID;
    if (!isValidSemanticStreamId(streamId)) {
      throw new Error(`Invalid semantic streamId ${streamId}; must be within reserved range 2..9.`);
    }
    this.streamId = streamId;
    this.reconnectBaseMs = Math.max(100, config.reconnectBaseMs ?? 1200);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, config.reconnectMaxMs ?? 10000);
    this.autoReconnect = config.autoReconnect ?? true;
    this.wsCtor = config.webSocketImpl ?? globalThis.WebSocket;
    this.fetchFn = config.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.callbacks = callbacks;
  }

  public getState(): DirectTransportState {
    return this.state;
  }

  public getSessionInfo(): {
    httpBaseUrl: string;
    wsUrl: string;
    cid: string;
    streamId: number;
    pliSentCount: number;
    lastCursorSeq: number;
  } {
    return {
      httpBaseUrl: this.httpBaseUrl,
      wsUrl: this.wsUrl,
      cid: this.cid,
      streamId: this.streamId,
      pliSentCount: this.pliSentCount,
      lastCursorSeq: this.lastCursorSeq,
    };
  }

  public updateCursorSeq(seq: number): void {
    if (Number.isInteger(seq) && seq > this.lastCursorSeq) {
      this.lastCursorSeq = seq;
    }
  }

  private setState(next: DirectTransportState, info?: { attempt?: number; detail?: string }): void {
    this.state = next;
    this.callbacks.onStateChange?.(next, info);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  public connect(): void {
    if (typeof this.wsCtor !== 'function') {
      this.callbacks.onError?.({
        code: 'WS_UNAVAILABLE',
        message: 'WebSocket client is unavailable in this environment.',
        fatal: true,
      });
      return;
    }

    this.manualDisconnect = false;
    this.clearReconnectTimer();
    this.closeSocketOnly();
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting', {
      attempt: this.reconnectAttempt,
    });

    let ws: WebSocket;
    try {
      ws = new this.wsCtor(this.wsUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to construct Strata WebSocket.';
      this.callbacks.onError?.({ code: 'WS_CONNECT_ERROR', message: msg });
      this.scheduleReconnect(msg);
      return;
    }

    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.setState('authenticating');
      try {
        // Send in-band auth frame — credentials never appear in WS URL query string
        ws.send(
          JSON.stringify({
            cid: this.cid,
            token: this.token,
            pathSlot: 0,
            role: 'receiver',
            subscribeStreams: [this.streamId],
            contractVersion: INTEGRATION_CONTRACT_VERSION,
          })
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to send /ws/strata auth frame.';
        this.callbacks.onError?.({ code: 'WS_AUTH_SEND_ERROR', message: msg });
      }
    });

    ws.addEventListener('message', (evt: MessageEvent) => {
      if (this.ws !== ws) return;
      if (typeof evt.data !== 'string') return;
      this.handleWsJsonMessage(evt.data);
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.callbacks.onError?.({
        code: 'WS_SOCKET_ERROR',
        message: 'Strata /ws/strata socket error.',
      });
    });

    ws.addEventListener('close', (evt: CloseEvent) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.manualDisconnect) {
        this.setState('disconnected');
        return;
      }
      // Standard auth failure close codes (4001/4003/1008) should not spin endlessly
      if (evt.code === 4001 || evt.code === 4003 || evt.code === 1008) {
        const reason = evt.reason || `Strata rejected receiver session (close ${evt.code}).`;
        this.setState('disconnected', { detail: reason });
        this.callbacks.onError?.({ code: 'AUTH_REJECTED', message: reason, fatal: true });
        return;
      }
      this.scheduleReconnect(evt.reason || `Connection closed (${evt.code}).`);
    });
  }

  private handleWsJsonMessage(rawText: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.callbacks.onError?.({
        code: 'MALFORMED_WS_JSON',
        message: 'Ignored malformed JSON message from Strata /ws/strata.',
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }
    const msg = parsed as Record<string, unknown>;
    const disc = msg.type ?? msg.kind;

    // 1. Auth confirmation (`connected` / `authenticated`)
    if (disc === 'connected' || disc === 'authenticated') {
      const serverCid = typeof msg.cid === 'string' ? msg.cid.trim().toLowerCase() : this.cid;
      if (serverCid !== this.cid) {
        this.callbacks.onError?.({
          code: 'CID_MISMATCH',
          message: `Session CID isolation violation: expected ${this.cid}, received ${serverCid}.`,
          fatal: true,
        });
        this.disconnect();
        return;
      }
      const wasReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.reconnectAttempt = 0;
      this.setState('connected');
      this.callbacks.onAuthConfirmed?.({ cid: this.cid, streamId: this.streamId });
      // After a network interruption, pull any missed frames via cursor fallback automatically
      if (wasReconnect && this.lastCursorSeq > 0) {
        void this.fetchMissedFramesFromCursor(this.lastCursorSeq).catch(() => {
          // Non-fatal; live WS push remains active
        });
      }
      return;
    }

    // 2. Explicit server error / auth rejection
    if (disc === 'error') {
      const status = typeof msg.status === 'number' ? msg.status : 0;
      const errText =
        typeof msg.error === 'string'
          ? msg.error
          : typeof msg.message === 'string'
            ? msg.message
            : 'Strata returned an error event.';
      const fatal = status === 401 || status === 403;
      this.callbacks.onError?.({
        code: status === 401 ? 'AUTH_401' : status === 403 ? 'FORBIDDEN_403' : status === 429 ? 'PLI_RATE_LIMITED' : 'STRATA_ERROR',
        message: errText,
        fatal,
      });
      if (fatal) {
        this.disconnect();
      }
      return;
    }

    // 3. Semantic frame push (`type: 'semantic-frame'` OR `kind: 'semantic-frame'`)
    const semanticFrame = normalizeStrataSemanticFrameMessage(msg);
    if (semanticFrame) {
      if (semanticFrame.streamId !== this.streamId) {
        // Strict stream isolation: ignore frames from other streams
        return;
      }
      if (typeof msg.cid === 'string' && msg.cid.trim().toLowerCase() !== this.cid) {
        // Strict CID isolation
        return;
      }
      if (this.state === 'authenticating') {
        this.hasConnectedOnce = true;
        this.reconnectAttempt = 0;
        this.setState('connected');
      }
      this.updateCursorSeq(semanticFrame.seq);
      this.callbacks.onSemanticFrame?.(semanticFrame, 'ws');
      return;
    }

    // 4. Live telemetry push (`type: 'telemetry'` OR `kind: 'telemetry'`)
    const telemetry = normalizeStrataTelemetryMessage(msg);
    if (telemetry) {
      this.callbacks.onTelemetry?.(telemetry);
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.manualDisconnect || !this.autoReconnect) {
      this.setState('disconnected', { detail: reason });
      return;
    }
    this.reconnectAttempt += 1;
    const delayMs = Math.min(
      this.reconnectMaxMs,
      Math.round(this.reconnectBaseMs * Math.pow(1.6, Math.min(this.reconnectAttempt - 1, 5)))
    );
    this.setState('reconnecting', {
      attempt: this.reconnectAttempt,
      detail: `${reason} Reconnecting in ${(delayMs / 1000).toFixed(1)}s...`,
    });
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      if (!this.manualDisconnect) {
        this.connect();
      }
    }, delayMs);
  }

  /**
   * Authenticated HTTP cursor fallback:
   * `GET /api/strata/stream/:streamId/frames?afterSeq=<n>`
   */
  public async fetchMissedFramesFromCursor(afterSeq?: number): Promise<{
    ok: boolean;
    status: number;
    fetchedCount: number;
    error?: string;
  }> {
    const cursor = Math.max(0, Math.floor(afterSeq ?? this.lastCursorSeq));
    const url = `${this.httpBaseUrl}/api/strata/stream/${this.streamId}/frames?afterSeq=${encodeURIComponent(
      String(cursor)
    )}`;

    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'GET',
        headers: {
          'x-strata-cid': this.cid,
          Authorization: `Bearer ${this.token}`,
        },
        signal: AbortSignal.timeout(6000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Cursor fallback network request failed.';
      this.callbacks.onError?.({ code: 'CURSOR_NETWORK_ERROR', message: msg });
      return { ok: false, status: 0, fetchedCount: 0, error: msg };
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const msg = `Cursor fallback rejected (HTTP ${res.status})${txt ? `: ${txt.slice(0, 120)}` : ''}`;
      this.callbacks.onError?.({
        code: res.status === 401 ? 'CURSOR_AUTH_401' : res.status === 403 ? 'CURSOR_FORBIDDEN_403' : 'CURSOR_HTTP_ERROR',
        message: msg,
        fatal: res.status === 401 || res.status === 403,
      });
      return { ok: false, status: res.status, fetchedCount: 0, error: msg };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return { ok: false, status: res.status, fetchedCount: 0, error: 'Malformed JSON from cursor endpoint.' };
    }

    const payload = (body && typeof body === 'object' ? body : {}) as {
      cid?: string;
      streamId?: number;
      pinnedKeyframe?: Record<string, unknown> | null;
      frames?: Array<Record<string, unknown>>;
    };

    if (typeof payload.cid === 'string' && payload.cid.trim().toLowerCase() !== this.cid) {
      return {
        ok: false,
        status: 403,
        fetchedCount: 0,
        error: 'Cursor response CID mismatch.',
      };
    }

    const items: Array<Record<string, unknown>> = [];
    if (payload.pinnedKeyframe && typeof payload.pinnedKeyframe === 'object') {
      items.push(payload.pinnedKeyframe);
    }
    if (Array.isArray(payload.frames)) {
      items.push(...payload.frames);
    }

    let fetchedCount = 0;
    for (const rawItem of items) {
      const normalized = normalizeStrataSemanticFrameMessage({
        type: 'semantic-frame',
        streamId: this.streamId,
        ...rawItem,
      });
      if (!normalized || normalized.streamId !== this.streamId) continue;
      this.updateCursorSeq(normalized.seq);
      this.callbacks.onSemanticFrame?.(normalized, 'cursor');
      fetchedCount += 1;
    }

    return { ok: true, status: res.status, fetchedCount };
  }

  /**
   * Sends a Contract v1.1.0 authenticated PLI over `/ws/strata`, strictly enforcing
   * the `>= 500 ms` per-stream rate limit client-side as well as server-side.
   */
  public sendPli(params: {
    missingBaseSeq: number;
    lastGoodSeq: number;
    reason: PliReason;
  }): { sent: boolean; rateLimited?: boolean; reason?: string } {
    const now = Date.now();
    if (now - this.lastPliSentAtMs < PLI_MIN_INTERVAL_MS) {
      return {
        sent: false,
        rateLimited: true,
        reason: `PLI rate-limited locally (min interval ${PLI_MIN_INTERVAL_MS}ms).`,
      };
    }

    if (!this.ws || this.ws.readyState !== 1) {
      return { sent: false, reason: 'Strata /ws/strata socket is not connected.' };
    }

    const missingBaseSeq = Math.max(0, Math.floor(params.missingBaseSeq));
    const lastGoodSeq = Math.max(0, Math.floor(params.lastGoodSeq));

    try {
      this.ws.send(
        JSON.stringify({
          type: 'pli',
          kind: 'pli',
          contractVersion: INTEGRATION_CONTRACT_VERSION,
          streamId: this.streamId,
          missingBaseSeq,
          lastGoodSeq,
          reason: params.reason,
          requestedAtMs: now,
        })
      );
      this.lastPliSentAtMs = now;
      this.pliSentCount += 1;
      this.callbacks.onPliSent?.({
        streamId: this.streamId,
        missingBaseSeq,
        lastGoodSeq,
        reason: params.reason,
      });
      return { sent: true };
    } catch (err) {
      return {
        sent: false,
        reason: err instanceof Error ? err.message : 'Failed to transmit PLI frame.',
      };
    }
  }

  private closeSocketOnly(): void {
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client closing');
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  public disconnect(): void {
    this.manualDisconnect = true;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.closeSocketOnly();
    this.setState('disconnected');
  }
}
