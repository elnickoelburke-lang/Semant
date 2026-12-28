import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QrCode, Radio, Square } from 'lucide-react';
import type {
  BenchmarkRun,
  CodecEngineMode,
  QuantizationBits,
  RFChannelConfig,
  SafetyLayerProof,
} from './types/codec';
import type {
  StrataBridgeMode,
  StrataBridgeStatus,
  StrataDispatchPolicy,
  StrataLinkHint,
  StrataSelfTestResult,
} from './lib/strataBridgeTypes';
import { REFERENCE_BENCHMARKS, formatBytes } from './lib/rfPhysics';
import { VisualCodecLab } from './components/VisualCodecLab';
import { AudioCodecLab } from './components/AudioCodecLab';
import { SpectrumLab } from './components/SpectrumLab';
import { BenchmarkLog } from './components/BenchmarkLog';
import { StrataTransportPanel } from './components/StrataTransportPanel';
import { LiveReceiverPanel } from './components/LiveReceiverPanel';
import { PairingQrModal } from './components/PairingQrModal';
import {
  apiUrl,
  getSavedRelayUrl,
  isNativeAppRuntime,
  saveRelayUrl,
} from './lib/apiBase';
import {
  getNativeRadioBondStatus,
  isNativeBondPluginAvailable,
  nativeDualRadioPost,
  type NativeRadioBondStatus,
} from './lib/nativeBondBridge';

type ActiveSection = 'home' | 'visual' | 'audio' | 'strata' | 'receiver' | 'spectrum' | 'benchmarks' | 'test';

const STORAGE_KEY = 'semantlink_benchmarks_v1';

function readInitialReceiverDeepLink(): { openReceiver: boolean; cid: string; relay: string } {
  if (typeof window === 'undefined') return { openReceiver: false, cid: '', relay: '' };
  const params = new URLSearchParams(window.location.search);
  const relayParam = params.get('relay')?.trim() ?? '';
  if (relayParam) {
    saveRelayUrl(relayParam);
  }
  return {
    openReceiver: params.get('view') === 'receiver',
    cid: params.get('cid')?.trim() ?? '',
    relay: relayParam,
  };
}

export default function App() {
  const [initialDeepLink] = useState(readInitialReceiverDeepLink);
  const [activeTab, setActiveTab] = useState<ActiveSection>(() =>
    initialDeepLink.openReceiver ? 'receiver' : 'home'
  );
  const [engineMode, setEngineMode] = useState<CodecEngineMode>('offline-edge');
  const [triggerNonce, setTriggerNonce] = useState<number>(0);
  const [goLiveNonce, setGoLiveNonce] = useState<number>(0);
  const [stopLiveNonce, setStopLiveNonce] = useState<number>(0);
  const [isFieldLive, setIsFieldLive] = useState<boolean>(false);
  const [liveBroadcastStats, setLiveBroadcastStats] = useState<{
    framesSent: number;
    liveKbps: number;
  }>({ framesSent: 0, liveKbps: 0 });
  const [qrModalOpen, setQrModalOpen] = useState<boolean>(false);
  const [physicalTestResult, setPhysicalTestResult] = useState<StrataSelfTestResult | null>(null);
  const [physicalTestRunning, setPhysicalTestRunning] = useState<boolean>(false);

  const [rfConfig, setRfConfig] = useState<RFChannelConfig>({
    bandwidthKbps: 128,
    snrDb: 5,
    activeTowerUsers: 95,
    spectrumSliceMhz: 20,
    quantizationBits: 12,
  });
  const preferredQuantRef = useRef<QuantizationBits>(12);

  const handleChangeRf = useCallback((next: RFChannelConfig) => {
    preferredQuantRef.current = next.quantizationBits;
    setRfConfig(next);
  }, []);

  const [liveSummary, setLiveSummary] = useState({
    rawBytes: 2764800,
    conventionalBytes: 152064,
    semanticBytes: 392,
    capacityMultiplier: 12.8,
    convLatencyMs: 9640,
    semLatencyMs: 33,
    label: 'Visual State Vector',
  });

  const [strataStatus, setStrataStatus] = useState<StrataBridgeStatus | null>(null);
  const [relayBaseUrl, setRelayBaseUrl] = useState<string>(() => getSavedRelayUrl());
  const [isNativeApp] = useState<boolean>(() => isNativeAppRuntime());
  const [nativeRadioStatus, setNativeRadioStatus] = useState<NativeRadioBondStatus>({
    available: false,
    wifiAvailable: false,
    cellularAvailable: false,
    bondedActive: false,
    activeRadioCount: 0,
  });
  const [autoTransmitStrata, setAutoTransmitStrata] = useState<boolean>(true);
  const [adaptiveQuantSync, setAdaptiveQuantSync] = useState<boolean>(true);
  const [dispatchPolicy, setDispatchPolicy] = useState<StrataDispatchPolicy>('mirror');
  const [strataBusy, setStrataBusy] = useState<boolean>(false);
  const [strataError, setStrataError] = useState<string | null>(null);

  const [benchmarks, setBenchmarks] = useState<BenchmarkRun[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as BenchmarkRun[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch {
      // Ignore storage read errors
    }
    return REFERENCE_BENCHMARKS;
  });

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(benchmarks));
    } catch {
      // Ignore quota errors
    }
  }, [benchmarks]);

  const refreshStrataStatus = useCallback(
    async (overrideBase?: string) => {
      const effectiveBase = overrideBase !== undefined ? overrideBase : relayBaseUrl;
      if (isNativeApp && !effectiveBase) {
        setStrataStatus(null);
        return;
      }
      try {
        const res = await fetch(apiUrl('/api/strata-bridge/status', effectiveBase));
        if (res.ok) {
          const data = (await res.json()) as StrataBridgeStatus;
          setStrataStatus(data);
        }
      } catch {
        // Ignore transient poll errors when offline
      }
    },
    [isNativeApp, relayBaseUrl]
  );

  const handleChangeRelayBaseUrl = useCallback(
    async (rawUrl: string) => {
      const saved = saveRelayUrl(rawUrl);
      setRelayBaseUrl(saved);
      setStrataError(null);
      await refreshStrataStatus(saved);
    },
    [refreshStrataStatus]
  );

  useEffect(() => {
    void refreshStrataStatus();
    const timer = window.setInterval(() => {
      void refreshStrataStatus();
    }, 12000);
    const handleOnline = () => {
      void refreshStrataStatus();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', handleOnline);
    };
  }, [refreshStrataStatus]);

  // Monitor native Android Wi-Fi + Cellular radio interfaces when running inside the APK
  useEffect(() => {
    if (!isNativeApp || !isNativeBondPluginAvailable()) return;
    let active = true;
    const poll = async () => {
      const st = await getNativeRadioBondStatus();
      if (active) {
        setNativeRadioStatus((prev) => ({
          ...prev,
          ...st,
        }));
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isNativeApp]);

  // Adaptive quantization sync: cap coordinate bits under congestion/degradation without clobbering manual 16-bit in normal mode
  useEffect(() => {
    if (!adaptiveQuantSync || !strataStatus?.connected) return;
    const mode = strataStatus.operationalMode;
    const ceiling = strataStatus.recommendedQuantizationBits;
    const preferred = preferredQuantRef.current;
    const targetBits: QuantizationBits =
      mode === 'survival' || mode === 'degraded'
        ? 8
        : mode === 'congested'
          ? (Math.min(preferred, Math.min(ceiling, 12)) as QuantizationBits)
          : (Math.min(preferred, ceiling) as QuantizationBits);
    setRfConfig((prev) =>
      prev.quantizationBits === targetBits ? prev : { ...prev, quantizationBits: targetBits }
    );
  }, [
    adaptiveQuantSync,
    strataStatus?.connected,
    strataStatus?.operationalMode,
    strataStatus?.recommendedQuantizationBits,
  ]);

  const strataLinkHint = useMemo<StrataLinkHint | undefined>(() => {
    if (!adaptiveQuantSync || !strataStatus?.connected) return undefined;
    const mode = strataStatus.operationalMode;
    return {
      operationalMode: mode,
      preferredQuantizationBits:
        mode === 'normal' ? undefined : strataStatus.recommendedQuantizationBits,
      effectiveCapacityKbps: rfConfig.bandwidthKbps,
    };
  }, [
    adaptiveQuantSync,
    strataStatus?.connected,
    strataStatus?.operationalMode,
    strataStatus?.recommendedQuantizationBits,
    rfConfig.bandwidthKbps,
  ]);

  const handleStrataConnect = useCallback(
    async (options: { mode: StrataBridgeMode; strataUrl?: string; cid?: string; token?: string }) => {
      if (isNativeApp && !relayBaseUrl) {
        setStrataError('Set a SemantLink Relay Server URL first to connect Strata from the offline Android APK.');
        return;
      }
      setStrataBusy(true);
      setStrataError(null);
      try {
        const res = await fetch(apiUrl('/api/strata-bridge/connect', relayBaseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(options),
        });
        const data = await res.json();
        if (!res.ok) {
          if (data.status) setStrataStatus(data.status as StrataBridgeStatus);
          throw new Error(data.error || `Connection failed (${res.status})`);
        }
        setStrataStatus(data as StrataBridgeStatus);
      } catch (err) {
        setStrataError(err instanceof Error ? err.message : 'Failed to connect to Strata.');
      } finally {
        setStrataBusy(false);
      }
    },
    [isNativeApp, relayBaseUrl]
  );

  const handleStrataDisconnect = useCallback(async () => {
    if (isNativeApp && !relayBaseUrl) return;
    setStrataBusy(true);
    setStrataError(null);
    try {
      const res = await fetch(apiUrl('/api/strata-bridge/disconnect', relayBaseUrl), { method: 'POST' });
      if (res.ok) {
        setStrataStatus((await res.json()) as StrataBridgeStatus);
      }
    } finally {
      setStrataBusy(false);
    }
  }, [isNativeApp, relayBaseUrl]);

  const handleToggleStrataPath = useCallback(
    async (slot: 0 | 1 | 2) => {
      if (isNativeApp && !relayBaseUrl) return;
      setStrataBusy(true);
      setStrataError(null);
      try {
        const res = await fetch(apiUrl('/api/strata-bridge/path-toggle', relayBaseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ slot }),
        });
        if (res.ok) {
          setStrataStatus((await res.json()) as StrataBridgeStatus);
        }
      } finally {
        setStrataBusy(false);
      }
    },
    [isNativeApp, relayBaseUrl]
  );

  const handleUpdateEncryption = useCallback(
    async (enabled: boolean, passphrase?: string) => {
      if (isNativeApp && !relayBaseUrl) return;
      setStrataBusy(true);
      setStrataError(null);
      try {
        const res = await fetch(apiUrl('/api/strata-bridge/encryption', relayBaseUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, passphrase }),
        });
        const data = await res.json();
        if (!res.ok) {
          if (data.status) setStrataStatus(data.status as StrataBridgeStatus);
          throw new Error(data.error || `Encryption update failed (${res.status})`);
        }
        setStrataStatus(data as StrataBridgeStatus);
      } catch (err) {
        setStrataError(err instanceof Error ? err.message : 'Failed to update encryption.');
      } finally {
        setStrataBusy(false);
      }
    },
    [isNativeApp, relayBaseUrl]
  );

  const handleRunStrataSelfTest = useCallback(async (): Promise<StrataSelfTestResult | null> => {
    if (isNativeApp && !relayBaseUrl) {
      setStrataError('Set a SemantLink Relay Server URL first to run Strata E2E from the Android APK.');
      return null;
    }
    setStrataBusy(true);
    setStrataError(null);
    try {
      const res = await fetch(apiUrl('/api/strata-bridge/self-test', relayBaseUrl), { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        if (data.status) setStrataStatus(data.status as StrataBridgeStatus);
        throw new Error(data.error || `Self-test failed (${res.status})`);
      }
      const typed = data as StrataSelfTestResult;
      setStrataStatus(typed.status);
      return typed;
    } catch (err) {
      setStrataError(err instanceof Error ? err.message : 'Strata self-test failed.');
      return null;
    } finally {
      setStrataBusy(false);
    }
  }, [isNativeApp, relayBaseUrl]);

  // Automatically ship every real SL / SD / SA binary frame over Strata when auto-transmit is enabled
  const handleSemanticFrameEncoded = useCallback(
    async (payload: {
      binaryBase64: string;
      magic: 'SL' | 'SD' | 'SA';
      streamSeq?: number;
      safetyLayer?: SafetyLayerProof;
    }) => {
      if (isNativeApp && !relayBaseUrl) return;
      if (!autoTransmitStrata || !strataStatus?.connected || strataStatus.activePathCount === 0) {
        return;
      }
      const clientFrameId = `${payload.magic}-${payload.streamSeq ?? Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      const requestBody = {
        binaryBase64: payload.binaryBase64,
        envelope: 'crc32',
        policy: dispatchPolicy,
        streamSeq: payload.streamSeq,
        safetyLayer: payload.safetyLayer,
        clientFrameId,
      };
      const targetEndpoint = apiUrl('/api/strata-bridge/transmit', relayBaseUrl);

      try {
        // On Android APK with native StrataBond plugin, blast simultaneously over Wi-Fi + Cellular sockets
        if (isNativeApp && isNativeBondPluginAvailable() && relayBaseUrl) {
          const nativeRes = await nativeDualRadioPost(targetEndpoint, requestBody);
          if (nativeRes) {
            setNativeRadioStatus((prev) => ({
              ...prev,
              lastWinner: nativeRes.winner,
              lastDualDispatched: nativeRes.dualDispatched,
              lastLatencyMs: nativeRes.latencyMs,
            }));
            if (nativeRes.ok && nativeRes.responseBody) {
              const parsed = JSON.parse(nativeRes.responseBody) as {
                status?: StrataBridgeStatus;
                error?: string;
              };
              if (parsed.status) {
                setStrataStatus(parsed.status);
                setStrataError(null);
              }
            }
            return;
          }
        }

        const res = await fetch(targetEndpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        const data = await res.json();
        if (res.ok && data.status) {
          setStrataStatus(data.status as StrataBridgeStatus);
          setStrataError(null);
        } else if (data.error) {
          setStrataError(String(data.error));
        }
      } catch {
        // Keep codec UI responsive even if remote Strata peer drops transiently
      }
    },
    [
      isNativeApp,
      relayBaseUrl,
      autoTransmitStrata,
      strataStatus?.connected,
      strataStatus?.activePathCount,
      dispatchPolicy,
    ]
  );

  const handleRecordBenchmark = useCallback(
    (entry: Omit<BenchmarkRun, 'id' | 'timestamp'>) => {
      const run: BenchmarkRun = {
        ...entry,
        id: `RUN-${Date.now().toString(36).toUpperCase().slice(-5)}`,
        timestamp: new Date().toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        }),
      };
      setBenchmarks((prev) => [run, ...prev]);
    },
    []
  );

  const handleClearCustom = useCallback(() => {
    setBenchmarks(REFERENCE_BENCHMARKS);
  }, []);

  const handleLiveStreamStateChange = useCallback(
    (streaming: boolean, stats: { framesSent: number; liveKbps: number }) => {
      setIsFieldLive(streaming);
      setLiveBroadcastStats(stats);
    },
    []
  );

  const handleOneTapGoLive = useCallback(async () => {
    if (isFieldLive) {
      setStopLiveNonce((n) => n + 1);
      return;
    }
    setEngineMode('offline-edge');
    setAutoTransmitStrata(true);
    setActiveTab('visual');
    if (!strataStatus?.connected && (!isNativeApp || relayBaseUrl)) {
      await handleStrataConnect({ mode: 'local' });
    }
    window.setTimeout(() => {
      setGoLiveNonce((n) => n + 1);
    }, 60);
  }, [isFieldLive, strataStatus?.connected, isNativeApp, relayBaseUrl, handleStrataConnect]);

  const handleRunPhysicalTest = useCallback(async () => {
    if (physicalTestRunning || strataBusy) return;
    setPhysicalTestRunning(true);
    setPhysicalTestResult(null);
    try {
      await refreshStrataStatus();
      if (!strataStatus?.connected && (!isNativeApp || relayBaseUrl)) {
        await handleStrataConnect({ mode: 'local' });
      }
      const result = await handleRunStrataSelfTest();
      setPhysicalTestResult(result);
      await refreshStrataStatus();
    } finally {
      setPhysicalTestRunning(false);
    }
  }, [physicalTestRunning, strataBusy, strataStatus?.connected, isNativeApp, relayBaseUrl, refreshStrataStatus, handleStrataConnect, handleRunStrataSelfTest]);

  const handlePrimaryAction = () => {
    if (activeTab === 'strata') {
      void handleRunStrataSelfTest();
    } else if (activeTab === 'audio') {
      setTriggerNonce((n) => n + 1);
    } else {
      void handleOneTapGoLive();
    }
  };

  const navItems: { id: ActiveSection; label: string }[] = [
    { id: 'home', label: 'Home' },
    { id: 'visual', label: 'Visual Codec' },
    { id: 'audio', label: 'Audio Codec' },
    { id: 'strata', label: 'Strata Link' },
    { id: 'receiver', label: 'Live Receiver' },
    { id: 'spectrum', label: 'Spectrum Lab' },
    { id: 'benchmarks', label: 'Benchmarks' },
    { id: 'test', label: 'Physical Test' },
  ];

  const latestStrataFrame = strataStatus?.recentFrames?.[0];

  return (
    <div className="min-h-screen flex flex-col bg-[#f8fafc] text-slate-900">
      {/* Strict 3-Zone Top Bar Contract */}
      <header className="sticky top-0 z-30 bg-white border-b border-slate-200">
        <div className="max-w-[1440px] mx-auto px-6 lg:px-8 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Single-line brand wordmark */}
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('visual');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            SemantLink
          </a>

          {/* Zone 2: Clean single-line text nav links */}
          <nav
            aria-label="Primary workspace navigation"
            className="flex items-center gap-6 overflow-x-auto"
          >
            {navItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveTab(item.id)}
                  className={`py-4 text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'border-sky-700 text-slate-900'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>

          {/* Zone 3: 1 primary action */}
          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={handlePrimaryAction}
              className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white rounded transition-colors whitespace-nowrap shrink-0 ${
                isFieldLive && activeTab !== 'strata' && activeTab !== 'audio'
                  ? 'bg-rose-600 hover:bg-rose-700'
                  : 'bg-sky-700 hover:bg-sky-800'
              }`}
            >
              {activeTab === 'strata' ? (
                'Run Strata E2E'
              ) : activeTab === 'audio' ? (
                'Transmit Voice'
              ) : isFieldLive ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Stop Live
                </>
              ) : (
                <>
                  <Radio className="w-3.5 h-3.5" />
                  Go Live
                </>
              )}
            </button>
          </div>
        </div>
      </header>

      <main id="top" className="flex-1 max-w-[1440px] w-full mx-auto px-6 lg:px-8 py-6 space-y-6">
        {/* Focused Editorial Context & Quantitative Telemetry Strip */}
        <section className="space-y-5">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
            <div className="space-y-1.5 max-w-2xl">
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
                Send meaning instead of raw bits.
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                Compress optical frames, temporal deltas, and field voice into sub-kilobyte mathematical descriptors
                over congested radio spectrum—then bond and deliver them over Strata multipath transport.
              </p>
            </div>
            <div className="flex flex-col sm:items-end gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setQrModalOpen(true)}
                  disabled={!strataStatus?.cid}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-semibold text-sky-900 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded transition-colors whitespace-nowrap disabled:opacity-40"
                >
                  <QrCode className="w-3.5 h-3.5" />
                  Pair Device (QR)
                </button>
                <div className="inline-flex items-center p-0.5 bg-slate-200/80 rounded border border-slate-300/70">
                  <button
                    type="button"
                    onClick={() => setEngineMode('offline-edge')}
                    className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors whitespace-nowrap ${
                      engineMode === 'offline-edge'
                        ? 'bg-white text-teal-800 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Offline Edge (0 Cloud)
                  </button>
                  <button
                    type="button"
                    onClick={() => setEngineMode('cloud-gemini')}
                    className={`px-2.5 py-1 text-xs font-semibold rounded transition-colors whitespace-nowrap ${
                      engineMode === 'cloud-gemini'
                        ? 'bg-white text-sky-800 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Cloud Gemini
                  </button>
                </div>
              </div>
              <div className="text-xs font-mono text-slate-500 tabular-nums whitespace-nowrap">
                Slice {rfConfig.spectrumSliceMhz} MHz · SNR {rfConfig.snrDb} dB · Strata{' '}
                {strataStatus?.connected
                  ? `${strataStatus.mode === 'remote' ? 'remote' : 'local'} ${strataStatus.activePathCount}/3`
                  : 'off'}
                {strataStatus?.encryptionEnabled ? ' · AES-256-GCM' : ''}
              </div>
            </div>
          </div>

          {isFieldLive && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-slate-900 text-slate-100 rounded-md border border-slate-800">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono">
                <span className="inline-flex items-center gap-1.5 font-semibold text-teal-300">
                  <Radio className="w-3.5 h-3.5 animate-pulse" />
                  LIVE FIELD BROADCAST
                </span>
                <span className="text-slate-400">·</span>
                <span>{liveBroadcastStats.framesSent} frames</span>
                <span className="text-slate-400">·</span>
                <span>{liveBroadcastStats.liveKbps.toFixed(1)} kbps</span>
                <span className="text-slate-400">·</span>
                <span>{strataStatus?.activePathCount ?? 0}/3 paths</span>
                <span className="text-slate-400">·</span>
                <span className="text-sky-300">
                  {strataStatus?.connectedReceivers ?? 0} receiver
                  {(strataStatus?.connectedReceivers ?? 0) === 1 ? '' : 's'} live
                </span>
                {nativeRadioStatus.bondedActive && (
                  <>
                    <span className="text-slate-400">·</span>
                    <span className="text-teal-300 font-semibold">WI-FI + CELL BONDED</span>
                  </>
                )}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setQrModalOpen(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 bg-white hover:bg-slate-100 rounded transition-colors"
                >
                  <QrCode className="w-3.5 h-3.5 text-sky-700" />
                  Scan QR on Device 2
                </button>
                <button
                  type="button"
                  onClick={() => setStopLiveNonce((n) => n + 1)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors"
                >
                  <Square className="w-3 h-3 fill-current" />
                  Stop
                </button>
              </div>
            </div>
          )}

          {/* Full-Width 4-Column Quantitative Telemetry Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 bg-white border border-slate-200 rounded-md divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="p-4">
              <div className="text-xs text-slate-500">Wire Payload Reduction</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-2xl font-mono font-semibold tabular-nums text-slate-900">
                  {formatBytes(liveSummary.semanticBytes)}
                </span>
                <span className="text-xs font-mono text-slate-400">
                  from {formatBytes(liveSummary.rawBytes)}
                </span>
              </div>
              <div className="mt-1 text-xs font-mono text-teal-700 tabular-nums">
                {Math.round(liveSummary.conventionalBytes / Math.max(1, liveSummary.semanticBytes))}× smaller than
                conventional bitstream
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Wireless Capacity Multiplier</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-2xl font-mono font-semibold tabular-nums text-sky-700">
                  {liveSummary.capacityMultiplier}×
                </span>
                <span className="text-xs font-mono text-slate-400">
                  in {rfConfig.spectrumSliceMhz} MHz
                </span>
              </div>
              <div className="mt-1 text-xs font-mono text-slate-500">
                Zero additional spectrum required
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500">Radio Link Delivery Latency</div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-2xl font-mono font-semibold tabular-nums text-slate-900">
                  {liveSummary.semLatencyMs}
                </span>
                <span className="text-xs font-mono text-slate-400">ms</span>
              </div>
              <div className="mt-1 text-xs font-mono text-amber-700 tabular-nums">
                vs {liveSummary.convLatencyMs} ms conventional RF
              </div>
            </div>

            <div className="p-4">
              <div className="text-xs text-slate-500 flex items-center justify-between gap-2">
                <span>Codec &amp; Strata Transport</span>
                <button
                  type="button"
                  onClick={() => setActiveTab('strata')}
                  className="text-[11px] font-mono text-sky-700 hover:underline"
                >
                  {strataStatus?.connected
                    ? `${strataStatus.mode === 'remote' ? 'REMOTE' : 'LOCAL'} ${strataStatus.activePathCount}/3`
                    : 'CONFIGURE'}
                </button>
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-lg font-semibold text-slate-900 truncate">
                  {liveSummary.label}
                </span>
              </div>
              <div className="mt-1 text-xs font-mono text-slate-500 truncate">
                {latestStrataFrame
                  ? `Last STRA: ${latestStrataFrame.magic} ${latestStrataFrame.strataTotalWireBytes}B · ${latestStrataFrame.pathsUsed.length}p`
                  : `SL/SD/SA v2 · STRA 36B · ${rfConfig.quantizationBits}-bit`}
              </div>
            </div>
          </div>
        </section>

        {/* Simple user-facing home; technical workspaces remain available below. */}
        {activeTab === 'home' && (
          <section className="space-y-6">
            <div className="max-w-3xl space-y-2">
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sky-700">SemantLink · Information exchange</p>
              <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-slate-900">Send meaning. Simply.</h1>
              <p className="text-sm leading-relaxed text-slate-600">Choose what you want to send or receive. SemantLink handles encoding and, when an eligible Strata connection is available, can transmit automatically.</p>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-7 space-y-5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><p className="text-xs text-slate-500">Connection</p><p className="mt-1 text-2xl font-semibold text-slate-900">{strataStatus?.connected ? 'Strata connected' : 'No active Strata link'}</p><p className="mt-1 text-sm text-slate-500">{strataStatus?.connected ? `${strataStatus.activePathCount} active transport path(s) · automatic transmission ${autoTransmitStrata ? 'on' : 'off'}` : 'You can still use offline encoding on this device.'}</p></div>
                <span className={`rounded-full px-3 py-1.5 text-xs font-semibold ${strataStatus?.connected ? 'bg-emerald-50 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>{strataStatus?.connected ? '● Connected' : '● Offline-ready'}</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <button type="button" onClick={() => { setEngineMode('offline-edge'); setActiveTab('visual'); }} className="rounded-xl border border-slate-200 p-5 text-left hover:border-sky-500 hover:bg-sky-50/40"><span className="text-2xl">▧</span><p className="mt-3 font-semibold text-slate-900">Send visual</p><p className="mt-1 text-sm text-slate-500">Encode an image or live camera feed.</p></button>
                <button type="button" onClick={() => { setEngineMode('offline-edge'); setActiveTab('audio'); }} className="rounded-xl border border-slate-200 p-5 text-left hover:border-sky-500 hover:bg-sky-50/40"><span className="text-2xl">♫</span><p className="mt-3 font-semibold text-slate-900">Send audio</p><p className="mt-1 text-sm text-slate-500">Prepare and transmit a voice message.</p></button>
                <button type="button" onClick={() => setActiveTab('receiver')} className="rounded-xl border border-slate-200 p-5 text-left hover:border-sky-500 hover:bg-sky-50/40"><span className="text-2xl">⌁</span><p className="mt-3 font-semibold text-slate-900">Receive on a device</p><p className="mt-1 text-sm text-slate-500">Open the receiver or pair with a QR code.</p></button>
              </div>
              <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-4">
                <button type="button" onClick={() => void handleOneTapGoLive()} className={`rounded-xl px-5 py-3 text-sm font-semibold text-white ${isFieldLive ? 'bg-rose-600 hover:bg-rose-700' : 'bg-sky-700 hover:bg-sky-800'}`}>{isFieldLive ? 'Stop live broadcast' : 'Start live broadcast'}</button>
                <button type="button" onClick={() => setQrModalOpen(true)} disabled={!strataStatus?.cid} className="rounded-xl border border-slate-200 px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40">Pair device</button>
                <button type="button" onClick={() => setActiveTab('strata')} className="rounded-xl border border-slate-200 px-5 py-3 text-sm font-semibold text-slate-700 hover:bg-slate-50">Connection settings</button>
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-500">Automatic mode uses offline encoding by default. Transmission only occurs when a real Strata connection and active path are confirmed.</div>
          </section>
        )}

        {/* Active Workspace Module */}
        {activeTab === 'visual' && (
          <VisualCodecLab
            rfConfig={rfConfig}
            onChangeRf={handleChangeRf}
            triggerNonce={triggerNonce}
            goLiveNonce={goLiveNonce}
            stopLiveNonce={stopLiveNonce}
            onLiveStreamStateChange={handleLiveStreamStateChange}
            onRecordBenchmark={handleRecordBenchmark}
            onLiveMetricsChange={setLiveSummary}
            onSemanticFrameEncoded={handleSemanticFrameEncoded}
            engineMode={engineMode}
            strataLinkHint={strataLinkHint}
          />
        )}

        {activeTab === 'audio' && (
          <AudioCodecLab
            rfConfig={rfConfig}
            onChangeRf={handleChangeRf}
            triggerNonce={triggerNonce}
            onRecordBenchmark={handleRecordBenchmark}
            onLiveMetricsChange={setLiveSummary}
            onSemanticFrameEncoded={handleSemanticFrameEncoded}
            engineMode={engineMode}
          />
        )}

        {activeTab === 'strata' && (
          <StrataTransportPanel
            status={strataStatus}
            autoTransmit={autoTransmitStrata}
            onChangeAutoTransmit={setAutoTransmitStrata}
            adaptiveQuantSync={adaptiveQuantSync}
            onChangeAdaptiveQuantSync={setAdaptiveQuantSync}
            dispatchPolicy={dispatchPolicy}
            onChangeDispatchPolicy={setDispatchPolicy}
            onRefreshStatus={refreshStrataStatus}
            onConnect={handleStrataConnect}
            onDisconnect={handleStrataDisconnect}
            onTogglePath={handleToggleStrataPath}
            onUpdateEncryption={handleUpdateEncryption}
            onRunSelfTest={handleRunStrataSelfTest}
            onOpenLiveReceiver={() => setActiveTab('receiver')}
            onShowPairingQr={() => setQrModalOpen(true)}
            relayBaseUrl={relayBaseUrl}
            onChangeRelayBaseUrl={handleChangeRelayBaseUrl}
            isNativeApp={isNativeApp}
            nativeRadioStatus={nativeRadioStatus}
            busy={strataBusy}
            errorMsg={strataError}
          />
        )}

        {activeTab === 'receiver' && (
          <LiveReceiverPanel
            defaultCid={initialDeepLink.cid || strataStatus?.cid || ''}
            defaultStrataUrl={strataStatus?.strataUrl || ''}
            connectedReceivers={strataStatus?.connectedReceivers ?? 0}
            encryptionEnabled={Boolean(strataStatus?.encryptionEnabled)}
            autoConnectOnMount={initialDeepLink.openReceiver}
            relayBaseUrl={relayBaseUrl}
            onChangeRelayBaseUrl={handleChangeRelayBaseUrl}
            onShowPairingQr={() => setQrModalOpen(true)}
            isNativeApp={isNativeApp}
          />
        )}

        {activeTab === 'spectrum' && (
          <SpectrumLab rfConfig={rfConfig} onChangeRf={handleChangeRf} />
        )}

        {activeTab === 'test' && (
          <section className="space-y-6">
            <div>
              <p className="text-xs font-semibold uppercase tracking-[0.18em] text-sky-700">Temporary verification workspace</p>
              <h1 className="mt-2 text-3xl font-bold text-slate-900">SemantLink physical test centre</h1>
              <p className="mt-2 max-w-3xl text-sm text-slate-600">Run the Strata bridge end-to-end self-test, check native radio visibility and confirm real receiver delivery. The automated test cannot by itself prove two-device radio performance.</p>
            </div>
            <div className="rounded-2xl border border-slate-200 bg-white p-5 space-y-4 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div><p className="font-semibold text-slate-900">One-click connection test</p><p className="mt-1 text-xs text-slate-500">Refresh status → run Strata bridge self-test → refresh final status.</p></div>
                <button type="button" disabled={physicalTestRunning || strataBusy} onClick={() => void handleRunPhysicalTest()} className="rounded-xl bg-sky-700 px-5 py-3 text-sm font-semibold text-white disabled:opacity-50">{physicalTestRunning ? 'Running test…' : 'Run connection test'}</button>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="rounded-xl bg-slate-50 p-4"><p className="text-xs text-slate-500">Strata link</p><p className="mt-1 font-semibold text-slate-900">{strataStatus?.connected ? 'Connected' : 'Not connected'}</p></div>
                <div className="rounded-xl bg-slate-50 p-4"><p className="text-xs text-slate-500">Active paths</p><p className="mt-1 font-semibold text-slate-900">{strataStatus?.activePathCount ?? 0}/3</p></div>
                <div className="rounded-xl bg-slate-50 p-4"><p className="text-xs text-slate-500">Native radios</p><p className="mt-1 font-semibold text-slate-900">{nativeRadioStatus.available ? `${nativeRadioStatus.activeRadioCount} available · Wi-Fi ${nativeRadioStatus.wifiAvailable ? 'on' : 'off'} · cellular ${nativeRadioStatus.cellularAvailable ? 'on' : 'off'}` : 'Native radio bridge unavailable'}</p></div>
              </div>
              {physicalTestResult && <div className={`rounded-xl border p-4 ${physicalTestResult.passed ? 'border-emerald-200 bg-emerald-50' : 'border-rose-200 bg-rose-50'}`}><p className="font-semibold">{physicalTestResult.ok ? 'Self-test passed' : 'Self-test reported a failure'}</p><p className="mt-1 text-xs">{physicalTestResult.checks.filter((check) => check.passed).length}/{physicalTestResult.checks.length} checks passed</p><div className="mt-3 space-y-1">{physicalTestResult.checks.map((check) => <p key={check.id} className="text-xs">{check.passed ? 'PASS' : 'FAIL'} · {check.name} — {check.detail}</p>)}</div></div>}
              {strataError && <p className="rounded-lg bg-rose-50 p-3 text-xs text-rose-800">{strataError}</p>}
            </div>
            <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 space-y-3">
              <h2 className="font-semibold text-amber-950">Physical receiver checks</h2>
              <p className="text-xs text-amber-800">Use Device 1 to send and Device 2 to receive. Tick only after confirming the actual device behaviour.</p>
              {['Device 2 opens the receiver using its pairing link or QR code','A real SL visual frame is received and validated','A real SA audio frame is received and validated','Receiver acknowledges delivery and the sender reports the same outcome','Interrupt Wi-Fi and confirm the actual remaining transport path behaviour','Restore connectivity and confirm the session recovers without stale success state'].map((item) => <label key={item} className="flex items-start gap-3 text-sm text-amber-950"><input type="checkbox" className="mt-1 accent-sky-700" /><span>{item}</span></label>)}
            </div>
            <div className="rounded-xl border border-slate-200 p-4 text-xs text-slate-500">The test centre does not claim hardware success from emulator, simulated or server-only results. Capture device model, Android version, timestamps and logs for each physical run.</div>
          </section>
        )}

        {activeTab === 'benchmarks' && (
          <BenchmarkLog runs={benchmarks} onClearCustom={handleClearCustom} />
        )}
      </main>

      <footer className="border-t border-slate-200 bg-white mt-10">
        <div className="max-w-[1440px] mx-auto px-6 lg:px-8 py-4 flex flex-wrap items-center justify-between gap-4 text-xs text-slate-500">
          <span>SemantLink · Semantic &amp; AI-Native Wireless Compression Workbench</span>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => setActiveTab('visual')}
              className="hover:text-slate-900"
            >
              Visual Codec
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('audio')}
              className="hover:text-slate-900"
            >
              Audio Codec
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('strata')}
              className="hover:text-slate-900"
            >
              Strata Link
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('receiver')}
              className="hover:text-slate-900"
            >
              Live Receiver
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('spectrum')}
              className="hover:text-slate-900"
            >
              Spectrum Lab
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('benchmarks')}
              className="hover:text-slate-900"
            >
              Benchmarks
            </button>
          </div>
        </div>
      </footer>
      <PairingQrModal
        open={qrModalOpen}
        onClose={() => setQrModalOpen(false)}
        cid={strataStatus?.cid || initialDeepLink.cid || ''}
        relayBaseUrl={relayBaseUrl}
        activePathCount={strataStatus?.activePathCount ?? 0}
        connectedReceivers={strataStatus?.connectedReceivers ?? 0}
        encryptionEnabled={Boolean(strataStatus?.encryptionEnabled)}
        onOpenLocalReceiver={() => setActiveTab('receiver')}
      />
    </div>
  );
}
