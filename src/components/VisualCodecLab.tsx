import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Upload,
  Camera,
  SlidersHorizontal,
  Copy,
  Check,
  Layers,
  Crosshair,
  RefreshCw,
  AlertCircle,
  Download,
  X,
  Radio,
  Square,
} from 'lucide-react';
import type {
  CodecEngineMode,
  DeltaEncodeResponse,
  QuantizationBits,
  RFChannelConfig,
  SafetyLayerProof,
  VisualEncodeResponse,
} from '../types/codec';
import { SCENE_PRESETS, imageUrlToBase64 } from '../lib/presets';
import { computeRFLinkMetrics, formatBitrate, formatBytes } from '../lib/rfPhysics';
import { renderConventionalDegradedCanvas, type DegradedVisualResult } from '../lib/channelDegrader';
import {
  computeSafetyLayerProof,
  encodeDeltaOfflineEdge,
  encodeVisualOfflineEdge,
} from '../lib/offlineEdgeEngine';
import { apiUrl } from '../lib/apiBase';
import type { StrataLinkHint } from '../lib/strataBridgeTypes';
import { selectAdaptiveQuantization } from '../../semantlink-v2/packages/semantlink-core/codec';

interface VisualCodecLabProps {
  rfConfig: RFChannelConfig;
  onChangeRf: (next: RFChannelConfig) => void;
  triggerNonce: number;
  onRecordBenchmark: (entry: {
    mode: 'Visual' | 'Delta';
    sourceName: string;
    rawBytes: number;
    conventionalBytes: number;
    semanticBytes: number;
    compressionVsConventional: number;
    capacityMultiplier: number;
    snrDb: number;
    latencyMs: number;
  }) => void;
  onLiveMetricsChange: (summary: {
    rawBytes: number;
    semanticBytes: number;
    conventionalBytes: number;
    capacityMultiplier: number;
    convLatencyMs: number;
    semLatencyMs: number;
    label: string;
  }) => void;
  onSemanticFrameEncoded?: (payload: {
    binaryBase64: string;
    magic: 'SL' | 'SD';
    streamSeq?: number;
    safetyLayer?: SafetyLayerProof;
  }) => void;
  engineMode: CodecEngineMode;
  goLiveNonce?: number;
  stopLiveNonce?: number;
  onLiveStreamStateChange?: (
    streaming: boolean,
    stats: { framesSent: number; liveKbps: number }
  ) => void;
  strataLinkHint?: StrataLinkHint;
}

type VisualMode = 'full' | 'delta';
type ViewportMode = 'split' | 'wipe' | 'graph';
type ReceiverView = 'neural' | 'vector';
type InspectorTab = 'entities' | 'hex' | 'json';

export function VisualCodecLab({
  rfConfig,
  onChangeRf,
  triggerNonce,
  onRecordBenchmark,
  onLiveMetricsChange,
  onSemanticFrameEncoded,
  engineMode,
  goLiveNonce = 0,
  stopLiveNonce = 0,
  onLiveStreamStateChange,
  strataLinkHint,
}: VisualCodecLabProps) {
  const [mode, setMode] = useState<VisualMode>('full');
  const [selectedPresetId, setSelectedPresetId] = useState<string>(SCENE_PRESETS[0].id);
  const [sourceUrl, setSourceUrl] = useState<string>(SCENE_PRESETS[0].imageUrl);
  const [sourceName, setSourceName] = useState<string>(SCENE_PRESETS[0].name);
  const [deltaFrameBUrl, setDeltaFrameBUrl] = useState<string>(
    SCENE_PRESETS[0].deltaPairUrl || SCENE_PRESETS[1].imageUrl
  );
  const [deltaFrameBName, setDeltaFrameBName] = useState<string>(
    SCENE_PRESETS[0].deltaPairName || SCENE_PRESETS[1].name
  );

  const [viewportMode, setViewportMode] = useState<ViewportMode>('split');
  const [receiverView, setReceiverView] = useState<ReceiverView>('neural');
  const [showOverlay, setShowOverlay] = useState<boolean>(true);
  const [showSafetyUnderlay, setShowSafetyUnderlay] = useState<boolean>(true);
  const [showCrosshair, setShowCrosshair] = useState<boolean>(false);
  const [wipePercent, setWipePercent] = useState<number>(50);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('entities');
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [probeCoord, setProbeCoord] = useState<{ x: number; y: number } | null>(null);

  const [isEncoding, setIsEncoding] = useState<boolean>(false);
  const [encodeStage, setEncodeStage] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copiedJson, setCopiedJson] = useState<boolean>(false);

  const [visualResult, setVisualResult] = useState<VisualEncodeResponse | null>(null);
  const [deltaResult, setDeltaResult] = useState<DeltaEncodeResponse | null>(null);
  const [degradedStats, setDegradedStats] = useState<DegradedVisualResult>({
    psnrDb: 21.4,
    ssimEstimate: 0.48,
    droppedPacketsPct: 24,
    effectiveJpegQuality: 0.18,
    stalled: false,
  });

  // Webcam capture state
  const [cameraOpen, setCameraOpen] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Continuous live camera streaming state (1 / 2 / 4 FPS)
  const [isLiveStreaming, setIsLiveStreaming] = useState<boolean>(false);
  const [streamFps, setStreamFps] = useState<1 | 2 | 4>(2);
  const [streamStats, setStreamStats] = useState<{
    framesSent: number;
    totalWireBytes: number;
    liveKbps: number;
    avgFrameBytes: number;
    lastMagic: 'SL' | 'SD' | null;
  }>({
    framesSent: 0,
    totalWireBytes: 0,
    liveKbps: 0,
    avgFrameBytes: 0,
    lastMagic: null,
  });
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const liveStreamRef = useRef<MediaStream | null>(null);
  const liveIntervalRef = useRef<number | null>(null);
  const streamBusyRef = useRef<boolean>(false);
  const prevStreamFrameUrlRef = useRef<string | null>(null);
  const streamFrameIndexRef = useRef<number>(0);
  const streamBaseSeqRef = useRef<number>(1);
  const streamWindowRef = useRef<Array<{ ts: number; bytes: number }>>([]);
  const rfConfigRef = useRef<RFChannelConfig>(rfConfig);
  const strataLinkHintRef = useRef<StrataLinkHint | undefined>(strataLinkHint);
  const lastEncodedQuantRef = useRef<QuantizationBits | null>(null);
  const onSemanticFrameEncodedRef = useRef(onSemanticFrameEncoded);

  useEffect(() => {
    rfConfigRef.current = rfConfig;
  }, [rfConfig]);

  useEffect(() => {
    strataLinkHintRef.current = strataLinkHint;
  }, [strataLinkHint]);

  useEffect(() => {
    onSemanticFrameEncodedRef.current = onSemanticFrameEncoded;
  }, [onSemanticFrameEncoded]);

  const convCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const wipeConvCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputBRef = useRef<HTMLInputElement | null>(null);
  const lastTriggerRef = useRef<number>(triggerNonce);
  const lastGoLiveRef = useRef<number>(goLiveNonce);
  const lastStopLiveRef = useRef<number>(stopLiveNonce);

  const activeSourceUrl = mode === 'delta' ? deltaFrameBUrl : sourceUrl;

  const activeConvBytes =
    mode === 'delta'
      ? deltaResult?.metrics.estimatedH264PFrameBytes ?? 38707
      : visualResult?.metrics.estimatedJpegBytes ?? 152064;
  const activeSemBytes =
    mode === 'delta'
      ? deltaResult?.metrics.fecProtectedBytes ?? 128
      : visualResult?.metrics.fecProtectedBytes ?? 392;
  const activeRawBytes =
    mode === 'delta'
      ? deltaResult?.metrics.rawFrameBBytes ?? 2764800
      : visualResult?.metrics.rawRgbBytes ?? 2764800;

  const rfLink = computeRFLinkMetrics(rfConfig, activeConvBytes, activeSemBytes, mode === 'delta' ? 15 : 10);

  // Sync top-level telemetry ribbon whenever link or codec metrics change
  useEffect(() => {
    onLiveMetricsChange({
      rawBytes: activeRawBytes,
      conventionalBytes: activeConvBytes,
      semanticBytes: activeSemBytes,
      capacityMultiplier: rfLink.wirelessCapacityMultiplier,
      convLatencyMs: rfLink.conventionalFrameLatencyMs,
      semLatencyMs: rfLink.semanticFrameLatencyMs,
      label: mode === 'delta' ? 'Semantic Delta Frame' : 'Visual State Vector',
    });
  }, [
    activeRawBytes,
    activeConvBytes,
    activeSemBytes,
    rfLink.wirelessCapacityMultiplier,
    rfLink.conventionalFrameLatencyMs,
    rfLink.semanticFrameLatencyMs,
    mode,
    onLiveMetricsChange,
  ]);

  // Re-render real conventional RF-degraded canvas whenever source image or RF channel parameters change
  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = async () => {
      if (cancelled) return;
      if (convCanvasRef.current) {
        const res = await renderConventionalDegradedCanvas(img, convCanvasRef.current, rfConfig);
        if (!cancelled) setDegradedStats(res);
      }
      if (wipeConvCanvasRef.current) {
        await renderConventionalDegradedCanvas(img, wipeConvCanvasRef.current, rfConfig);
      }
    };
    img.src = activeSourceUrl;
    return () => {
      cancelled = true;
    };
  }, [activeSourceUrl, rfConfig, viewportMode]);

  // Run full visual or delta semantic encode + neural reconstruction
  const runEncodePipeline = useCallback(async () => {
    setErrorMsg(null);
    setIsEncoding(true);
    setSelectedEntityId(null);

    try {
      const effectiveQuant = selectAdaptiveQuantization(
        rfConfig.quantizationBits,
        strataLinkHint
      );
      lastEncodedQuantRef.current = effectiveQuant;
      if (mode === 'full') {
        let typed: VisualEncodeResponse;
        if (engineMode === 'offline-edge') {
          setEncodeStage('Running offline on-device edge detector & safety anomaly scan...');
          typed = await encodeVisualOfflineEdge(sourceUrl, effectiveQuant, true);
        } else {
          setEncodeStage('Extracting semantic geometry & entities at edge...');
          const imgPayload = await imageUrlToBase64(sourceUrl);
          setEncodeStage('Transmitting compact packet & reconstructing crisp receiver frame...');
          const resp = await fetch(apiUrl('/api/encode-visual'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              imageBase64: imgPayload.base64,
              mimeType: imgPayload.mimeType,
              width: imgPayload.width,
              height: imgPayload.height,
              quantizationBits: rfConfig.quantizationBits,
              linkHint: strataLinkHint,
            }),
          });
          const data = await resp.json();
          if (!resp.ok) {
            throw new Error(data.error || `Server error (${resp.status})`);
          }
          typed = data as VisualEncodeResponse;
          typed.engineMode = 'cloud-gemini';
          typed.safetyLayer = await computeSafetyLayerProof(
            sourceUrl,
            typed.packet.entities.map((e) => e.bbox)
          );
        }
        setVisualResult(typed);
        const link = computeRFLinkMetrics(
          rfConfig,
          typed.metrics.estimatedJpegBytes,
          typed.metrics.fecProtectedBytes,
          10
        );
        onRecordBenchmark({
          mode: 'Visual',
          sourceName: engineMode === 'offline-edge' ? `${sourceName} (Edge)` : sourceName,
          rawBytes: typed.metrics.rawRgbBytes,
          conventionalBytes: typed.metrics.estimatedJpegBytes,
          semanticBytes: typed.metrics.fecProtectedBytes,
          compressionVsConventional: typed.metrics.compressionVsJpeg,
          capacityMultiplier: link.wirelessCapacityMultiplier,
          snrDb: rfConfig.snrDb,
          latencyMs: link.semanticFrameLatencyMs,
        });
        if (typed.binaryBase64) {
          onSemanticFrameEncoded?.({
            binaryBase64: typed.binaryBase64,
            magic: 'SL',
            streamSeq: typed.streamSeq,
            safetyLayer: typed.safetyLayer,
          });
        }
      } else {
        let typed: DeltaEncodeResponse;
        if (engineMode === 'offline-edge') {
          setEncodeStage('Computing offline T0 → T1 optical-diff motion delta...');
          typed = await encodeDeltaOfflineEdge(
            sourceUrl,
            deltaFrameBUrl,
            effectiveQuant,
            visualResult?.streamSeq
          );
        } else {
          setEncodeStage('Computing T0 → T1 semantic delta vectors...');
          const [imgA, imgB] = await Promise.all([
            imageUrlToBase64(sourceUrl),
            imageUrlToBase64(deltaFrameBUrl),
          ]);
          setEncodeStage('Applying ~120 B delta to receiver state & reconstructing Frame T1...');
          const resp = await fetch(apiUrl('/api/encode-delta'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              frameABase64: imgA.base64,
              frameAMimeType: imgA.mimeType,
              frameBBase64: imgB.base64,
              frameBMimeType: imgB.mimeType,
              width: imgB.width,
              height: imgB.height,
              quantizationBits: rfConfig.quantizationBits,
              baseKeyframeSeq: visualResult?.streamSeq,
              linkHint: strataLinkHint,
            }),
          });
          const data = await resp.json();
          if (!resp.ok) {
            throw new Error(data.error || `Server error (${resp.status})`);
          }
          typed = data as DeltaEncodeResponse;
          typed.engineMode = 'cloud-gemini';
          typed.safetyLayer = await computeSafetyLayerProof(
            deltaFrameBUrl,
            typed.deltaPacket.changes.map((c) => c.nextBbox)
          );
        }
        setDeltaResult(typed);
        const link = computeRFLinkMetrics(
          rfConfig,
          typed.metrics.estimatedH264PFrameBytes,
          typed.metrics.fecProtectedBytes,
          15
        );
        onRecordBenchmark({
          mode: 'Delta',
          sourceName: `${sourceName} → ${deltaFrameBName}${engineMode === 'offline-edge' ? ' (Edge)' : ''}`,
          rawBytes: typed.metrics.rawFrameBBytes,
          conventionalBytes: typed.metrics.estimatedH264PFrameBytes,
          semanticBytes: typed.metrics.fecProtectedBytes,
          compressionVsConventional: typed.metrics.compressionVsH264,
          capacityMultiplier: link.wirelessCapacityMultiplier,
          snrDb: rfConfig.snrDb,
          latencyMs: link.semanticFrameLatencyMs,
        });
        if (typed.autoBaseKeyframe && onSemanticFrameEncoded) {
          await onSemanticFrameEncoded({
            binaryBase64: typed.autoBaseKeyframe.binaryBase64,
            magic: 'SL',
            streamSeq: typed.autoBaseKeyframe.streamSeq,
            safetyLayer: typed.autoBaseKeyframe.safetyLayer,
          });
        }
        if (typed.binaryBase64) {
          onSemanticFrameEncoded?.({
            binaryBase64: typed.binaryBase64,
            magic: 'SD',
            streamSeq: typed.deltaPacket.streamSeq,
            safetyLayer: typed.safetyLayer,
          });
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Semantic encoding failed.');
    } finally {
      setIsEncoding(false);
      setEncodeStage('');
    }
  }, [
    mode,
    engineMode,
    sourceUrl,
    deltaFrameBUrl,
    sourceName,
    deltaFrameBName,
    rfConfig,
    strataLinkHint,
    visualResult?.streamSeq,
    onRecordBenchmark,
    onSemanticFrameEncoded,
  ]);

  // Respond to top-bar "Run Transmission" trigger
  useEffect(() => {
    if (triggerNonce !== lastTriggerRef.current) {
      lastTriggerRef.current = triggerNonce;
      runEncodePipeline();
    }
  }, [triggerNonce, runEncodePipeline]);

  // Safeguard #4: Actually re-encode active scene when live Strata telemetry changes quantization ceiling
  const liveEffectiveQuant = selectAdaptiveQuantization(
    rfConfig.quantizationBits,
    strataLinkHint
  );
  useEffect(() => {
    if (!strataLinkHint) return;
    if (lastEncodedQuantRef.current === null) return;
    if (lastEncodedQuantRef.current === liveEffectiveQuant) return;
    if (isEncoding || isLiveStreaming) return;
    const timer = window.setTimeout(() => {
      void runEncodePipeline();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [liveEffectiveQuant, strataLinkHint, isEncoding, isLiveStreaming, runEncodePipeline]);

  // Stop webcam & live stream on unmount
  useEffect(() => {
    return () => {
      if (liveIntervalRef.current) {
        window.clearInterval(liveIntervalRef.current);
        liveIntervalRef.current = null;
      }
      if (liveStreamRef.current) {
        liveStreamRef.current.getTracks().forEach((t) => t.stop());
        liveStreamRef.current = null;
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
      }
    };
  }, []);

  const stopLiveStream = useCallback(() => {
    if (liveIntervalRef.current) {
      window.clearInterval(liveIntervalRef.current);
      liveIntervalRef.current = null;
    }
    if (liveStreamRef.current) {
      liveStreamRef.current.getTracks().forEach((t) => t.stop());
      liveStreamRef.current = null;
    }
    if (liveVideoRef.current) {
      liveVideoRef.current.srcObject = null;
    }
    streamBusyRef.current = false;
    setIsLiveStreaming(false);
  }, []);

  const processLiveStreamTick = useCallback(async () => {
    if (streamBusyRef.current) return;
    const vid = liveVideoRef.current;
    if (!vid || vid.readyState < 2 || vid.videoWidth === 0) return;

    streamBusyRef.current = true;
    try {
      const vw = Math.min(640, vid.videoWidth || 640);
      const vh = Math.round((vw * (vid.videoHeight || 360)) / Math.max(1, vid.videoWidth || 640));
      const canvas = document.createElement('canvas');
      canvas.width = vw;
      canvas.height = vh;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(vid, 0, 0, vw, vh);
      const frameUrl = canvas.toDataURL('image/jpeg', 0.78);

      const frameIdx = streamFrameIndexRef.current;
      const shouldKeyframe = frameIdx % 12 === 0 || !prevStreamFrameUrlRef.current;
      const quantBits = selectAdaptiveQuantization(
        rfConfigRef.current.quantizationBits,
        strataLinkHintRef.current
      );

      let wireBytes = 0;
      let magic: 'SL' | 'SD' = 'SL';

      if (shouldKeyframe) {
        const typed = await encodeVisualOfflineEdge(frameUrl, quantBits, true);
        wireBytes = typed.metrics.fecProtectedBytes;
        magic = 'SL';
        streamBaseSeqRef.current = typed.streamSeq ?? streamBaseSeqRef.current + 1;
        setMode('full');
        setSourceUrl(frameUrl);
        setSourceName(`Live Field Stream (#${frameIdx + 1})`);
        setSelectedPresetId('custom');
        setVisualResult(typed);
        if (typed.binaryBase64) {
          onSemanticFrameEncodedRef.current?.({
            binaryBase64: typed.binaryBase64,
            magic: 'SL',
            streamSeq: typed.streamSeq,
            safetyLayer: typed.safetyLayer,
          });
        }
      } else {
        const prevUrl = prevStreamFrameUrlRef.current!;
        const typed = await encodeDeltaOfflineEdge(
          prevUrl,
          frameUrl,
          quantBits,
          streamBaseSeqRef.current
        );
        wireBytes = typed.metrics.fecProtectedBytes;
        magic = 'SD';
        setMode('delta');
        setSourceUrl(prevUrl);
        setSourceName(`Live T0 (#${frameIdx})`);
        setDeltaFrameBUrl(frameUrl);
        setDeltaFrameBName(`Live T1 (#${frameIdx + 1})`);
        setDeltaResult(typed);
        if (typed.autoBaseKeyframe && onSemanticFrameEncodedRef.current) {
          await onSemanticFrameEncodedRef.current({
            binaryBase64: typed.autoBaseKeyframe.binaryBase64,
            magic: 'SL',
            streamSeq: typed.autoBaseKeyframe.streamSeq,
            safetyLayer: typed.autoBaseKeyframe.safetyLayer,
          });
        }
        if (typed.binaryBase64) {
          onSemanticFrameEncodedRef.current?.({
            binaryBase64: typed.binaryBase64,
            magic: 'SD',
            streamSeq: typed.deltaPacket.streamSeq,
            safetyLayer: typed.safetyLayer,
          });
        }
      }

      prevStreamFrameUrlRef.current = frameUrl;
      streamFrameIndexRef.current = frameIdx + 1;

      const now = Date.now();
      streamWindowRef.current = [
        ...streamWindowRef.current.filter((item) => now - item.ts <= 4000),
        { ts: now, bytes: wireBytes },
      ];
      const windowBytes = streamWindowRef.current.reduce((acc, item) => acc + item.bytes, 0);
      const oldestTs = streamWindowRef.current[0]?.ts ?? now;
      const windowSec = Math.max(1, (now - oldestTs) / 1000 + 1 / Math.max(1, streamFps));
      const liveKbps = Number(((windowBytes * 8) / windowSec / 1000).toFixed(2));

      setStreamStats((prev) => {
        const framesSent = prev.framesSent + 1;
        const totalWireBytes = prev.totalWireBytes + wireBytes;
        return {
          framesSent,
          totalWireBytes,
          liveKbps,
          avgFrameBytes: Math.round(totalWireBytes / framesSent),
          lastMagic: magic,
        };
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Live camera encoding interrupted.');
    } finally {
      streamBusyRef.current = false;
    }
  }, [streamFps]);

  // Keep interval cadence synced with selected FPS while live streaming
  useEffect(() => {
    if (!isLiveStreaming) return;
    if (liveIntervalRef.current) {
      window.clearInterval(liveIntervalRef.current);
    }
    const intervalMs = Math.max(250, Math.round(1000 / streamFps));
    liveIntervalRef.current = window.setInterval(() => {
      void processLiveStreamTick();
    }, intervalMs);
    return () => {
      if (liveIntervalRef.current) {
        window.clearInterval(liveIntervalRef.current);
        liveIntervalRef.current = null;
      }
    };
  }, [isLiveStreaming, streamFps, processLiveStreamTick]);

  const startLiveStream = useCallback(
    async (existingStream?: MediaStream | null, fallbackToEncode = false) => {
      setErrorMsg(null);
      setCameraError(null);
      try {
        let mediaStream = existingStream ?? null;
        if (!mediaStream) {
          if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error('Camera API unavailable in this browser.');
          }
          mediaStream = await navigator.mediaDevices.getUserMedia({
            video: { width: 640, height: 360, facingMode: 'environment' },
            audio: false,
          });
        }
        // Transfer ownership from snapshot modal if reused
        if (existingStream && streamRef.current === existingStream) {
          streamRef.current = null;
          setCameraOpen(false);
        }
        liveStreamRef.current = mediaStream;
        prevStreamFrameUrlRef.current = null;
        streamFrameIndexRef.current = 0;
        streamWindowRef.current = [];
        setStreamStats({
          framesSent: 0,
          totalWireBytes: 0,
          liveKbps: 0,
          avgFrameBytes: 0,
          lastMagic: null,
        });
        setIsLiveStreaming(true);

        // Attach video stream once rendered
        window.setTimeout(async () => {
          if (liveVideoRef.current && liveStreamRef.current) {
            liveVideoRef.current.srcObject = liveStreamRef.current;
            try {
              await liveVideoRef.current.play();
              void processLiveStreamTick();
            } catch {
              // Autoplay blocked or stream stopped
            }
          }
        }, 60);
      } catch {
        stopLiveStream();
        if (fallbackToEncode) {
          setErrorMsg(
            'No live camera detected — transmitted the active scene frame over Strata automatically instead.'
          );
          void runEncodePipeline();
        } else {
          setErrorMsg(
            'Camera access unavailable or denied. Allow camera permission to run Live Field Stream.'
          );
        }
      }
    },
    [processLiveStreamTick, stopLiveStream, runEncodePipeline]
  );

  // Sync autonomous field broadcast status back to App header
  useEffect(() => {
    onLiveStreamStateChange?.(isLiveStreaming, {
      framesSent: streamStats.framesSent,
      liveKbps: streamStats.liveKbps,
    });
  }, [isLiveStreaming, streamStats.framesSent, streamStats.liveKbps, onLiveStreamStateChange]);

  // Respond to One-Tap Go Live trigger from App
  useEffect(() => {
    if (goLiveNonce !== lastGoLiveRef.current) {
      lastGoLiveRef.current = goLiveNonce;
      if (!isLiveStreaming) {
        void startLiveStream(null, true);
      }
    }
  }, [goLiveNonce, isLiveStreaming, startLiveStream]);

  // Respond to Stop Live trigger from App
  useEffect(() => {
    if (stopLiveNonce !== lastStopLiveRef.current) {
      lastStopLiveRef.current = stopLiveNonce;
      if (isLiveStreaming) {
        stopLiveStream();
      }
    }
  }, [stopLiveNonce, isLiveStreaming, stopLiveStream]);

  const openWebcam = async () => {
    setCameraError(null);
    setCameraOpen(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 1280, height: 720, facingMode: 'environment' },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
    } catch {
      setCameraError('Camera access unavailable or denied. Use an uploaded image or test feed instead.');
    }
  };

  const closeWebcam = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraOpen(false);
    setCameraError(null);
  };

  const captureWebcamFrame = () => {
    if (!videoRef.current) return;
    const vw = videoRef.current.videoWidth || 1280;
    const vh = videoRef.current.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = vw;
    canvas.height = vh;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(videoRef.current, 0, 0, vw, vh);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
    if (mode === 'delta') {
      setDeltaFrameBUrl(dataUrl);
      setDeltaFrameBName(`Camera T1 (${new Date().toLocaleTimeString()})`);
    } else {
      setSourceUrl(dataUrl);
      setSourceName(`Camera Capture (${new Date().toLocaleTimeString()})`);
      setSelectedPresetId('custom');
    }
    closeWebcam();
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>, target: 'A' | 'B') => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        if (target === 'A') {
          setSourceUrl(reader.result);
          setSourceName(file.name);
          setSelectedPresetId('custom');
          setVisualResult(null);
        } else {
          setDeltaFrameBUrl(reader.result);
          setDeltaFrameBName(file.name);
          setDeltaResult(null);
        }
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleSelectPreset = (presetId: string) => {
    const p = SCENE_PRESETS.find((s) => s.id === presetId);
    if (!p) return;
    setSelectedPresetId(p.id);
    setSourceUrl(p.imageUrl);
    setSourceName(p.name);
    if (p.deltaPairUrl) {
      setDeltaFrameBUrl(p.deltaPairUrl);
      setDeltaFrameBName(p.deltaPairName || 'Frame T1');
    }
    setVisualResult(null);
    setDeltaResult(null);
  };

  const activeReconstructedSvg =
    mode === 'delta' ? deltaResult?.reconstructedSvg : visualResult?.semanticSvg;

  const svgDataUrl = activeReconstructedSvg
    ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(activeReconstructedSvg)}`
    : '';

  const receiverImageSrc = svgDataUrl;

  const handleCopyJson = async () => {
    const payload = mode === 'delta' ? deltaResult?.deltaPacket : visualResult?.packet;
    if (!payload) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2));
      setCopiedJson(true);
      setTimeout(() => setCopiedJson(false), 1600);
    } catch {
      setErrorMsg('Clipboard unavailable in this browser context. Use Export to download the JSON packet.');
    }
  };

  const handleDownloadPacket = () => {
    const payload = mode === 'delta' ? deltaResult : visualResult;
    if (!payload) return;
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `semantlink-${mode}-packet.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleMouseMoveStage = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!showCrosshair) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    setProbeCoord({ x, y });
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[336px_minmax(0,1fr)] gap-6 items-start">
      {/* Left Control & RF Parameter Column */}
      <aside className="bg-white border border-slate-200 rounded-md p-5 space-y-6">
        {/* Codec Transmission Mode */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Transmission Mode</h2>
            <span className="text-xs font-mono text-slate-500">
              {mode === 'full' ? 'Keyframe SSV' : 'Temporal Delta'}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded">
            <button
              type="button"
              onClick={() => setMode('full')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                mode === 'full'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Full Frame
            </button>
            <button
              type="button"
              onClick={() => setMode('delta')}
              className={`px-3 py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                mode === 'delta'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Delta (T0 → T1)
            </button>
          </div>
        </div>

        {/* Optical Source Input */}
        <div className="space-y-3 pt-4 border-t border-slate-200">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Optical Sensor Feed</h3>
            <span className="text-xs font-mono text-slate-500">1280 × 720</span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {SCENE_PRESETS.map((preset) => {
              const active = selectedPresetId === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => handleSelectPreset(preset.id)}
                  className={`group text-left rounded border overflow-hidden transition-colors focus-visible:outline-2 focus-visible:outline-sky-600 ${
                    active ? 'border-sky-600 bg-sky-50/40' : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="aspect-video w-full bg-slate-100 overflow-hidden">
                    <img
                      src={preset.imageUrl}
                      alt={preset.name}
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover"
                    />
                  </div>
                  <div className="px-2 py-1.5">
                    <div className="text-xs font-medium text-slate-900 truncate">{preset.name}</div>
                    <div className="text-[11px] text-slate-500 truncate">{preset.category}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {mode === 'delta' && (
            <div className="bg-slate-50 border border-slate-200 rounded p-3 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700">Delta Frame Pair</span>
                <span className="font-mono text-slate-500">T0 → T1</span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <img
                    src={sourceUrl}
                    alt="Prior Frame T0"
                    referrerPolicy="no-referrer"
                    className="w-full aspect-video object-cover rounded border border-slate-200"
                  />
                  <div className="text-[11px] text-slate-600 truncate">T0: {sourceName}</div>
                </div>
                <div className="space-y-1">
                  <img
                    src={deltaFrameBUrl}
                    alt="Next Frame T1"
                    referrerPolicy="no-referrer"
                    className="w-full aspect-video object-cover rounded border border-slate-200"
                  />
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-[11px] text-slate-600 truncate">T1: {deltaFrameBName}</span>
                    <button
                      type="button"
                      onClick={() => fileInputBRef.current?.click()}
                      className="text-[11px] font-medium text-sky-700 hover:underline whitespace-nowrap shrink-0"
                    >
                      Swap
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              Upload Frame
            </button>
            <button
              type="button"
              onClick={openWebcam}
              className="flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 transition-colors whitespace-nowrap"
            >
              <Camera className="w-3.5 h-3.5" />
              Live Camera
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              onChange={(e) => handleFileUpload(e, 'A')}
              className="hidden"
            />
            <input
              ref={fileInputBRef}
              type="file"
              accept="image/*"
              onChange={(e) => handleFileUpload(e, 'B')}
              className="hidden"
            />
          </div>

          {/* Continuous Live Camera Field Stream (Offline SL/SD over Strata) */}
          <div
            className={`rounded border p-3 space-y-2.5 ${
              isLiveStreaming
                ? 'border-teal-500 bg-teal-50/50'
                : 'border-slate-200 bg-slate-50/70'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900">
                <Radio
                  className={`w-3.5 h-3.5 ${
                    isLiveStreaming ? 'text-teal-700 animate-pulse' : 'text-slate-500'
                  }`}
                />
                <span>Continuous Field Stream</span>
              </div>
              <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 rounded">
                {([1, 2, 4] as const).map((fps) => (
                  <button
                    key={fps}
                    type="button"
                    onClick={() => setStreamFps(fps)}
                    className={`px-1.5 py-0.5 text-[10px] font-mono rounded transition-colors ${
                      streamFps === fps
                        ? 'bg-white text-slate-900 font-semibold shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {fps}fps
                  </button>
                ))}
              </div>
            </div>

            {isLiveStreaming && (
              <div className="space-y-2">
                <div className="relative aspect-video w-full bg-slate-950 rounded overflow-hidden border border-teal-200">
                  <video
                    ref={liveVideoRef}
                    playsInline
                    muted
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute top-1.5 left-1.5 px-1.5 py-0.5 bg-rose-600 text-white text-[10px] font-mono font-semibold rounded">
                    LIVE · {streamFps} FPS
                  </div>
                  <div className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 bg-slate-950/80 text-teal-300 text-[10px] font-mono tabular-nums rounded">
                    {streamStats.liveKbps.toFixed(2)} kbps
                  </div>
                </div>
                <div className="text-[11px] font-mono text-teal-900 tabular-nums flex items-center justify-between">
                  <span>
                    {streamStats.framesSent} frames ({streamStats.lastMagic ?? 'SL'})
                  </span>
                  <span>avg {streamStats.avgFrameBytes} B/f</span>
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={() => (isLiveStreaming ? stopLiveStream() : void startLiveStream())}
              className={`w-full flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded transition-colors ${
                isLiveStreaming
                  ? 'bg-rose-600 hover:bg-rose-700 text-white'
                  : 'bg-slate-900 hover:bg-slate-800 text-white'
              }`}
            >
              {isLiveStreaming ? (
                <>
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Stop Live Stream
                </>
              ) : (
                <>
                  <Radio className="w-3.5 h-3.5" />
                  Start Live Stream ({streamFps} FPS)
                </>
              )}
            </button>
            <p className="text-[11px] text-slate-500 leading-snug">
              Streams continuous offline SL keyframes + SD motion deltas + safety proofs over encrypted Strata.
            </p>
          </div>
        </div>

        {/* RF Wireless Channel Physics */}
        <div className="space-y-4 pt-4 border-t border-slate-200">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
              <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" />
              RF Channel Constraints
            </h3>
            <span
              className={`text-xs font-mono font-medium ${
                rfLink.channelHealth === 'Critical'
                  ? 'text-rose-700'
                  : rfLink.channelHealth === 'Congested'
                    ? 'text-amber-700'
                    : 'text-teal-700'
              }`}
            >
              {rfLink.channelHealth === 'Critical'
                ? '✖ Critical'
                : rfLink.channelHealth === 'Congested'
                  ? '▲ Congested'
                  : '● Nominal'}
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="rf-bw" className="text-slate-600">
                Link Bandwidth Cap
              </label>
              <span className="font-mono tabular-nums font-medium text-slate-900">
                {formatBitrate(rfConfig.bandwidthKbps)}
              </span>
            </div>
            <input
              id="rf-bw"
              type="range"
              min={16}
              max={2400}
              step={16}
              value={rfConfig.bandwidthKbps}
              onChange={(e) =>
                onChangeRf({ ...rfConfig, bandwidthKbps: Number(e.target.value) })
              }
              className="lab-slider"
            />
            <div className="flex justify-between text-[11px] font-mono text-slate-400">
              <span>16 kbps</span>
              <span>500 kbps</span>
              <span>2.4 Mbps</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="rf-snr" className="text-slate-600">
                Signal-to-Noise Ratio (SNR)
              </label>
              <span className="font-mono tabular-nums font-medium text-slate-900">
                {rfConfig.snrDb} dB
              </span>
            </div>
            <input
              id="rf-snr"
              type="range"
              min={-2}
              max={28}
              step={1}
              value={rfConfig.snrDb}
              onChange={(e) => onChangeRf({ ...rfConfig, snrDb: Number(e.target.value) })}
              className="lab-slider"
            />
            <div className="flex justify-between text-[11px] font-mono text-slate-400">
              <span>-2 dB Fade</span>
              <span>{rfLink.modulationScheme}</span>
              <span>28 dB</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="rf-users" className="text-slate-600">
                Cell Tower Load (20 MHz)
              </label>
              <span className="font-mono tabular-nums font-medium text-slate-900">
                {rfConfig.activeTowerUsers} users
              </span>
            </div>
            <input
              id="rf-users"
              type="range"
              min={10}
              max={240}
              step={5}
              value={rfConfig.activeTowerUsers}
              onChange={(e) =>
                onChangeRf({ ...rfConfig, activeTowerUsers: Number(e.target.value) })
              }
              className="lab-slider"
            />
            <div className="flex justify-between text-[11px] font-mono text-slate-400">
              <span>10 users</span>
              <span>Share: {formatBitrate(rfLink.perUserThroughputKbps)}</span>
              <span>240</span>
            </div>
          </div>

          {mode === 'full' && (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-600">Coordinate Quantization</span>
                <span className="font-mono text-slate-500">{rfConfig.quantizationBits}-bit</span>
              </div>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded">
                {([8, 12, 16] as QuantizationBits[]).map((bits) => (
                  <button
                    key={bits}
                    type="button"
                    onClick={() => onChangeRf({ ...rfConfig, quantizationBits: bits })}
                    className={`py-1 text-xs font-mono rounded transition-colors ${
                      rfConfig.quantizationBits === bits
                        ? 'bg-white text-slate-900 font-medium shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {bits}-bit
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Execute Pipeline Action */}
        <div className="pt-4 border-t border-slate-200 space-y-2">
          <button
            type="button"
            disabled={isEncoding}
            onClick={runEncodePipeline}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-sky-700 hover:bg-sky-800 disabled:bg-slate-400 rounded transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-4 h-4 ${isEncoding ? 'animate-spin' : ''}`} />
            {isEncoding
              ? 'Encoding & Reconstructing...'
              : mode === 'delta'
                ? 'Encode Delta & Reconstruct'
                : 'Encode Meaning & Reconstruct'}
          </button>
          <p className="text-xs text-slate-500 leading-relaxed">
            {mode === 'delta'
              ? 'Extracts only what changed between T0 and T1 (~120 B) and reconstructs Frame T1 on the receiver.'
              : 'Extracts a compact mathematical scene packet (~380 B) and reconstructs a crisp frame with zero source pixels sent.'}
          </p>
        </div>
      </aside>

      {/* Main Viewport & Wire-Format Inspector Stage */}
      <div className="space-y-6 min-w-0">
        {errorMsg && (
          <div
            role="alert"
            className="flex items-start gap-3 p-4 bg-rose-50 border border-rose-200 rounded-md text-sm text-rose-900"
          >
            <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            <div className="flex-1">{errorMsg}</div>
            <button
              type="button"
              onClick={() => setErrorMsg(null)}
              className="text-rose-700 hover:text-rose-900"
              aria-label="Dismiss error"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {isLiveStreaming && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 bg-teal-950 text-teal-50 border border-teal-800 rounded-md text-xs font-mono">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-rose-500 animate-pulse" />
              <span className="font-semibold">LIVE FIELD STREAM</span>
              <span className="text-teal-300">
                · {streamFps} FPS · Offline SL/SD · Auto-Strata Dispatch
              </span>
            </div>
            <div className="flex items-center gap-4 tabular-nums">
              <span>{streamStats.liveKbps.toFixed(2)} kbps</span>
              <span>{streamStats.framesSent} frames</span>
              <span>{streamStats.avgFrameBytes} B avg</span>
              <button
                type="button"
                onClick={stopLiveStream}
                className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded text-[11px] font-sans font-semibold"
              >
                Stop
              </button>
            </div>
          </div>
        )}

        {/* Primary Transmission Viewport Card */}
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          {/* Viewport Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
            <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded">
              {(
                [
                  { id: 'split', label: 'Split Compare' },
                  { id: 'wipe', label: 'Wipe Slider' },
                  { id: 'graph', label: 'Source + Graph' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setViewportMode(tab.id)}
                  className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    viewportMode === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-xs">
              <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded">
                <button
                  type="button"
                  onClick={() => setReceiverView('neural')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    receiverView === 'neural'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Parametric Scene
                </button>
                <button
                  type="button"
                  onClick={() => setReceiverView('vector')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    receiverView === 'vector'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Wireframe CAD
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowOverlay((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                  showOverlay
                    ? 'border-sky-600 bg-sky-50 text-sky-900'
                    : 'border-slate-300 bg-white text-slate-600 hover:text-slate-900'
                }`}
              >
                <Layers className="w-3.5 h-3.5" />
                Bounds
              </button>

              <button
                type="button"
                onClick={() => setShowSafetyUnderlay((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                  showSafetyUnderlay
                    ? 'border-amber-600 bg-amber-50 text-amber-900'
                    : 'border-slate-300 bg-white text-slate-600 hover:text-slate-900'
                }`}
              >
                <AlertCircle className="w-3.5 h-3.5" />
                Safety Layer
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowCrosshair((v) => !v);
                  setProbeCoord(null);
                }}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border text-xs font-medium transition-colors whitespace-nowrap ${
                  showCrosshair
                    ? 'border-sky-600 bg-sky-50 text-sky-900'
                    : 'border-slate-300 bg-white text-slate-600 hover:text-slate-900'
                }`}
              >
                <Crosshair className="w-3.5 h-3.5" />
                Probe
              </button>
            </div>
          </div>

          {/* Viewport Body */}
          <div className="p-5">
            {viewportMode === 'split' && (
              <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-stretch">
                {/* Left: Conventional Raw/JPEG Bitstream under RF stress */}
                <div className="flex flex-col space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900">
                      Conventional Bitstream ({mode === 'delta' ? 'H.264 P-Frame' : 'JPEG Frame'})
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {formatBytes(activeConvBytes)} · PSNR {degradedStats.psnrDb} dB · PER{' '}
                      {degradedStats.droppedPacketsPct}%
                    </span>
                  </div>

                  <div className="relative aspect-video w-full bg-slate-900 rounded border border-slate-200 overflow-hidden">
                    <canvas
                      ref={convCanvasRef}
                      className="w-full h-full object-cover block"
                    />
                    <div className="absolute inset-x-0 bottom-0 px-3 py-2 bg-gradient-to-t from-slate-950/85 via-slate-950/40 to-transparent flex items-center justify-between text-xs font-mono text-slate-100 tabular-nums">
                      <span>
                        Latency {rfLink.conventionalFrameLatencyMs} ms · Quality{' '}
                        {Math.round(degradedStats.effectiveJpegQuality * 100)}%
                      </span>
                      <span>
                        {degradedStats.stalled
                          ? '✖ Link Stalled'
                          : degradedStats.droppedPacketsPct > 15
                            ? '▲ Packet Loss'
                            : '● Received'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Right: SemantLink AI-Native Receiver */}
                <div className="flex flex-col space-y-2.5">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-slate-900">
                      SemantLink Receiver ({receiverView === 'neural' ? 'Parametric Decode' : 'Wireframe CAD'})
                    </span>
                    <span className="font-mono tabular-nums text-teal-700 font-medium">
                      {formatBytes(activeSemBytes)} · PER {(rfLink.semanticPacketErrorRate * 100).toFixed(2)}% ·{' '}
                      {rfLink.semanticFrameLatencyMs} ms
                    </span>
                  </div>

                  <div
                    onMouseMove={handleMouseMoveStage}
                    onMouseLeave={() => setProbeCoord(null)}
                    className={`relative aspect-video w-full rounded border border-slate-200 overflow-hidden ${
                      receiverView === 'vector' ? 'bg-slate-950' : 'bg-slate-100'
                    } ${showCrosshair ? 'cursor-crosshair' : ''}`}
                  >
                    {isEncoding ? (
                      <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-slate-50">
                        <RefreshCw className="w-6 h-6 text-sky-700 animate-spin mb-3" />
                        <p className="text-sm font-medium text-slate-900">
                          {encodeStage || 'Processing semantic wireless frame...'}
                        </p>
                        <p className="text-xs font-mono text-slate-500 mt-1">
                          {engineMode === 'offline-edge'
                            ? `Offline On-Device Engine (0 Cloud) → RF (${rfConfig.snrDb} dB) → Receiver Decode`
                            : `Edge Encoder (Gemini) → RF Channel (${rfConfig.snrDb} dB) → Receiver Reconstructor`}
                        </p>
                      </div>
                    ) : receiverImageSrc ? (
                      <>
                        {receiverView === 'neural' ? (
                          <div className="relative w-full h-full">
                            {showSafetyUnderlay &&
                              (mode === 'delta'
                                ? deltaResult?.safetyLayer?.microThumbnailDataUrl
                                : visualResult?.safetyLayer?.microThumbnailDataUrl) && (
                                <img
                                  src={
                                    mode === 'delta'
                                      ? deltaResult?.safetyLayer?.microThumbnailDataUrl
                                      : visualResult?.safetyLayer?.microThumbnailDataUrl
                                  }
                                  alt="Safety perceptual micro-thumbnail proof"
                                  className="absolute inset-0 w-full h-full object-cover opacity-55 blur-[1px]"
                                />
                              )}
                            <img
                              src={receiverImageSrc}
                              alt="SemantLink reconstructed optical frame"
                              referrerPolicy="no-referrer"
                              className={`relative w-full h-full object-cover block ${
                                showSafetyUnderlay ? 'opacity-85 mix-blend-multiply' : ''
                              }`}
                            />
                          </div>
                        ) : (
                          <div
                            className="w-full h-full"
                            style={{
                              backgroundImage:
                                'linear-gradient(to right, rgba(56,189,248,0.12) 1px, transparent 1px), linear-gradient(to bottom, rgba(56,189,248,0.12) 1px, transparent 1px)',
                              backgroundSize: '32px 32px',
                            }}
                          />
                        )}
                        {(showOverlay || receiverView === 'vector') && (
                          <EntityOverlaySvg
                            mode={mode}
                            visualResult={visualResult}
                            deltaResult={deltaResult}
                            selectedEntityId={selectedEntityId}
                            onSelectEntity={setSelectedEntityId}
                          />
                        )}
                        {showSafetyUnderlay &&
                          ((mode === 'delta'
                            ? deltaResult?.safetyLayer?.anomalies
                            : visualResult?.safetyLayer?.anomalies) ?? []
                          ).length > 0 && (
                            <svg
                              viewBox="0 0 1000 562"
                              preserveAspectRatio="none"
                              className="pointer-events-none absolute inset-0 w-full h-full"
                            >
                              {(
                                (mode === 'delta'
                                  ? deltaResult?.safetyLayer?.anomalies
                                  : visualResult?.safetyLayer?.anomalies) ?? []
                              ).map((anom) => (
                                <g key={anom.id}>
                                  <rect
                                    x={anom.bbox[0] * 1000}
                                    y={anom.bbox[1] * 562}
                                    width={anom.bbox[2] * 1000}
                                    height={anom.bbox[3] * 562}
                                    fill="rgba(245, 158, 11, 0.14)"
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
                      </>
                    ) : (
                      <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center bg-slate-50">
                        <p className="text-sm font-medium text-slate-900">
                          Ready to encode and transmit semantic packet
                        </p>
                        <p className="text-xs text-slate-500 mt-1 max-w-sm">
                          Run transmission to compress {sourceName} from {formatBytes(activeRawBytes)} down to under
                          500 bytes and reconstruct a crisp frame on the receiver.
                        </p>
                        <button
                          type="button"
                          onClick={runEncodePipeline}
                          className="mt-4 px-4 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors"
                        >
                          Encode & Reconstruct Now
                        </button>
                      </div>
                    )}

                    {probeCoord && showCrosshair && (
                      <div className="pointer-events-none absolute top-2.5 right-2.5 px-2 py-1 bg-slate-900/85 text-white text-[11px] font-mono tabular-nums rounded">
                        x: {probeCoord.x.toFixed(3)} · y: {probeCoord.y.toFixed(3)}
                      </div>
                    )}

                    {receiverImageSrc && !isEncoding && (
                      <div className="absolute inset-x-0 bottom-0 px-3 py-2 bg-gradient-to-t from-slate-950/85 via-slate-950/40 to-transparent flex items-center justify-between text-xs font-mono text-slate-100 tabular-nums">
                        <span>
                          {mode === 'delta' && deltaResult
                            ? `SD v2 ${formatBytes(deltaResult.metrics.fecProtectedBytes)} · ${deltaResult.metrics.compressionVsH264}× vs input · ${deltaResult.metrics.decodeLatencyMs} ms decode`
                            : visualResult
                              ? `SL v2 ${formatBytes(visualResult.metrics.fecProtectedBytes)} · ${visualResult.metrics.compressionVsJpeg}× vs JPEG${
                                  visualResult.quantizationMetrics
                                    ? ` · IoU ${visualResult.quantizationMetrics.meanEntityIou.toFixed(3)}`
                                    : ''
                                }`
                              : ''}
                        </span>
                        <span>
                          ● {(mode === 'delta' ? deltaResult?.engineMode : visualResult?.engineMode) === 'offline-edge' ? 'Offline Edge' : 'Cloud'} · CRC-32 OK
                        </span>
                      </div>
                    )}
                  </div>

                  {(() => {
                    const safety = mode === 'delta' ? deltaResult?.safetyLayer : visualResult?.safetyLayer;
                    if (!safety) return null;
                    return (
                      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 bg-amber-50/70 border border-amber-200/80 rounded text-[11px] font-mono text-amber-950">
                        <span>
                          Safety Micro-Thumb: {safety.microThumbnailBytes} B · Semantic Coverage: {safety.coveragePct}%
                        </span>
                        <span className={safety.anomalies.length > 0 ? 'font-semibold text-amber-800' : 'text-teal-800'}>
                          {safety.anomalies.length > 0
                            ? `▲ ${safety.anomalies.length} Unclassified Anomaly Region${safety.anomalies.length > 1 ? 's' : ''} Flagged`
                            : '● Zero Uncovered Anomalies'}
                        </span>
                      </div>
                    );
                  })()}
                </div>
              </div>
            )}

            {viewportMode === 'wipe' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-600">
                    Left: Conventional RF Bitstream ({formatBytes(activeConvBytes)}) · Right: SemantLink Receiver (
                    {formatBytes(activeSemBytes)})
                  </span>
                  <span className="font-mono tabular-nums text-slate-700">Split {wipePercent}%</span>
                </div>
                <div className="relative aspect-video w-full bg-slate-900 rounded border border-slate-200 overflow-hidden select-none">
                  {/* Right / Base layer: SemantLink Reconstructed */}
                  {receiverImageSrc ? (
                    <img
                      src={receiverImageSrc}
                      alt="SemantLink reconstructed frame"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover block"
                    />
                  ) : (
                    <img
                      src={activeSourceUrl}
                      alt="Source optical frame"
                      referrerPolicy="no-referrer"
                      className="w-full h-full object-cover block opacity-40"
                    />
                  )}

                  {/* Left / Clipped layer: Conventional Degraded Canvas */}
                  <div
                    className="absolute inset-0 overflow-hidden"
                    style={{ clipPath: `inset(0 ${100 - wipePercent}% 0 0)` }}
                  >
                    <canvas ref={wipeConvCanvasRef} className="w-full h-full object-cover block" />
                  </div>

                  {/* Wipe Divider Line */}
                  <div
                    className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-white shadow"
                    style={{ left: `${wipePercent}%` }}
                  />

                  <input
                    type="range"
                    min={5}
                    max={95}
                    value={wipePercent}
                    aria-label="Adjust split comparison position"
                    onChange={(e) => setWipePercent(Number(e.target.value))}
                    className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize"
                  />
                </div>
              </div>
            )}

            {viewportMode === 'graph' && (
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-900">
                    Source Frame + Extracted Semantic Scene Graph
                  </span>
                  <span className="font-mono text-slate-500">
                    Click any entity box to inspect its quantized coordinate slice
                  </span>
                </div>
                <div
                  onMouseMove={handleMouseMoveStage}
                  onMouseLeave={() => setProbeCoord(null)}
                  className={`relative aspect-video w-full bg-slate-900 rounded border border-slate-200 overflow-hidden ${
                    showCrosshair ? 'cursor-crosshair' : ''
                  }`}
                >
                  <img
                    src={activeSourceUrl}
                    alt={sourceName}
                    referrerPolicy="no-referrer"
                    className="w-full h-full object-cover block"
                  />
                  <EntityOverlaySvg
                    mode={mode}
                    visualResult={visualResult}
                    deltaResult={deltaResult}
                    selectedEntityId={selectedEntityId}
                    onSelectEntity={setSelectedEntityId}
                  />
                  {probeCoord && showCrosshair && (
                    <div className="pointer-events-none absolute top-2.5 right-2.5 px-2 py-1 bg-slate-900/85 text-white text-[11px] font-mono tabular-nums rounded">
                      x: {probeCoord.x.toFixed(3)} · y: {probeCoord.y.toFixed(3)}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Quantitative Transmission Comparison Bar */}
            <div className="mt-5 pt-4 border-t border-slate-200 grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div>
                <div className="text-xs text-slate-500">Raw Uncompressed</div>
                <div className="text-lg font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                  {formatBytes(activeRawBytes)}
                </div>
                <div className="text-xs font-mono text-slate-500">24-bit RGB pixels</div>
              </div>
              <div>
                <div className="text-xs text-slate-500">
                  {mode === 'delta' ? 'H.264 P-Frame' : 'Conventional JPEG'}
                </div>
                <div className="text-lg font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                  {formatBytes(activeConvBytes)}
                </div>
                <div className="text-xs font-mono text-amber-700">
                  {rfLink.conventionalFrameLatencyMs} ms over link
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">SemantLink Wire Frame</div>
                <div className="text-lg font-mono font-semibold tabular-nums text-sky-700 mt-0.5">
                  {formatBytes(activeSemBytes)}
                </div>
                <div className="text-xs font-mono text-teal-700">
                  {Math.round(activeConvBytes / Math.max(1, activeSemBytes))}× smaller ·{' '}
                  {rfLink.semanticFrameLatencyMs} ms
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-500">20 MHz Tower Capacity</div>
                <div className="text-lg font-mono font-semibold tabular-nums text-slate-900 mt-0.5">
                  {rfLink.wirelessCapacityMultiplier}×
                </div>
                <div className="text-xs font-mono text-slate-500">
                  {rfLink.conventionalMaxUsersInSlice} → {rfLink.semanticMaxUsersInSlice} feeds
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Wire-Format Semantic Packet Inspector */}
        <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-200 bg-slate-50/70">
            <div className="flex items-center gap-4">
              <h3 className="text-sm font-semibold text-slate-900">Transmitted Packet Inspector</h3>
              <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded">
                {(
                  [
                    { id: 'entities', label: mode === 'delta' ? 'Delta Vectors' : 'Semantic Entities' },
                    { id: 'hex', label: 'Binary Hex Frame' },
                    { id: 'json', label: 'Packet JSON' },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInspectorTab(t.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                      inspectorTab === t.id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!visualResult && !deltaResult}
                onClick={handleCopyJson}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40 transition-colors"
              >
                {copiedJson ? <Check className="w-3.5 h-3.5 text-teal-600" /> : <Copy className="w-3.5 h-3.5" />}
                {copiedJson ? 'Copied' : 'Copy JSON'}
              </button>
              <button
                type="button"
                disabled={!visualResult && !deltaResult}
                onClick={handleDownloadPacket}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 disabled:opacity-40 transition-colors"
              >
                <Download className="w-3.5 h-3.5" />
                Export
              </button>
            </div>
          </div>

          <div className="p-5">
            {mode === 'full' && !visualResult && (
              <p className="text-sm text-slate-500">
                No semantic frame transmitted yet. Click <strong>Encode Meaning &amp; Reconstruct</strong> to inspect
                the real quantized entities and binary wire packet.
              </p>
            )}

            {mode === 'delta' && !deltaResult && (
              <p className="text-sm text-slate-500">
                No temporal delta transmitted yet. Click <strong>Encode Delta &amp; Reconstruct</strong> to compute
                only what changed between Frame T0 and Frame T1.
              </p>
            )}

            {inspectorTab === 'entities' && mode === 'full' && visualResult && (
              <div className="space-y-4">
                <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-mono font-medium text-slate-900">{visualResult.packet.packetId}</span>
                  <span>·</span>
                  <span>{visualResult.packet.summary}</span>
                  <span>·</span>
                  <span className="font-mono">
                    {visualResult.packet.camera.vantage}, {visualResult.packet.palette.lightingKelvin}K
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 font-medium">
                        <th className="py-2 pr-3">Entity</th>
                        <th className="py-2 px-3">Category</th>
                        <th className="py-2 px-3">Normalized Box [x, y, w, h]</th>
                        <th className="py-2 px-3">Heading</th>
                        <th className="py-2 px-3">Velocity [vx, vy]</th>
                        <th className="py-2 pl-3 text-right">Conf.</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {visualResult.packet.entities.map((ent) => {
                        const selected = selectedEntityId === ent.id;
                        return (
                          <tr
                            key={ent.id}
                            onClick={() => setSelectedEntityId(selected ? null : ent.id)}
                            className={`cursor-pointer transition-colors ${
                              selected ? 'bg-sky-50' : 'hover:bg-slate-50'
                            }`}
                          >
                            <td className="py-2.5 pr-3 font-sans font-medium text-slate-900">
                              <span
                                className="inline-block w-2.5 h-2.5 rounded-xs mr-2 align-middle border border-slate-300"
                                style={{ backgroundColor: ent.primaryColor }}
                              />
                              {ent.label}
                            </td>
                            <td className="py-2.5 px-3 font-sans text-slate-600">{ent.category}</td>
                            <td className="py-2.5 px-3 text-slate-700">
                              [{ent.bbox.map((v) => v.toFixed(2)).join(', ')}]
                            </td>
                            <td className="py-2.5 px-3 text-slate-700">{Math.round(ent.headingDeg)}°</td>
                            <td className="py-2.5 px-3 text-slate-700">
                              [{ent.velocity.map((v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2))).join(', ')}]
                            </td>
                            <td className="py-2.5 pl-3 text-right text-slate-700">
                              {(ent.confidence * 100).toFixed(0)}%
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {inspectorTab === 'entities' && mode === 'delta' && deltaResult && (
              <div className="space-y-4">
                <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-mono font-medium text-slate-900">{deltaResult.deltaPacket.deltaId}</span>
                  <span>·</span>
                  <span>{deltaResult.deltaPacket.summary}</span>
                  <span>·</span>
                  <span className="font-mono text-teal-700">
                    {deltaResult.deltaPacket.unchangedAreaPct.toFixed(0)}% scene skipped (cached at receiver)
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 text-slate-500 font-medium">
                        <th className="py-2 pr-3">Changed Entity</th>
                        <th className="py-2 px-3">Action</th>
                        <th className="py-2 px-3">Delta Vector [Δx, Δy]</th>
                        <th className="py-2 px-3">Δ Heading</th>
                        <th className="py-2 pl-3">Semantic Note</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
                      {deltaResult.deltaPacket.changes.map((ch) => (
                        <tr
                          key={ch.id}
                          onClick={() => setSelectedEntityId(selectedEntityId === ch.id ? null : ch.id)}
                          className={`cursor-pointer ${
                            selectedEntityId === ch.id ? 'bg-sky-50' : 'hover:bg-slate-50'
                          }`}
                        >
                          <td className="py-2.5 pr-3 font-sans font-medium text-slate-900">
                            <span
                              className="inline-block w-2.5 h-2.5 rounded-xs mr-2 align-middle border border-slate-300"
                              style={{ backgroundColor: ch.color }}
                            />
                            {ch.label}
                          </td>
                          <td className="py-2.5 px-3 font-sans text-sky-800 font-medium">{ch.action}</td>
                          <td className="py-2.5 px-3 text-slate-700">
                            [{ch.deltaVec.map((v) => (v >= 0 ? `+${v.toFixed(2)}` : v.toFixed(2))).join(', ')}]
                          </td>
                          <td className="py-2.5 px-3 text-slate-700">
                            {ch.deltaHeadingDeg >= 0 ? `+${Math.round(ch.deltaHeadingDeg)}°` : `${Math.round(ch.deltaHeadingDeg)}°`}
                          </td>
                          <td className="py-2.5 pl-3 font-sans text-slate-600">{ch.note}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {inspectorTab === 'hex' && (mode === 'full' ? visualResult : deltaResult) && (
              <div className="space-y-4">
                {mode === 'full' && visualResult && (
                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs">
                    {visualResult.packetSegments.map((seg) => (
                      <div key={seg.label} className="p-2.5 bg-slate-50 border border-slate-200 rounded">
                        <div className="font-medium text-slate-900">{seg.label}</div>
                        <div className="font-mono tabular-nums text-sky-700 mt-0.5">
                          {seg.byteLength} B{' '}
                          <span className="text-slate-400">
                            ({seg.byteStart}..{seg.byteStart + seg.byteLength - 1})
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="p-4 bg-slate-950 text-slate-200 rounded font-mono text-xs leading-6 break-all overflow-x-auto max-h-56 overflow-y-auto">
                  {mode === 'delta' ? deltaResult?.binaryHex : visualResult?.binaryHex}
                </div>
              </div>
            )}

            {inspectorTab === 'json' && (mode === 'full' ? visualResult : deltaResult) && (
              <pre className="p-4 bg-slate-950 text-slate-200 rounded font-mono text-xs leading-5 overflow-x-auto max-h-64 overflow-y-auto">
                {JSON.stringify(
                  mode === 'delta' ? deltaResult?.deltaPacket : visualResult?.packet,
                  null,
                  2
                )}
              </pre>
            )}
          </div>
        </section>
      </div>

      {/* Live Camera Capture Modal */}
      {cameraOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Capture camera frame"
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4"
        >
          <div className="bg-white border border-slate-200 rounded-md w-full max-w-xl overflow-hidden">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-slate-900">Capture Live Camera Frame</h3>
              <button
                type="button"
                onClick={closeWebcam}
                className="text-slate-500 hover:text-slate-900"
                aria-label="Close camera dialog"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-4">
              {cameraError ? (
                <div className="p-4 bg-rose-50 border border-rose-200 rounded text-sm text-rose-800">
                  {cameraError}
                </div>
              ) : (
                <div className="aspect-video w-full bg-slate-900 rounded overflow-hidden">
                  <video ref={videoRef} playsInline muted className="w-full h-full object-cover" />
                </div>
              )}
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={closeWebcam}
                  className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={Boolean(cameraError)}
                  onClick={() => void startLiveStream(streamRef.current)}
                  className="px-4 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-400 rounded inline-flex items-center gap-1.5"
                >
                  <Radio className="w-3.5 h-3.5" />
                  Stream Live ({streamFps} FPS)
                </button>
                <button
                  type="button"
                  disabled={Boolean(cameraError)}
                  onClick={captureWebcamFrame}
                  className="px-4 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 disabled:bg-slate-400 rounded"
                >
                  Capture 1 Frame
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function EntityOverlaySvg({
  mode,
  visualResult,
  deltaResult,
  selectedEntityId,
  onSelectEntity,
}: {
  mode: VisualMode;
  visualResult: VisualEncodeResponse | null;
  deltaResult: DeltaEncodeResponse | null;
  selectedEntityId: string | null;
  onSelectEntity: (id: string | null) => void;
}) {
  if (mode === 'full' && visualResult) {
    return (
      <svg
        viewBox="0 0 640 360"
        className="absolute inset-0 w-full h-full"
        preserveAspectRatio="none"
      >
        {visualResult.packet.entities.map((ent) => {
          const x = ent.bbox[0] * 640;
          const y = ent.bbox[1] * 360;
          const w = ent.bbox[2] * 640;
          const h = ent.bbox[3] * 360;
          const cx = x + w / 2;
          const cy = y + h / 2;
          const vx = ent.velocity[0] * 75;
          const vy = ent.velocity[1] * 75;
          const isSelected = selectedEntityId === ent.id;
          const stroke = isSelected ? '#f59e0b' : '#38bdf8';

          return (
            <g
              key={ent.id}
              className="cursor-pointer"
              onClick={() => onSelectEntity(isSelected ? null : ent.id)}
            >
              <rect
                x={x}
                y={y}
                width={w}
                height={h}
                fill={isSelected ? 'rgba(245, 158, 11, 0.16)' : 'rgba(14, 165, 233, 0.08)'}
                stroke={stroke}
                strokeWidth={isSelected ? 2.5 : 1.5}
              />
              <rect
                x={x}
                y={Math.max(0, y - 16)}
                width={Math.min(180, Math.max(64, ent.label.length * 6.5 + 12))}
                height={16}
                fill="rgba(15, 23, 42, 0.84)"
              />
              <text
                x={x + 4}
                y={Math.max(11, y - 4)}
                fill="#f8fafc"
                fontSize="9.5"
                fontFamily="IBM Plex Mono, monospace"
              >
                {ent.label.slice(0, 22)}
              </text>
              {(Math.abs(vx) > 2 || Math.abs(vy) > 2) && (
                <line
                  x1={cx}
                  y1={cy}
                  x2={cx + vx}
                  y2={cy + vy}
                  stroke="#fbbf24"
                  strokeWidth={2}
                />
              )}
            </g>
          );
        })}
      </svg>
    );
  }

  if (mode === 'delta' && deltaResult) {
    return (
      <svg
        viewBox="0 0 640 360"
        className="absolute inset-0 w-full h-full"
        preserveAspectRatio="none"
      >
        {deltaResult.deltaPacket.changes.map((ch) => {
          const px = ch.prevBbox[0] * 640 + (ch.prevBbox[2] * 640) / 2;
          const py = ch.prevBbox[1] * 360 + (ch.prevBbox[3] * 360) / 2;
          const nx = ch.nextBbox[0] * 640;
          const ny = ch.nextBbox[1] * 360;
          const nw = ch.nextBbox[2] * 640;
          const nh = ch.nextBbox[3] * 360;
          const ncx = nx + nw / 2;
          const ncy = ny + nh / 2;
          const isSelected = selectedEntityId === ch.id;

          return (
            <g
              key={ch.id}
              className="cursor-pointer"
              onClick={() => onSelectEntity(isSelected ? null : ch.id)}
            >
              {ch.action === 'moved' && (
                <line
                  x1={px}
                  y1={py}
                  x2={ncx}
                  y2={ncy}
                  stroke="#f59e0b"
                  strokeWidth={2}
                  strokeDasharray="4 3"
                />
              )}
              <rect
                x={nx}
                y={ny}
                width={nw}
                height={nh}
                fill="rgba(2, 132, 199, 0.14)"
                stroke={ch.action === 'entered' ? '#10b981' : '#38bdf8'}
                strokeWidth={isSelected ? 2.5 : 1.75}
              />
              <rect
                x={nx}
                y={Math.max(0, ny - 16)}
                width={Math.min(190, Math.max(72, (ch.label.length + ch.action.length) * 6.2))}
                height={16}
                fill="rgba(15, 23, 42, 0.86)"
              />
              <text
                x={nx + 4}
                y={Math.max(11, ny - 4)}
                fill="#f8fafc"
                fontSize="9.5"
                fontFamily="IBM Plex Mono, monospace"
              >
                {ch.action}: {ch.label.slice(0, 18)}
              </text>
            </g>
          );
        })}
      </svg>
    );
  }

  return null;
}
