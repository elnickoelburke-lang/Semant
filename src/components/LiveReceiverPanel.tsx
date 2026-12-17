import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Lock,
  QrCode,
  Radio,
  ShieldAlert,
  Unlink,
  Volume2,
  VolumeX,
  Wifi,
} from 'lucide-react';
import type {
  StrataLiveBroadcastEvent,
  StrataReceiverInitPayload,
} from '../lib/strataBridgeTypes';
import { formatBytes } from '../lib/rfPhysics';
import { speakDecodedOfflineSpeech } from '../lib/offlineEdgeEngine';
import { apiUrl } from '../lib/apiBase';

interface LiveReceiverPanelProps {
  defaultCid: string;
  connectedReceivers: number;
  encryptionEnabled: boolean;
  autoConnectOnMount?: boolean;
  relayBaseUrl?: string;
  onChangeRelayBaseUrl?: (url: string) => Promise<void>;
  onShowPairingQr?: () => void;
  isNativeApp?: boolean;
}

type ReceiverConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export function LiveReceiverPanel({
  defaultCid,
  connectedReceivers,
  encryptionEnabled,
  autoConnectOnMount = false,
  relayBaseUrl = '',
  onChangeRelayBaseUrl,
  onShowPairingQr,
  isNativeApp = false,
}: LiveReceiverPanelProps) {
  const [cidInput, setCidInput] = useState<string>(defaultCid);
  const [relayInput, setRelayInput] = useState<string>(relayBaseUrl);
  const [passphraseInput, setPassphraseInput] = useState<string>('');
  const [connState, setConnState] = useState<ReceiverConnectionState>('disconnected');
  const [reconnectAttempt, setReconnectAttempt] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  const [activeCid, setActiveCid] = useState<string | null>(null);
  const [liveReceiverCount, setLiveReceiverCount] = useState<number>(connectedReceivers);
  const [latestVisual, setLatestVisual] = useState<StrataLiveBroadcastEvent | null>(null);
  const [audioFeed, setAudioFeed] = useState<StrataLiveBroadcastEvent[]>([]);
  const [recentEvents, setRecentEvents] = useState<StrataLiveBroadcastEvent[]>([]);
  const [framesReceived, setFramesReceived] = useState<number>(0);
  const [liveKbps, setLiveKbps] = useState<number>(0);

  const [showSafetyLayer, setShowSafetyLayer] = useState<boolean>(true);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(true);

  const eventSourceRef = useRef<EventSource | null>(null);
  const seenEventIdsRef = useRef<Set<string>>(new Set());
  const autoSpeakRef = useRef<boolean>(autoSpeak);
  const bitrateWindowRef = useRef<Array<{ ts: number; bytes: number }>>([]);
  const autoConnectAttemptedRef = useRef<boolean>(false);
  const manualDisconnectRef = useRef<boolean>(false);
  const reconnectTimerRef = useRef<number | null>(null);
  const reconnectAttemptRef = useRef<number>(0);
  const lastConnectArgsRef = useRef<{ cid: string; passphrase: string } | null>(null);

  useEffect(() => {
    autoSpeakRef.current = autoSpeak;
  }, [autoSpeak]);

  useEffect(() => {
    if (!cidInput && defaultCid) {
      setCidInput(defaultCid);
    }
  }, [defaultCid, cidInput]);

  useEffect(() => {
    if (connState !== 'connected') {
      setLiveReceiverCount(connectedReceivers);
    }
  }, [connectedReceivers, connState]);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const disconnectReceiver = useCallback(
    (isManual = true) => {
      if (isManual) {
        manualDisconnectRef.current = true;
        lastConnectArgsRef.current = null;
      }
      clearReconnectTimer();
      reconnectAttemptRef.current = 0;
      setReconnectAttempt(0);
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setConnState('disconnected');
      if (isManual) {
        setActiveCid(null);
      }
    },
    [clearReconnectTimer]
  );

  useEffect(() => {
    return () => {
      manualDisconnectRef.current = true;
      clearReconnectTimer();
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [clearReconnectTimer]);

  const connectReceiver = useCallback(
    async (targetCid?: string, targetPassphrase?: string, isAutoRetry = false) => {
      const resolvedCid = (targetCid ?? cidInput).trim();
      const resolvedPassphrase = targetPassphrase ?? passphraseInput;
      const effectiveRelay = relayInput.trim() || relayBaseUrl;

      if (isNativeApp && !effectiveRelay) {
        setErrorMsg(
          'Enter your SemantLink Relay Server URL first (e.g. https://... or http://192.168.x.x:3000) to connect from the Android APK.'
        );
        return;
      }

      if (onChangeRelayBaseUrl && relayInput.trim() !== relayBaseUrl) {
        await onChangeRelayBaseUrl(relayInput.trim());
      }

      manualDisconnectRef.current = false;
      clearReconnectTimer();
      lastConnectArgsRef.current = { cid: resolvedCid, passphrase: resolvedPassphrase };

      if (!isAutoRetry) {
        setErrorMsg(null);
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      setConnState(isAutoRetry ? 'reconnecting' : 'connecting');

      const scheduleAutoReconnect = (reason: string) => {
        if (manualDisconnectRef.current) return;
        const nextAttempt = reconnectAttemptRef.current + 1;
        reconnectAttemptRef.current = nextAttempt;
        setReconnectAttempt(nextAttempt);
        setConnState('reconnecting');
        const delayMs = Math.min(10000, Math.round(1500 * Math.pow(1.6, Math.min(nextAttempt - 1, 4))));
        setErrorMsg(
          `${reason} Auto-reconnecting in ${(delayMs / 1000).toFixed(1)}s (attempt ${nextAttempt})...`
        );
        clearReconnectTimer();
        reconnectTimerRef.current = window.setTimeout(() => {
          if (manualDisconnectRef.current) return;
          const args = lastConnectArgsRef.current;
          void connectReceiver(args?.cid ?? '', args?.passphrase ?? '', true);
        }, delayMs);
      };

      try {
        // Authenticate via POST so passphrase is never leaked into EventSource URL query params
        const authRes = await fetch(apiUrl('/api/strata-bridge/receiver-auth', effectiveRelay), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            cid: resolvedCid || undefined,
            passphrase: resolvedPassphrase || undefined,
            allowSessionRefresh: isAutoRetry || autoConnectOnMount,
          }),
        });
        const authData = await authRes.json().catch(() => ({}));
        if (!authRes.ok || !authData.ticket) {
          const msg = authData.error || `Receiver authentication failed (${authRes.status})`;
          // Stop auto-retry on explicit wrong passphrase (401); retry on network/5xx/restart
          if (authRes.status === 401 && /passphrase/i.test(msg)) {
            setConnState('disconnected');
            setErrorMsg(msg);
            return;
          }
          scheduleAutoReconnect(msg);
          return;
        }

        const ticket = String(authData.ticket);
        const es = new EventSource(
          apiUrl(`/api/strata-bridge/events?ticket=${encodeURIComponent(ticket)}`, effectiveRelay)
        );
        eventSourceRef.current = es;

        es.addEventListener('init', (rawEvent) => {
          try {
            const payload = JSON.parse((rawEvent as MessageEvent).data) as StrataReceiverInitPayload;
            reconnectAttemptRef.current = 0;
            setReconnectAttempt(0);
            setConnState('connected');
            setActiveCid(payload.cid);
            setCidInput(payload.cid);
            if (lastConnectArgsRef.current) {
              lastConnectArgsRef.current.cid = payload.cid;
            }
            setLiveReceiverCount(payload.connectedReceivers);
            setErrorMsg(null);

            // Seed deduplication set with historical events so reconnects never double-speak
            if (payload.latestVisualEvent) {
              seenEventIdsRef.current.add(payload.latestVisualEvent.eventId);
              setLatestVisual(payload.latestVisualEvent);
            }
            if (Array.isArray(payload.recentAudioEvents)) {
              for (const ev of payload.recentAudioEvents) {
                seenEventIdsRef.current.add(ev.eventId);
              }
              setAudioFeed(payload.recentAudioEvents);
            }
          } catch {
            // Ignore malformed init payload
          }
        });

        es.addEventListener('frame', (rawEvent) => {
          try {
            const ev = JSON.parse((rawEvent as MessageEvent).data) as StrataLiveBroadcastEvent;
            if (seenEventIdsRef.current.has(ev.eventId)) return;
            seenEventIdsRef.current.add(ev.eventId);
            if (seenEventIdsRef.current.size > 400) {
              const first = seenEventIdsRef.current.values().next().value;
              if (first) seenEventIdsRef.current.delete(first);
            }

            const now = Date.now();
            bitrateWindowRef.current = [
              ...bitrateWindowRef.current.filter((item) => now - item.ts <= 5000),
              { ts: now, bytes: ev.entry.strataTotalWireBytes },
            ];
            const totalBytes = bitrateWindowRef.current.reduce((sum, item) => sum + item.bytes, 0);
            const oldest = bitrateWindowRef.current[0]?.ts ?? now;
            const windowSec = Math.max(1, (now - oldest) / 1000 + 0.5);
            setLiveKbps(Number(((totalBytes * 8) / windowSec / 1000).toFixed(2)));
            setFramesReceived((n) => n + 1);
            setRecentEvents((prev) => [ev, ...prev].slice(0, 20));

            if (ev.magic === 'SL' || ev.magic === 'SD') {
              setLatestVisual(ev);
            } else if (ev.magic === 'SA' && ev.decodedAudio) {
              setAudioFeed((prev) => [ev, ...prev].slice(0, 25));
              if (autoSpeakRef.current) {
                speakDecodedOfflineSpeech(
                  ev.decodedAudio.meaningText,
                  ev.decodedAudio.speakingRateWpm
                );
              }
            }
          } catch {
            // Ignore malformed frame payload
          }
        });

        es.onerror = () => {
          if (eventSourceRef.current === es) {
            es.close();
            eventSourceRef.current = null;
          }
          if (manualDisconnectRef.current) return;
          scheduleAutoReconnect('Signal interrupted.');
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to reach Strata live relay.';
        scheduleAutoReconnect(msg);
      }
    },
    [
      cidInput,
      passphraseInput,
      relayInput,
      relayBaseUrl,
      isNativeApp,
      autoConnectOnMount,
      onChangeRelayBaseUrl,
      clearReconnectTimer,
    ]
  );

  // Immediately retry when device network comes back online after a cellular/Wi-Fi handoff
  useEffect(() => {
    const handleOnline = () => {
      if (manualDisconnectRef.current || !lastConnectArgsRef.current) return;
      if (connState === 'reconnecting') {
        clearReconnectTimer();
        const args = lastConnectArgsRef.current;
        void connectReceiver(args.cid, args.passphrase, true);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [connState, clearReconnectTimer, connectReceiver]);

  // Auto-connect if opened via shared deep link / QR scan (?view=receiver&cid=...)
  useEffect(() => {
    if (autoConnectOnMount && !autoConnectAttemptedRef.current) {
      autoConnectAttemptedRef.current = true;
      void connectReceiver(defaultCid, '', false);
    }
  }, [autoConnectOnMount, defaultCid, connectReceiver]);

  const handleCopyLink = async () => {
    const cid = (activeCid || cidInput || defaultCid).trim();
    const rawBase = relayInput.trim() || relayBaseUrl || window.location.origin;
    const normalizedBase = /^https?:\/\//i.test(rawBase) ? rawBase : `https://${rawBase}`;
    let url: URL;
    try {
      url = new URL(normalizedBase);
    } catch {
      url = new URL(window.location.origin);
    }
    url.searchParams.set('view', 'receiver');
    if (cid) url.searchParams.set('cid', cid);
    try {
      await navigator.clipboard.writeText(url.toString());
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setErrorMsg('Clipboard unavailable. Copy the URL from your browser address bar.');
    }
  };

  const visualSvgDataUrl = latestVisual?.reconstructedSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(latestVisual.reconstructedSvg)}`
    : '';

  const safetyAnomalies = latestVisual?.safetyLayer?.anomalies ?? [];

  return (
    <div className="space-y-6">
      {/* Pairing & Authentication Bar */}
      <section className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Radio
                className={`w-4 h-4 ${
                  connState === 'connected' ? 'text-teal-700 animate-pulse' : 'text-slate-400'
                }`}
              />
              <h2 className="text-base font-semibold text-slate-900">
                Two-Device Live Receiver Console
              </h2>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Open this console on a second phone, tablet, or browser tab to receive real-time decoded
              SL/SD scenes, safety anomaly proofs, and auto-spoken SA voice dispatches over Strata.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono font-semibold rounded border ${
                connState === 'connected'
                  ? 'bg-teal-50 border-teal-200 text-teal-800'
                  : connState === 'connecting' || connState === 'reconnecting'
                    ? 'bg-amber-50 border-amber-200 text-amber-800'
                    : 'bg-slate-50 border-slate-200 text-slate-600'
              }`}
            >
              <Wifi className="w-3.5 h-3.5" />
              {connState === 'connected'
                ? `LIVE · ${liveReceiverCount} RECEIVER${liveReceiverCount === 1 ? '' : 'S'}`
                : connState === 'reconnecting'
                  ? `RECONNECTING (#${reconnectAttempt})`
                  : connState === 'connecting'
                    ? 'PAIRING...'
                    : 'STANDBY'}
            </span>
            {onShowPairingQr && (
              <button
                type="button"
                onClick={onShowPairingQr}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-sky-900 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded transition-colors whitespace-nowrap"
              >
                <QrCode className="w-3.5 h-3.5" />
                Pairing QR
              </button>
            )}
            <button
              type="button"
              onClick={handleCopyLink}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded transition-colors whitespace-nowrap"
            >
              {copiedLink ? (
                <>
                  <Check className="w-3.5 h-3.5 text-teal-700" />
                  Link Copied
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy Link
                </>
              )}
            </button>
          </div>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void connectReceiver();
          }}
          className="space-y-3"
        >
          {isNativeApp && (
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1">
                SemantLink Relay Server URL (for two-device APK pairing)
              </label>
              <input
                type="url"
                value={relayInput}
                onChange={(e) => setRelayInput(e.target.value)}
                placeholder="https://your-semantlink.run.app or http://192.168.1.50:3000"
                className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
              />
            </div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
          <div className="md:col-span-4">
            <label className="block text-xs font-medium text-slate-700 mb-1">
              Strata Session CID
            </label>
            <input
              type="text"
              value={cidInput}
              onChange={(e) => setCidInput(e.target.value)}
              placeholder={defaultCid || 'Auto-detect active CID'}
              className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
            />
          </div>

          <div className="md:col-span-5">
            <label className="block text-xs font-medium text-slate-700 mb-1">
              AES-256-GCM Shared Passphrase{' '}
              <span className="text-slate-400 font-normal">
                ({encryptionEnabled ? 'required if custom key set' : 'optional'})
              </span>
            </label>
            <input
              type="password"
              value={passphraseInput}
              onChange={(e) => setPassphraseInput(e.target.value)}
              placeholder="Leave blank for default session key, or enter custom passphrase"
              className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-teal-700 focus:bg-white"
            />
          </div>

          <div className="md:col-span-3 flex items-center gap-2">
            {connState === 'connected' || connState === 'reconnecting' ? (
              <button
                type="button"
                onClick={() => disconnectReceiver(true)}
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded transition-colors"
              >
                <Unlink className="w-3.5 h-3.5" />
                {connState === 'reconnecting' ? 'Cancel Retry' : 'Disconnect'}
              </button>
            ) : (
              <button
                type="submit"
                disabled={connState === 'connecting'}
                className="w-full inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 disabled:opacity-50 rounded transition-colors"
              >
                <Radio className="w-3.5 h-3.5" />
                {connState === 'connecting' ? 'Connecting...' : 'Connect Live Receiver'}
              </button>
            )}
          </div>
          </div>
        </form>

        {errorMsg && (
          <div className="flex items-start gap-2 p-3 text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>

      {/* Live Visual Viewport (8 cols) + Incoming Voice Feed (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <section className="lg:col-span-8 bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                Live Decoded Visual Feed
              </h3>
              {latestVisual && (
                <span className="px-2 py-0.5 text-[11px] font-mono font-semibold bg-sky-100 text-sky-900 rounded">
                  {latestVisual.magic} #{latestVisual.streamSeq}
                </span>
              )}
              {latestVisual?.entry.encrypted && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono font-semibold bg-teal-50 text-teal-800 border border-teal-200 rounded">
                  <Lock className="w-3 h-3" />
                  AES-256-GCM
                </span>
              )}
            </div>

            <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-slate-600">
              <span>{liveKbps.toFixed(2)} kbps</span>
              <span>·</span>
              <span>{framesReceived} rx</span>
              <button
                type="button"
                onClick={() => setShowSafetyLayer((v) => !v)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded border text-xs font-sans font-medium transition-colors ${
                  showSafetyLayer
                    ? 'border-amber-600 bg-amber-50 text-amber-900'
                    : 'border-slate-300 bg-white text-slate-600'
                }`}
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                Safety Layer
              </button>
            </div>
          </div>

          <div className="p-5 space-y-3">
            <div className="relative aspect-video w-full rounded border border-slate-200 bg-slate-950 overflow-hidden">
              {visualSvgDataUrl ? (
                <>
                  {showSafetyLayer && latestVisual?.safetyLayer?.microThumbnailDataUrl && (
                    <img
                      src={latestVisual.safetyLayer.microThumbnailDataUrl}
                      alt="Received safety micro-thumbnail underlay"
                      className="absolute inset-0 w-full h-full object-cover opacity-55 blur-[1px]"
                    />
                  )}
                  <img
                    src={visualSvgDataUrl}
                    alt="Live reconstructed SemantLink scene"
                    className={`relative w-full h-full object-cover block ${
                      showSafetyLayer && latestVisual?.safetyLayer?.microThumbnailDataUrl
                        ? 'opacity-85 mix-blend-multiply'
                        : ''
                    }`}
                  />
                  {showSafetyLayer && safetyAnomalies.length > 0 && (
                    <svg
                      viewBox="0 0 1000 562"
                      preserveAspectRatio="none"
                      className="pointer-events-none absolute inset-0 w-full h-full"
                    >
                      {safetyAnomalies.map((anom) => (
                        <g key={anom.id}>
                          <rect
                            x={anom.bbox[0] * 1000}
                            y={anom.bbox[1] * 562}
                            width={anom.bbox[2] * 1000}
                            height={anom.bbox[3] * 562}
                            fill="rgba(245, 158, 11, 0.16)"
                            stroke="#d97706"
                            strokeWidth="2.5"
                            strokeDasharray="6 4"
                          />
                          <text
                            x={anom.bbox[0] * 1000 + 4}
                            y={Math.max(14, anom.bbox[1] * 562 - 4)}
                            fill="#fef3c7"
                            stroke="#92400e"
                            strokeWidth="0.6"
                            fontSize="11"
                            fontFamily="monospace"
                            fontWeight="700"
                          >
                            ANOMALY
                          </text>
                        </g>
                      ))}
                    </svg>
                  )}

                  {latestVisual && (
                    <div className="absolute inset-x-0 bottom-0 px-3 py-2 bg-gradient-to-t from-slate-950/90 via-slate-950/50 to-transparent flex flex-wrap items-center justify-between gap-2 text-xs font-mono text-slate-100 tabular-nums">
                      <span>
                        {latestVisual.magic} {formatBytes(latestVisual.entry.semanticPayloadBytes)} →{' '}
                        {formatBytes(latestVisual.entry.strataTotalWireBytes)} STRA · Paths{' '}
                        {latestVisual.entry.pathsUsed.map((p) => `P${p}`).join('+')}
                      </span>
                      <span>
                        ● CRC-32 OK
                        {latestVisual.entry.fecRecovered ? ' · XOR-FEC' : ''}
                        {latestVisual.entry.deduped ? ' · Deduped' : ''} ·{' '}
                        {latestVisual.entry.decodeMs.toFixed(1)} ms
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center text-slate-300">
                  <Radio className="w-7 h-7 text-slate-500 mb-3" />
                  <p className="text-sm font-medium text-white">
                    {connState === 'connected'
                      ? 'Listening for incoming SL / SD visual frames...'
                      : 'Connect to a Strata Session CID to start receiving'}
                  </p>
                  <p className="text-xs text-slate-400 mt-1 max-w-md">
                    {connState === 'connected'
                      ? 'Run an encode or start Continuous Live Camera Stream on the transmitter device — reconstructed scenes appear here instantly.'
                      : 'Click Connect Live Receiver above, or open the copied receiver link on a second device.'}
                  </p>
                </div>
              )}
            </div>

            {latestVisual?.safetyLayer && (
              <div
                className={`px-3.5 py-2.5 rounded border text-xs flex flex-wrap items-center justify-between gap-2 ${
                  safetyAnomalies.length > 0
                    ? 'bg-amber-50 border-amber-200 text-amber-950'
                    : 'bg-teal-50/70 border-teal-200 text-teal-900'
                }`}
              >
                <span className="font-medium">
                  {safetyAnomalies.length > 0
                    ? `Safety Alert: ${safetyAnomalies.length} unclassified high-contrast region${
                        safetyAnomalies.length === 1 ? '' : 's'
                      } flagged on receiver`
                    : 'Safety Verification: All high-contrast regions classified inside semantic boxes'}
                </span>
                <span className="font-mono text-[11px] tabular-nums">
                  Micro-thumb {latestVisual.safetyLayer.microThumbnailBytes} B · Coverage{' '}
                  {latestVisual.safetyLayer.coveragePct}%
                </span>
              </div>
            )}
          </div>
        </section>

        {/* Right: Incoming Voice Dispatch Feed (SA frames) */}
        <section className="lg:col-span-4 bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-4 py-3.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Incoming Voice Dispatches</h3>
              <p className="text-[11px] text-slate-500">Decoded SA frames · local OS TTS</p>
            </div>
            <button
              type="button"
              onClick={() => setAutoSpeak((v) => !v)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded border transition-colors ${
                autoSpeak
                  ? 'border-teal-600 bg-teal-50 text-teal-900'
                  : 'border-slate-300 bg-white text-slate-600'
              }`}
            >
              {autoSpeak ? <Volume2 className="w-3.5 h-3.5" /> : <VolumeX className="w-3.5 h-3.5" />}
              {autoSpeak ? 'Auto-Speak ON' : 'Muted'}
            </button>
          </div>

          <div className="divide-y divide-slate-100 max-h-[440px] overflow-y-auto">
            {audioFeed.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-500">
                No incoming SA voice frames yet. Transmit a voice dispatch from Audio Codec and it
                will appear and speak automatically here.
              </div>
            ) : (
              audioFeed.map((ev) => {
                const audio = ev.decodedAudio;
                if (!audio) return null;
                const urgencyBadge =
                  audio.urgency === 'critical'
                    ? 'bg-rose-100 text-rose-800 border-rose-200'
                    : audio.urgency === 'elevated'
                      ? 'bg-amber-100 text-amber-900 border-amber-200'
                      : 'bg-slate-100 text-slate-700 border-slate-200';

                return (
                  <div key={ev.eventId} className="p-4 space-y-2 hover:bg-slate-50/60">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`px-1.5 py-0.5 text-[10px] font-mono font-semibold uppercase border rounded ${urgencyBadge}`}
                      >
                        {audio.urgency}
                      </span>
                      <span className="text-[11px] font-mono text-slate-400">
                        {new Date(ev.timestampIso).toLocaleTimeString()} ·{' '}
                        {ev.entry.semanticPayloadBytes} B
                      </span>
                    </div>
                    <p className="text-xs text-slate-900 leading-relaxed font-medium">
                      “{audio.meaningText}”
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <span className="text-[11px] font-mono text-slate-500">
                        Voice {audio.voiceName} · {audio.speakingRateWpm} WPM
                        {ev.entry.encrypted ? ' · AES-256' : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          speakDecodedOfflineSpeech(audio.meaningText, audio.speakingRateWpm)
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-sky-800 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded"
                      >
                        <Volume2 className="w-3 h-3" />
                        Replay
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>

      {/* Received Frame Wire Ledger */}
      {recentEvents.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-3 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">
              Live Receiver Wire Stream ({recentEvents.length} recent)
            </h3>
            <span className="text-xs font-mono text-slate-500">CID {activeCid}</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-[11px] font-mono text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-2">Time</th>
                  <th className="px-4 py-2">Frame</th>
                  <th className="px-4 py-2">Payload → STRA</th>
                  <th className="px-4 py-2">Paths</th>
                  <th className="px-4 py-2">Security &amp; Integrity</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {recentEvents.map((ev) => (
                  <tr key={ev.eventId} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2 text-slate-500 whitespace-nowrap">
                      {new Date(ev.timestampIso).toLocaleTimeString()}
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      <span className="font-semibold text-slate-900">{ev.magic}</span>{' '}
                      <span className="text-slate-400">#{ev.streamSeq}</span>
                    </td>
                    <td className="px-4 py-2 tabular-nums text-slate-900 whitespace-nowrap">
                      {ev.entry.semanticPayloadBytes} B → {ev.entry.strataTotalWireBytes} B
                    </td>
                    <td className="px-4 py-2 text-slate-700 whitespace-nowrap">
                      {ev.entry.pathsUsed.map((s) => `P${s}`).join(' + ')}
                    </td>
                    <td className="px-4 py-2 font-sans text-slate-700">
                      <span className="text-teal-700 font-medium">CRC-32 OK</span>
                      {ev.entry.encrypted && (
                        <span className="text-teal-800 font-semibold"> · AES-256-GCM</span>
                      )}
                      {ev.entry.fecRecovered && (
                        <span className="text-sky-700 font-medium"> · XOR-FEC</span>
                      )}
                      {ev.entry.deduped && <span className="text-slate-500"> · Deduped</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
