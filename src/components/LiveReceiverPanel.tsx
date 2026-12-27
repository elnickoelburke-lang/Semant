import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ClipboardCheck,
  Copy,
  Download,
  FileText,
  KeyRound,
  Lock,
  QrCode,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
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
import { StrataDirectReceiver } from '../lib/strataDirectReceiver';
import type { DirectReceiverStats } from '../lib/strataDirectReceiver';
import {
  SEMANTIC_STREAM_DEFAULT_ID,
  SEMANTIC_STREAM_MAX_ID,
  SEMANTIC_STREAM_MIN_ID,
} from '../../semantlink-v2/strata-integration/StrataSemanticAdapter';
import type { NormalizedStrataTelemetry } from '../../semantlink-v2/strata-integration/StrataSemanticAdapter';
import {
  decodeSemanticFrame,
  encodeVisualFrame,
  renderSceneSvg,
} from '../../semantlink-v2/packages/semantlink-core/index';
import type { SceneState } from '../../semantlink-v2/packages/semantlink-core/index';
import {
  decryptSeV1PayloadBrowser,
  encryptSeV1PayloadBrowser,
} from '../lib/browserWireCrypto';
import {
  PENDING_PHYSICAL_HARDWARE_TESTS,
  VERIFICATION_CONTRACT_VERSION,
  VERIFICATION_REPORT_SCHEMA_VERSION,
  redactSensitiveText,
  renderVerificationMarkdown,
  sanitizeEndpointOrigin,
} from '../lib/verificationReport';
import type {
  CanonicalVerificationReport,
  EvidenceLevel,
  VerificationCheckItem,
} from '../lib/verificationReport';

interface LiveReceiverPanelProps {
  defaultCid: string;
  defaultStrataUrl?: string;
  connectedReceivers: number;
  encryptionEnabled: boolean;
  autoConnectOnMount?: boolean;
  relayBaseUrl?: string;
  onChangeRelayBaseUrl?: (url: string) => Promise<void>;
  onShowPairingQr?: () => void;
  isNativeApp?: boolean;
}

type ReceiverConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
type ReceiverTransportMode = 'direct-strata' | 'semantlink-relay';

const RESERVED_STREAM_IDS = Array.from(
  { length: SEMANTIC_STREAM_MAX_ID - SEMANTIC_STREAM_MIN_ID + 1 },
  (_, idx) => SEMANTIC_STREAM_MIN_ID + idx
);

export function LiveReceiverPanel({
  defaultCid,
  defaultStrataUrl = '',
  connectedReceivers,
  encryptionEnabled,
  autoConnectOnMount = false,
  relayBaseUrl = '',
  onChangeRelayBaseUrl,
  onShowPairingQr,
  isNativeApp = false,
}: LiveReceiverPanelProps) {
  const [transportMode, setTransportMode] = useState<ReceiverTransportMode>(
    autoConnectOnMount ? 'semantlink-relay' : 'direct-strata'
  );
  const [strataUrlInput, setStrataUrlInput] = useState<string>(defaultStrataUrl);
  const [strataTokenInput, setStrataTokenInput] = useState<string>('');
  const [streamIdInput, setStreamIdInput] = useState<number>(SEMANTIC_STREAM_DEFAULT_ID);

  const [cidInput, setCidInput] = useState<string>(defaultCid);
  const [relayInput, setRelayInput] = useState<string>(relayBaseUrl);
  const [passphraseInput, setPassphraseInput] = useState<string>('');
  const [connState, setConnState] = useState<ReceiverConnectionState>('disconnected');
  const [reconnectAttempt, setReconnectAttempt] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<boolean>(false);

  const [activeCid, setActiveCid] = useState<string | null>(null);
  const [liveReceiverCount, setLiveReceiverCount] = useState<number>(connectedReceivers);
  const [latestVisual, setLatestVisual] = useState<StrataLiveBroadcastEvent | null>(null);
  const [audioFeed, setAudioFeed] = useState<StrataLiveBroadcastEvent[]>([]);
  const [recentEvents, setRecentEvents] = useState<StrataLiveBroadcastEvent[]>([]);
  const [framesReceived, setFramesReceived] = useState<number>(0);
  const [liveKbps, setLiveKbps] = useState<number>(0);

  const [directStats, setDirectStats] = useState<DirectReceiverStats | null>(null);
  const [directTelemetry, setDirectTelemetry] = useState<NormalizedStrataTelemetry | null>(null);
  const [syncingCursor, setSyncingCursor] = useState<boolean>(false);
  const [localCryptoCheckBusy, setLocalCryptoCheckBusy] = useState<boolean>(false);

  // Two-Device Physical Verification Mode state (zero secrets stored or exported)
  const [verifyModeOpen, setVerifyModeOpen] = useState<boolean>(false);
  const [verifyEvidenceLevel, setVerifyEvidenceLevel] = useState<EvidenceLevel>('simulated');
  const [verifyTesterLabel, setVerifyTesterLabel] = useState<string>('');
  const [verifyDeviceDesc, setVerifyDeviceDesc] = useState<string>('');
  const [verifyRadios, setVerifyRadios] = useState<string>('Wi-Fi + 5G/LTE');
  const [verifyNotes, setVerifyNotes] = useState<string>('');
  const [verifyDevice1DisconnectOk, setVerifyDevice1DisconnectOk] = useState<boolean>(false);
  const [verifyCursorSyncedOnce, setVerifyCursorSyncedOnce] = useState<boolean>(false);
  const [copiedVerifyMd, setCopiedVerifyMd] = useState<boolean>(false);

  const [showSafetyLayer, setShowSafetyLayer] = useState<boolean>(true);
  const [autoSpeak, setAutoSpeak] = useState<boolean>(true);

  const eventSourceRef = useRef<EventSource | null>(null);
  const directReceiverRef = useRef<StrataDirectReceiver | null>(null);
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
    if (!strataUrlInput && defaultStrataUrl) {
      setStrataUrlInput(defaultStrataUrl);
    }
  }, [defaultStrataUrl, strataUrlInput]);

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

  const recordIncomingBroadcast = useCallback((ev: StrataLiveBroadcastEvent) => {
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
        speakDecodedOfflineSpeech(ev.decodedAudio.meaningText, ev.decodedAudio.speakingRateWpm);
      }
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
      if (directReceiverRef.current) {
        directReceiverRef.current.disconnect();
        directReceiverRef.current = null;
      }
      setConnState('disconnected');
      if (isManual) {
        setActiveCid(null);
        setStatusNotice(null);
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
      if (directReceiverRef.current) {
        directReceiverRef.current.disconnect();
        directReceiverRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, [clearReconnectTimer]);

  const connectDirectStrata = useCallback(() => {
    setErrorMsg(null);
    setStatusNotice(null);
    disconnectReceiver(false);

    try {
      const receiver = new StrataDirectReceiver(
        {
          strataUrl: strataUrlInput,
          cid: cidInput,
          token: strataTokenInput,
          streamId: streamIdInput,
          passphrase: passphraseInput,
          autoReconnect: true,
        },
        {
          onStateChange: (nextState, info) => {
            if (nextState === 'authenticating' || nextState === 'connecting') {
              setConnState('connecting');
            } else if (nextState === 'connected') {
              setConnState('connected');
              setActiveCid(cidInput.trim().toLowerCase());
              setReconnectAttempt(0);
              setErrorMsg(null);
              setStatusNotice(
                `Authenticated directly to Strata /ws/strata (stream #${streamIdInput}) — independent of Device 1.`
              );
            } else if (nextState === 'reconnecting') {
              setConnState('reconnecting');
              setReconnectAttempt(info?.attempt ?? 1);
              if (info?.detail) setErrorMsg(info.detail);
            } else {
              setConnState('disconnected');
            }
            setDirectStats(receiver.getStats());
          },
          onDecodedFrame: (ev) => {
            setErrorMsg(null);
            setDirectStats(ev.stats);
            recordIncomingBroadcast(ev.broadcast);
          },
          onTelemetry: (telemetry, stats) => {
            setDirectTelemetry(telemetry);
            setDirectStats(stats);
          },
          onPliSent: (pli) => {
            setDirectStats(receiver.getStats());
            setStatusNotice(
              `Sent authenticated PLI on stream #${pli.streamId} (${pli.reason}; missing base seq=${pli.missingBaseSeq}).`
            );
          },
          onWarningOrError: (err) => {
            setDirectStats(receiver.getStats());
            setErrorMsg(err.message);
          },
        }
      );

      directReceiverRef.current = receiver;
      setDirectStats(receiver.getStats());
      receiver.connect();
    } catch (err) {
      setConnState('disconnected');
      setErrorMsg(err instanceof Error ? err.message : 'Unable to start direct Strata receiver.');
    }
  }, [
    strataUrlInput,
    cidInput,
    strataTokenInput,
    streamIdInput,
    passphraseInput,
    disconnectReceiver,
    recordIncomingBroadcast,
  ]);

  const handleManualPli = useCallback(() => {
    const rec = directReceiverRef.current;
    if (!rec) return;
    const res = rec.requestPli('missing-keyframe');
    setDirectStats(rec.getStats());
    if (!res.sent && res.reason) {
      setErrorMsg(res.reason);
    }
  }, []);

  const handleSyncCursor = useCallback(async () => {
    const rec = directReceiverRef.current;
    if (!rec) return;
    setSyncingCursor(true);
    setErrorMsg(null);
    try {
      const res = await rec.syncMissedFrames();
      setDirectStats(rec.getStats());
      if (res.ok) {
        setVerifyCursorSyncedOnce(true);
        setStatusNotice(
          `Cursor sync complete (HTTP ${res.status}): ${res.fetchedCount} frame${
            res.fetchedCount === 1 ? '' : 's'
          } inspected from Strata.`
        );
      } else if (res.error) {
        setErrorMsg(res.error);
      }
    } finally {
      setSyncingCursor(false);
    }
  }, []);

  const buildTwoDeviceReport = useCallback((): CanonicalVerificationReport => {
    const stats = directStats;
    const wsAuthed = connState === 'connected' || (stats?.framesReceived ?? 0) > 0;
    const seDecrypted = (stats?.framesDecrypted ?? 0) > 0;
    const slDecoded = (stats?.visualKeyframesDecoded ?? 0) > 0;
    const sdDecoded = (stats?.visualDeltasDecoded ?? 0) > 0;
    const saDecoded = (stats?.audioFramesDecoded ?? 0) > 0;
    const telemetrySeen = directTelemetry !== null;
    const pliSent = (stats?.pliRequestsSent ?? 0) > 0;
    const cursorVerified = verifyCursorSyncedOnce || (stats?.cursorFramesRecovered ?? 0) > 0;
    const d1Survived = verifyDevice1DisconnectOk;

    const checks: VerificationCheckItem[] = [
      {
        id: 'D2-WS-AUTH',
        name: 'Direct /ws/strata Receiver Authentication',
        category: 'receiver',
        evidenceLevel: verifyEvidenceLevel,
        status: wsAuthed ? 'passed' : 'pending-hardware',
        summary: wsAuthed
          ? `Authenticated to Strata stream #${streamIdInput} (state=${connState}).`
          : 'Not yet observed in this session.',
      },
      {
        id: 'D2-SE-DECRYPT',
        name: 'Local SE v1 AES-256-GCM Decryption',
        category: 'crypto',
        evidenceLevel: verifyEvidenceLevel,
        status: seDecrypted ? 'passed' : 'pending-hardware',
        summary: `${stats?.framesDecrypted ?? 0} decrypted, ${stats?.decryptFailures ?? 0} GCM failures.`,
      },
      {
        id: 'D2-SL-KEYFRAME',
        name: 'SL Keyframe Visual Reconstruction',
        category: 'codec',
        evidenceLevel: verifyEvidenceLevel,
        status: slDecoded ? 'passed' : 'pending-hardware',
        summary: `${stats?.visualKeyframesDecoded ?? 0} SL keyframes decoded.`,
      },
      {
        id: 'D2-SD-DELTA',
        name: 'SD Delta State Sequencing',
        category: 'codec',
        evidenceLevel: verifyEvidenceLevel,
        status: sdDecoded ? 'passed' : 'pending-hardware',
        summary: `${stats?.visualDeltasDecoded ?? 0} SD deltas applied.`,
      },
      {
        id: 'D2-SA-AUDIO',
        name: 'SA Survival Audio Reconstruction',
        category: 'codec',
        evidenceLevel: verifyEvidenceLevel,
        status: saDecoded ? 'passed' : 'pending-hardware',
        summary: `${stats?.audioFramesDecoded ?? 0} SA survival-audio frames decoded.`,
      },
      {
        id: 'D2-TELEMETRY',
        name: 'Live Strata Telemetry Ingestion',
        category: 'protocol',
        evidenceLevel: verifyEvidenceLevel,
        status: telemetrySeen ? 'passed' : 'pending-hardware',
        summary: directTelemetry
          ? `mode=${directTelemetry.operationalMode}, q=${directTelemetry.recommendedQuantizationBits}b, paths=${directTelemetry.activePathCount ?? 0}, loss=${directTelemetry.estimatedLossPct ?? 0}%.`
          : 'No telemetry frame received yet.',
      },
      {
        id: 'D2-PLI',
        name: 'Authenticated Rate-Limited PLI Request',
        category: 'protocol',
        evidenceLevel: verifyEvidenceLevel,
        status: pliSent ? 'passed' : 'pending-hardware',
        summary: `${stats?.pliRequestsSent ?? 0} authenticated PLI requests sent.`,
      },
      {
        id: 'D2-CURSOR-SYNC',
        name: 'Authenticated HTTP Cursor Fallback Sync',
        category: 'receiver',
        evidenceLevel: verifyEvidenceLevel,
        status: cursorVerified ? 'passed' : 'pending-hardware',
        summary: `${stats?.cursorFramesRecovered ?? 0} missed frames recovered via cursor endpoint.`,
      },
      {
        id: 'D2-INDEPENDENT-D1-OFF',
        name: 'Device 2 Continuity After Device 1 Disconnect',
        category: 'two-device-e2e',
        evidenceLevel: verifyEvidenceLevel,
        status: d1Survived ? 'passed' : 'pending-hardware',
        summary: d1Survived
          ? 'Tester confirmed Device 2 stayed connected and decoded independently after Device 1 disconnected.'
          : 'Awaiting tester confirmation of Device 1 disconnect test.',
      },
    ];

    const passed = checks.filter((c) => c.status === 'passed').length;
    const failed = checks.filter((c) => c.status === 'failed').length;
    const pendingHardware = checks.filter((c) => c.status === 'pending-hardware').length;
    const isPhysicalClaimed =
      verifyEvidenceLevel === 'physical-device' &&
      verifyDeviceDesc.trim().length > 0 &&
      passed > 0;

    return {
      reportSchemaVersion: VERIFICATION_REPORT_SCHEMA_VERSION,
      contractVersion: VERIFICATION_CONTRACT_VERSION,
      repository: 'semantlink-v2',
      reportKind: 'two-device-receiver-session',
      generatedAtIso: new Date().toISOString(),
      runtimeEnvironment: {
        platform: isNativeApp ? 'android-capacitor' : 'web-browser',
        isCi: false,
        isNativeCapacitor: isNativeApp,
        userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
      },
      evidenceClassification: {
        highestVerifiedLevel: verifyEvidenceLevel,
        includesPhysicalHardwareEvidence: isPhysicalClaimed,
        physicalHardwareClaimed: isPhysicalClaimed,
        honestyNotice: isPhysicalClaimed
          ? `Tester declared physical-device evidence on "${redactSensitiveText(
              verifyDeviceDesc.trim()
            )}" (${passed}/${checks.length} two-device checks observed). Bearer tokens and SE v1 passphrases are excluded from this report.`
          : `Report classified as '${verifyEvidenceLevel}' (${passed}/${checks.length} checks observed). Does NOT constitute validated two-device physical hardware sign-off.`,
      },
      summary: {
        totalChecks: checks.length,
        passed,
        failed,
        pendingHardware,
        skipped: 0,
        overallStatus: failed > 0 ? 'failed' : pendingHardware === 0 ? 'passed' : 'incomplete',
      },
      checks,
      twoDeviceSession: {
        sessionRole: 'device-2-semantlink-receiver',
        strataEndpointOrigin: sanitizeEndpointOrigin(strataUrlInput),
        cid: (activeCid || cidInput).trim().toLowerCase(),
        streamId: streamIdInput,
        testerLabel: redactSensitiveText(verifyTesterLabel.trim() || 'Unspecified Tester'),
        deviceDescription: redactSensitiveText(verifyDeviceDesc.trim() || 'Unspecified Device'),
        networkRadiosUsed: redactSensitiveText(verifyRadios.trim() || 'Unspecified'),
        declaredEvidenceLevel: verifyEvidenceLevel,
        telemetryObserved: {
          operationalMode: directTelemetry?.operationalMode ?? null,
          recommendedQuantizationBits: directTelemetry?.recommendedQuantizationBits ?? null,
          activePathCount: directTelemetry?.activePathCount ?? null,
          lossPct: directTelemetry?.estimatedLossPct ?? null,
          avgRttMs: directTelemetry?.avgRttMs ?? null,
        },
        receiverMetrics: {
          framesReceived: stats?.framesReceived ?? framesReceived,
          framesDecrypted: stats?.framesDecrypted ?? 0,
          visualKeyframesDecoded: stats?.visualKeyframesDecoded ?? 0,
          visualDeltasDecoded: stats?.visualDeltasDecoded ?? 0,
          audioFramesDecoded: stats?.audioFramesDecoded ?? 0,
          pliRequestsSent: stats?.pliRequestsSent ?? 0,
          cursorFramesRecovered: stats?.cursorFramesRecovered ?? 0,
          duplicatesRejected: stats?.duplicatesRejected ?? 0,
          malformedRejected: stats?.malformedRejected ?? 0,
          decryptFailures: stats?.decryptFailures ?? 0,
          reconnectCount: reconnectAttempt,
        },
        checklist: {
          directWsAuthenticated: wsAuthed,
          localSeV1Decrypted: seDecrypted,
          slKeyframeReconstructed: slDecoded,
          sdDeltaSequenced: sdDecoded,
          saAudioDecoded: saDecoded,
          liveTelemetryReceived: telemetrySeen,
          pliRecoveryVerified: pliSent,
          cursorSyncVerified: cursorVerified,
          device1DisconnectSurvived: d1Survived,
        },
        notes: redactSensitiveText(verifyNotes.trim()),
      },
      pendingPhysicalHardwareTests: PENDING_PHYSICAL_HARDWARE_TESTS,
    };
  }, [
    directStats,
    directTelemetry,
    connState,
    streamIdInput,
    verifyCursorSyncedOnce,
    verifyDevice1DisconnectOk,
    verifyEvidenceLevel,
    verifyDeviceDesc,
    verifyTesterLabel,
    verifyRadios,
    verifyNotes,
    isNativeApp,
    strataUrlInput,
    activeCid,
    cidInput,
    framesReceived,
    reconnectAttempt,
  ]);

  const handleDownloadVerificationJson = useCallback(() => {
    const report = buildTwoDeviceReport();
    const blob = new Blob([`${JSON.stringify(report, null, 2)}\n`], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    a.href = url;
    a.download = `semantlink-two-device-${report.evidenceClassification.highestVerifiedLevel}-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setStatusNotice(
      `Exported secret-free Two-Device Verification JSON report (${report.evidenceClassification.highestVerifiedLevel}).`
    );
  }, [buildTwoDeviceReport]);

  const handleCopyVerificationMarkdown = useCallback(async () => {
    const report = buildTwoDeviceReport();
    const md = renderVerificationMarkdown(report);
    try {
      await navigator.clipboard.writeText(md);
      setCopiedVerifyMd(true);
      setTimeout(() => setCopiedVerifyMd(false), 1800);
      setStatusNotice('Copied Two-Device Verification Markdown summary to clipboard (tokens & passphrases excluded).');
    } catch {
      setErrorMsg('Clipboard unavailable. Use Export JSON Report to download the verification artifact.');
    }
  }, [buildTwoDeviceReport]);

  const handleLocalCryptoSelfTest = useCallback(async () => {
    setLocalCryptoCheckBusy(true);
    setErrorMsg(null);
    try {
      const testCid = (cidInput.trim().toLowerCase() || 'a1b2c3d4e5f60718').replace(/[^0-9a-f]/g, '') || 'a1b2c3d4e5f60718';
      const testPass = passphraseInput.trim().length >= 4 ? passphraseInput.trim() : 'device2-local-check';
      const scene: SceneState = {
        streamSeq: 401,
        quantizationBits: 12,
        camera: { pitchDeg: -24, fovDeg: 66, horizonY: 0.28 },
        palette: {
          skyTop: '#0f172a',
          skyBottom: '#334155',
          groundPrimary: '#1e293b',
          groundSecondary: '#475569',
          surfacePrimary: '#64748b',
          accent: '#0284c7',
          lightingKelvin: 5600,
        },
        structures: [
          {
            id: 1,
            kind: 'road',
            color: '#475569',
            strokeWidthPx: 38,
            points: [
              [0.14, 0.96],
              [0.5, 0.3],
              [0.86, 0.96],
            ],
          },
        ],
        entities: [
          {
            id: 1,
            label: 'Device 2 Local Verify',
            category: 'vehicle',
            priority: 'critical',
            bbox: [0.38, 0.54, 0.16, 0.11],
            headingDeg: 22,
            velocity: [0.06, -0.05],
            primaryColor: '#0ea5e9',
            secondaryColor: '#f8fafc',
            confidence: 0.98,
          },
        ],
      };

      const encoded = encodeVisualFrame(scene, { envelope: 'raw' });
      const encrypted = await encryptSeV1PayloadBrowser(encoded.payloadBytes, testPass, testCid);
      const decrypted = await decryptSeV1PayloadBrowser(encrypted, testPass, testCid);
      const decoded = decodeSemanticFrame(decrypted, 'raw');
      if (decoded.magic !== 'SL') {
        throw new Error('Local SE v1 round-trip decoded unexpected frame type.');
      }
      const svg = renderSceneSvg(decoded.frame, { showLabels: false, showMotionVectors: true });

      const nowIso = new Date().toISOString();
      const ev: StrataLiveBroadcastEvent = {
        eventId: `LOCAL-SE-${Date.now()}`,
        cid: testCid,
        timestampIso: nowIso,
        magic: 'SL',
        streamSeq: decoded.frame.streamSeq,
        reconstructedSvg: svg,
        entry: {
          id: `LOCAL-SE-${Date.now()}`,
          timestampIso: nowIso,
          magic: 'SL',
          streamId: streamIdInput,
          streamSeq: decoded.frame.streamSeq,
          policy: 'mirror',
          semanticPayloadBytes: decrypted.byteLength,
          strataTotalWireBytes: encrypted.byteLength + 36,
          framesEmitted: 1,
          pathsUsed: [0],
          droppedPathSimulated: null,
          deduped: false,
          fecRecovered: false,
          crc32Verified: true,
          encrypted: true,
          remoteSha256Verified: null,
          roundTripMs: 0,
          decodeMs: decoded.decodeMs,
          summary: `Local browser SE v1 verify (${decrypted.byteLength}B SL -> ${encrypted.byteLength}B SE v1 -> SVG OK)`,
        },
      };
      recordIncomingBroadcast(ev);
      setStatusNotice(
        `Local browser crypto check passed: ${decrypted.byteLength}B SL encrypted into ${encrypted.byteLength}B SE v1, decrypted via WebCrypto + scrypt, and reconstructed locally.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Local SE v1 verification failed.');
    } finally {
      setLocalCryptoCheckBusy(false);
    }
  }, [cidInput, passphraseInput, streamIdInput, recordIncomingBroadcast]);

  const connectRelayReceiver = useCallback(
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
        setStatusNotice(null);
        reconnectAttemptRef.current = 0;
        setReconnectAttempt(0);
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close();
        eventSourceRef.current = null;
      }
      if (directReceiverRef.current) {
        directReceiverRef.current.disconnect();
        directReceiverRef.current = null;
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
          void connectRelayReceiver(args?.cid ?? '', args?.passphrase ?? '', true);
        }, delayMs);
      };

      try {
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
            recordIncomingBroadcast(ev);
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
      recordIncomingBroadcast,
    ]
  );

  // Immediately retry when device network comes back online after a cellular/Wi-Fi handoff
  useEffect(() => {
    const handleOnline = () => {
      if (transportMode === 'direct-strata') {
        if (directReceiverRef.current && connState === 'reconnecting') {
          directReceiverRef.current.connect();
        }
        return;
      }
      if (manualDisconnectRef.current || !lastConnectArgsRef.current) return;
      if (connState === 'reconnecting') {
        clearReconnectTimer();
        const args = lastConnectArgsRef.current;
        void connectRelayReceiver(args.cid, args.passphrase, true);
      }
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [transportMode, connState, clearReconnectTimer, connectRelayReceiver]);

  // Auto-connect if opened via shared deep link / QR scan (?view=receiver&cid=...)
  useEffect(() => {
    if (autoConnectOnMount && !autoConnectAttemptedRef.current) {
      autoConnectAttemptedRef.current = true;
      setTransportMode('semantlink-relay');
      void connectRelayReceiver(defaultCid, '', false);
    }
  }, [autoConnectOnMount, defaultCid, connectRelayReceiver]);

  const handleSwitchMode = (nextMode: ReceiverTransportMode) => {
    if (nextMode === transportMode) return;
    disconnectReceiver(true);
    setErrorMsg(null);
    setStatusNotice(null);
    setTransportMode(nextMode);
  };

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
                Independent Device 2 Receiver Console
              </h2>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              Connect directly to Strata’s <span className="font-mono">/ws/strata</span> semantic stream for
              zero-dependency local <span className="font-mono">SE v1</span> decryption and{' '}
              <span className="font-mono">SL/SD/SA</span> reconstruction, or pair via SemantLink Relay SSE.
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
                ? transportMode === 'direct-strata'
                  ? `DIRECT STRATA · #${streamIdInput}`
                  : `RELAY LIVE · ${liveReceiverCount} RX`
                : connState === 'reconnecting'
                  ? `RECONNECTING (#${reconnectAttempt})`
                  : connState === 'connecting'
                    ? 'AUTHENTICATING...'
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

        {/* Transport Mode Selector */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex items-center p-0.5 bg-slate-100 border border-slate-200 rounded">
            <button
              type="button"
              onClick={() => handleSwitchMode('direct-strata')}
              className={`px-3 py-1.5 text-xs font-semibold rounded transition-colors ${
                transportMode === 'direct-strata'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Direct Strata /ws/strata (Device 2)
            </button>
            <button
              type="button"
              onClick={() => handleSwitchMode('semantlink-relay')}
              className={`px-3 py-1.5 text-xs font-semibold rounded transition-colors ${
                transportMode === 'semantlink-relay'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              SemantLink Relay (SSE)
            </button>
          </div>

          {transportMode === 'direct-strata' && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setVerifyModeOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium border rounded transition-colors ${
                  verifyModeOpen
                    ? 'text-sky-950 bg-sky-100 border-sky-300'
                    : 'text-slate-700 bg-slate-50 hover:bg-slate-100 border-slate-200'
                }`}
              >
                <ClipboardCheck className="w-3.5 h-3.5" />
                Two-Device Verify Mode
              </button>
              <button
                type="button"
                onClick={handleLocalCryptoSelfTest}
                disabled={localCryptoCheckBusy}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-teal-900 bg-teal-50 hover:bg-teal-100 border border-teal-200 rounded transition-colors disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                {localCryptoCheckBusy ? 'Verifying...' : 'Local SE v1 Self-Test'}
              </button>
              {connState === 'connected' && (
                <>
                  <button
                    type="button"
                    onClick={handleManualPli}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded transition-colors"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    Request Keyframe (PLI)
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSyncCursor()}
                    disabled={syncingCursor}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded transition-colors disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${syncingCursor ? 'animate-spin' : ''}`} />
                    Sync Cursor
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        {/* Direct Strata /ws/strata Form */}
        {transportMode === 'direct-strata' ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              connectDirectStrata();
            }}
            className="space-y-3"
          >
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
              <div className="md:col-span-5">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Strata Concentrator URL
                </label>
                <input
                  type="url"
                  value={strataUrlInput}
                  onChange={(e) => setStrataUrlInput(e.target.value)}
                  placeholder="https://your-strata-concentrator.run.app"
                  required
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                />
              </div>

              <div className="md:col-span-3">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Strata Session CID
                </label>
                <input
                  type="text"
                  value={cidInput}
                  onChange={(e) => setCidInput(e.target.value)}
                  placeholder="16-char hex CID"
                  required
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Stream ID (2–9)
                </label>
                <select
                  value={streamIdInput}
                  onChange={(e) => setStreamIdInput(Number(e.target.value))}
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                >
                  {RESERVED_STREAM_IDS.map((id) => (
                    <option key={id} value={id}>
                      Stream #{id}
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-2 flex items-center gap-2">
                {connState === 'connected' || connState === 'reconnecting' ? (
                  <button
                    type="button"
                    onClick={() => disconnectReceiver(true)}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded transition-colors"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    {connState === 'reconnecting' ? 'Stop' : 'Disconnect'}
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={connState === 'connecting'}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 disabled:opacity-50 rounded transition-colors"
                  >
                    <Radio className="w-3.5 h-3.5" />
                    {connState === 'connecting' ? 'Linking...' : 'Connect'}
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-12 gap-3">
              <div className="md:col-span-6">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Strata Session Bearer Token{' '}
                  <span className="text-slate-400 font-normal">(held in memory only)</span>
                </label>
                <input
                  type="password"
                  value={strataTokenInput}
                  onChange={(e) => setStrataTokenInput(e.target.value)}
                  placeholder="Paste Strata session Bearer token"
                  required
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                />
              </div>

              <div className="md:col-span-6">
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  SE v1 AES-256-GCM Shared Passphrase{' '}
                  <span className="text-slate-400 font-normal">(decrypted locally in browser)</span>
                </label>
                <input
                  type="password"
                  value={passphraseInput}
                  onChange={(e) => {
                    setPassphraseInput(e.target.value);
                    directReceiverRef.current?.setPassphrase(e.target.value);
                  }}
                  placeholder="Enter shared passphrase for encrypted SE v1 frames"
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-teal-700 focus:bg-white"
                />
              </div>
            </div>

            {directStats && (
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-2 pt-1 text-[11px] font-mono">
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">STRATA LINK</div>
                  <div className="text-slate-900 font-semibold truncate">
                    {directTelemetry
                      ? `${directTelemetry.operationalMode} · ${directTelemetry.recommendedQuantizationBits}b`
                      : 'awaiting telemetry'}
                  </div>
                </div>
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">LOCAL SE v1</div>
                  <div className="text-teal-800 font-semibold">
                    {directStats.framesDecrypted} decrypted
                  </div>
                </div>
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">VISUAL STATE</div>
                  <div className="text-slate-900 font-semibold">
                    {directStats.visualKeyframesDecoded} SL · {directStats.visualDeltasDecoded} SD
                  </div>
                </div>
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">PLI / CURSOR</div>
                  <div className="text-slate-900 font-semibold">
                    {directStats.pliRequestsSent} PLI · {directStats.cursorFramesRecovered} sync
                  </div>
                </div>
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">REPLAY / DROP</div>
                  <div className="text-slate-900 font-semibold">
                    {directStats.duplicatesRejected} dup · {directStats.malformedRejected} bad
                  </div>
                </div>
                <div className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded">
                  <div className="text-slate-400">AUTH FAILS</div>
                  <div
                    className={
                      directStats.decryptFailures > 0
                        ? 'text-rose-700 font-semibold'
                        : 'text-slate-900 font-semibold'
                    }
                  >
                    {directStats.decryptFailures} GCM fail
                  </div>
                </div>
              </div>
            )}

            {verifyModeOpen && (
              <div className="mt-3 p-4 bg-slate-50 border border-slate-200 rounded space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2">
                  <div>
                    <h3 className="text-xs font-semibold text-slate-900">
                      Two-Device Verification Mode (Strata Device 1 → Transport → SemantLink Device 2)
                    </h3>
                    <p className="text-[11px] text-slate-500">
                      Generates machine-readable JSON (schema v1.0.0) and Markdown evidence with Bearer tokens &amp; passphrases automatically excluded.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadVerificationJson}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded transition-colors"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Export JSON Report
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCopyVerificationMarkdown()}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded transition-colors"
                    >
                      {copiedVerifyMd ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-teal-700" />
                          Markdown Copied
                        </>
                      ) : (
                        <>
                          <FileText className="w-3.5 h-3.5" />
                          Copy Markdown
                        </>
                      )}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Evidence Classification
                    </label>
                    <select
                      value={verifyEvidenceLevel}
                      onChange={(e) => setVerifyEvidenceLevel(e.target.value as EvidenceLevel)}
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded focus:outline-none focus:border-sky-700"
                    >
                      <option value="simulated">simulated (Loopback / Local)</option>
                      <option value="emulator">emulator (Android AVD)</option>
                      <option value="physical-device">physical-device (Real Hardware)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Tester Name / Handle
                    </label>
                    <input
                      type="text"
                      value={verifyTesterLabel}
                      onChange={(e) => setVerifyTesterLabel(e.target.value)}
                      placeholder="e.g. @volunteer-tester"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-sky-700"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Device 2 Hardware Model &amp; OS
                    </label>
                    <input
                      type="text"
                      value={verifyDeviceDesc}
                      onChange={(e) => setVerifyDeviceDesc(e.target.value)}
                      placeholder="e.g. Pixel 8 · Android 15 (APK)"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-sky-700"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-700 mb-1">
                      Active Network / Radios
                    </label>
                    <input
                      type="text"
                      value={verifyRadios}
                      onChange={(e) => setVerifyRadios(e.target.value)}
                      placeholder="e.g. Carrier 5G + Separate Wi-Fi"
                      className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-sky-700"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 text-[11px] font-mono">
                  {[
                    { label: '/ws/strata Auth', ok: connState === 'connected' || (directStats?.framesReceived ?? 0) > 0 },
                    { label: 'SE v1 Decrypt', ok: (directStats?.framesDecrypted ?? 0) > 0 },
                    { label: 'SL Keyframe', ok: (directStats?.visualKeyframesDecoded ?? 0) > 0 },
                    { label: 'SD Delta', ok: (directStats?.visualDeltasDecoded ?? 0) > 0 },
                    { label: 'SA Audio', ok: (directStats?.audioFramesDecoded ?? 0) > 0 },
                    { label: 'Telemetry', ok: directTelemetry !== null },
                    { label: 'PLI Sent', ok: (directStats?.pliRequestsSent ?? 0) > 0 },
                    { label: 'Cursor Sync', ok: verifyCursorSyncedOnce || (directStats?.cursorFramesRecovered ?? 0) > 0 },
                  ].map((item) => (
                    <div
                      key={item.label}
                      className={`px-2 py-1 rounded border flex items-center justify-between ${
                        item.ok
                          ? 'bg-teal-50 border-teal-200 text-teal-900'
                          : 'bg-white border-slate-200 text-slate-500'
                      }`}
                    >
                      <span>{item.label}</span>
                      <span className="font-semibold">{item.ok ? 'PASS' : 'WAIT'}</span>
                    </div>
                  ))}
                  <label className="col-span-2 px-2.5 py-1 rounded border border-slate-300 bg-white flex items-center gap-2 font-sans text-slate-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={verifyDevice1DisconnectOk}
                      onChange={(e) => setVerifyDevice1DisconnectOk(e.target.checked)}
                      className="rounded border-slate-300 text-teal-700 focus:ring-teal-700"
                    />
                    <span>Device 1 disconnected while Device 2 stayed live</span>
                  </label>
                </div>

                <div>
                  <label className="block text-[11px] font-medium text-slate-700 mb-1">
                    Field Observation Notes (no tokens or passphrases)
                  </label>
                  <input
                    type="text"
                    value={verifyNotes}
                    onChange={(e) => setVerifyNotes(e.target.value)}
                    placeholder="Optional notes on Wi-Fi/5G toggle recovery, handoff timing, or audio clarity"
                    className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded focus:outline-none focus:border-sky-700"
                  />
                </div>
              </div>
            )}
          </form>
        ) : (
          /* Legacy SemantLink Relay SSE Form (Preserved Unchanged) */
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void connectRelayReceiver();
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
                    {connState === 'connecting' ? 'Connecting...' : 'Connect Relay Receiver'}
                  </button>
                )}
              </div>
            </div>
          </form>
        )}

        {statusNotice && (
          <div className="flex items-start gap-2 p-3 text-xs text-teal-900 bg-teal-50 border border-teal-200 rounded">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5 text-teal-700" />
            <span>{statusNotice}</span>
          </div>
        )}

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
              <h3 className="text-sm font-semibold text-slate-900">Live Decoded Visual Feed</h3>
              {latestVisual && (
                <span className="px-2 py-0.5 text-[11px] font-mono font-semibold bg-sky-100 text-sky-900 rounded">
                  {latestVisual.magic} #{latestVisual.streamSeq}
                </span>
              )}
              {latestVisual?.entry.encrypted && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-mono font-semibold bg-teal-50 text-teal-800 border border-teal-200 rounded">
                  <Lock className="w-3 h-3" />
                  SE v1 AES-256-GCM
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
                      ? 'Listening for incoming SL / SD / SE visual frames...'
                      : transportMode === 'direct-strata'
                        ? 'Enter Strata URL, CID, and Bearer token to connect directly'
                        : 'Connect to a Strata Session CID to start receiving'}
                  </p>
                  <p className="text-xs text-slate-400 mt-1 max-w-md">
                    {connState === 'connected'
                      ? 'Frames pushed by Strata over /ws/strata are decrypted and reconstructed locally here on Device 2.'
                      : 'Or click Local SE v1 Self-Test above to verify browser-side decryption and SVG reconstruction immediately.'}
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
                No incoming SA voice frames yet. Decoded survival-audio frames arrive and speak
                automatically here.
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
                        {ev.entry.encrypted ? ' · SE v1' : ''}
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
            <span className="text-xs font-mono text-slate-500">
              CID {activeCid || cidInput || 'local'}
            </span>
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
                        <span className="text-teal-800 font-semibold"> · SE v1 AES-256-GCM</span>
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
