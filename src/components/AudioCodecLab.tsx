import React, { useEffect, useRef, useState, useCallback } from 'react';
import { Mic, Square, Play, Pause, RefreshCw, AlertCircle, Volume2, X } from 'lucide-react';
import type { AudioCodecResponse, CodecEngineMode, RFChannelConfig, VoiceProfile } from '../types/codec';
import { AUDIO_PRESETS } from '../lib/presets';
import { computeRFLinkMetrics, formatBitrate, formatBytes } from '../lib/rfPhysics';
import { extractAudioPeaksFromBase64, synthesizeNoisyRfAudioBlob } from '../lib/channelDegrader';
import { encodeAudioOfflineEdge, speakDecodedOfflineSpeech } from '../lib/offlineEdgeEngine';
import { apiUrl } from '../lib/apiBase';

interface AudioCodecLabProps {
  rfConfig: RFChannelConfig;
  onChangeRf: (next: RFChannelConfig) => void;
  triggerNonce: number;
  onRecordBenchmark: (entry: {
    mode: 'Audio';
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
    magic: 'SA';
    streamSeq?: number;
  }) => void;
  engineMode: CodecEngineMode;
}

const VOICES: VoiceProfile[] = ['Kore', 'Puck', 'Charon', 'Fenrir', 'Zephyr'];

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  0: { transcript: string };
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechRecognitionResult>;
}

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type BrowserSpeechRecognitionCtor = new () => BrowserSpeechRecognition;

function getSpeechRecognitionCtor(): BrowserSpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: BrowserSpeechRecognitionCtor;
    webkitSpeechRecognition?: BrowserSpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function AudioCodecLab({
  rfConfig,
  onChangeRf,
  triggerNonce,
  onRecordBenchmark,
  onLiveMetricsChange,
  onSemanticFrameEncoded,
  engineMode,
}: AudioCodecLabProps) {
  const [selectedPresetId, setSelectedPresetId] = useState<string>(AUDIO_PRESETS[0].id);
  const [scriptText, setScriptText] = useState<string>(AUDIO_PRESETS[0].scriptText);
  const [voiceName, setVoiceName] = useState<VoiceProfile>(AUDIO_PRESETS[0].voiceName);
  const [styleHint, setStyleHint] = useState<string>(AUDIO_PRESETS[0].style);

  const [isRecording, setIsRecording] = useState<boolean>(false);
  const [recordSeconds, setRecordSeconds] = useState<number>(0);
  const [sttActive, setSttActive] = useState<boolean>(false);
  const [liveTranscript, setLiveTranscript] = useState<string>('');
  const [sttNotice, setSttNotice] = useState<string | null>(null);
  const [recordedAudio, setRecordedAudio] = useState<{
    base64: string;
    mimeType: string;
    durationSec: number;
    blobUrl: string;
    rawBuffer: ArrayBuffer;
  } | null>(null);

  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<AudioCodecResponse | null>(null);

  const [cleanAudioUrl, setCleanAudioUrl] = useState<string | null>(null);
  const [noisyAudioUrl, setNoisyAudioUrl] = useState<string | null>(null);
  const [cleanPeaks, setCleanPeaks] = useState<number[]>([]);
  const [noisyPeaks, setNoisyPeaks] = useState<number[]>([]);
  const [playingChannel, setPlayingChannel] = useState<'noisy' | 'clean' | null>(null);
  const [playProgress, setPlayProgress] = useState<number>(0);

  const recorderRef = useRef<MediaRecorder | null>(null);
  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const finalTranscriptRef = useRef<string>('');
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStartRef = useRef<number>(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const cleanBufferRef = useRef<ArrayBuffer | null>(null);
  const lastTriggerRef = useRef<number>(triggerNonce);

  const convBytes = result?.metrics.conventionalCodecBytes ?? 18600;
  const semBytes = result?.metrics.fecProtectedBytes ?? 116;
  const rawBytes = result?.metrics.rawPcmBytes ?? 198400;
  const rfLink = computeRFLinkMetrics(rfConfig, convBytes, semBytes, 1);

  useEffect(() => {
    onLiveMetricsChange({
      rawBytes,
      conventionalBytes: convBytes,
      semanticBytes: semBytes,
      capacityMultiplier: result?.metrics.capacityMultiplier ?? rfLink.wirelessCapacityMultiplier,
      convLatencyMs: rfLink.conventionalFrameLatencyMs,
      semLatencyMs: rfLink.semanticFrameLatencyMs,
      label: 'Semantic Speech Packet',
    });
  }, [
    rawBytes,
    convBytes,
    semBytes,
    result?.metrics.capacityMultiplier,
    rfLink.wirelessCapacityMultiplier,
    rfLink.conventionalFrameLatencyMs,
    rfLink.semanticFrameLatencyMs,
    onLiveMetricsChange,
  ]);

  // Re-synthesize channel-degraded RF audio whenever SNR or congestion changes
  useEffect(() => {
    let cancelled = false;
    if (!cleanBufferRef.current) return;
    synthesizeNoisyRfAudioBlob(cleanBufferRef.current, rfConfig.snrDb, rfLink.rawPacketErrorRate)
      .then(({ blobUrl, peaks }) => {
        if (cancelled) {
          URL.revokeObjectURL(blobUrl);
          return;
        }
        setNoisyAudioUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return blobUrl;
        });
        setNoisyPeaks(peaks);
      })
      .catch(() => {
        // Ignore if browser suspends OfflineAudioContext
      });
    return () => {
      cancelled = true;
    };
  }, [rfConfig.snrDb, rfLink.rawPacketErrorRate]);

  // Cleanup blob URLs, speech recognizer, and recorder on unmount
  useEffect(() => {
    return () => {
      if (recordTimerRef.current) window.clearInterval(recordTimerRef.current);
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // Ignore stop race
        }
        recognitionRef.current = null;
      }
      if (audioElRef.current) audioElRef.current.pause();
    };
  }, []);

  const stopPlayback = () => {
    if (audioElRef.current) {
      audioElRef.current.pause();
      audioElRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setPlayingChannel(null);
    setPlayProgress(0);
  };

  const togglePlay = (channel: 'noisy' | 'clean') => {
    const url = channel === 'clean' ? cleanAudioUrl : noisyAudioUrl;
    if (!url) return;

    if (playingChannel === channel && audioElRef.current) {
      stopPlayback();
      return;
    }

    stopPlayback();
    // In Offline Edge mode, speak the decoded SA meaningText with natural local OS/browser TTS
    if (channel === 'clean' && result?.engineMode === 'offline-edge') {
      speakDecodedOfflineSpeech(result.packet.meaningText, result.packet.speakingRateWpm);
    }
    const audio = new Audio(url);
    if (channel === 'clean' && result?.engineMode === 'offline-edge') {
      audio.volume = 0.01; // Drive waveform progress bar silently while local speechSynthesis speaks
    }
    audioElRef.current = audio;
    setPlayingChannel(channel);
    audio.ontimeupdate = () => {
      if (audio.duration > 0) {
        setPlayProgress(audio.currentTime / audio.duration);
      }
    };
    audio.onended = () => {
      setPlayingChannel(null);
      setPlayProgress(0);
    };
    audio.play().catch(() => {
      setPlayingChannel(null);
    });
  };

  const startRecording = async () => {
    setErrorMsg(null);
    setSttNotice(null);
    setLiveTranscript('');
    finalTranscriptRef.current = '';
    stopPlayback();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const preferredTypes = [
        'audio/webm;codecs=opus',
        'audio/webm',
        'audio/mp4',
        'audio/ogg;codecs=opus',
      ];
      const supportedMime =
        typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function'
          ? preferredTypes.find((t) => MediaRecorder.isTypeSupported(t))
          : undefined;
      const recorder = supportedMime
        ? new MediaRecorder(stream, { mimeType: supportedMime })
        : new MediaRecorder(stream);
      const effectiveMime = supportedMime || recorder.mimeType || 'audio/webm';
      recordChunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordChunksRef.current.push(ev.data);
      };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        const durationSec = Math.max(1, (Date.now() - recordStartRef.current) / 1000);
        const blob = new Blob(recordChunksRef.current, { type: effectiveMime });
        const blobUrl = URL.createObjectURL(blob);
        const rawBuffer = await blob.arrayBuffer();
        const reader = new FileReader();
        reader.onload = () => {
          if (typeof reader.result === 'string') {
            setRecordedAudio({
              base64: reader.result.split(',')[1] || '',
              mimeType: effectiveMime.split(';')[0] || 'audio/webm',
              durationSec: Number(durationSec.toFixed(1)),
              blobUrl,
              rawBuffer,
            });
          }
        };
        reader.readAsDataURL(blob);
      };
      recorderRef.current = recorder;
      recordStartRef.current = Date.now();
      setRecordSeconds(0);
      setIsRecording(true);
      recorder.start();
      recordTimerRef.current = window.setInterval(() => {
        setRecordSeconds(Number(((Date.now() - recordStartRef.current) / 1000).toFixed(1)));
      }, 100);

      // Start local browser SpeechRecognition alongside MediaRecorder for zero-cloud transcription
      const RecognitionCtor = getSpeechRecognitionCtor();
      if (RecognitionCtor) {
        try {
          const recognition = new RecognitionCtor();
          recognition.continuous = true;
          recognition.interimResults = true;
          recognition.lang = 'en-US';
          recognition.onresult = (ev) => {
            let interim = '';
            for (let i = ev.resultIndex; i < ev.results.length; i++) {
              const seg = ev.results[i];
              const text = seg?.[0]?.transcript ?? '';
              if (seg.isFinal) {
                finalTranscriptRef.current = `${finalTranscriptRef.current} ${text}`.trim();
              } else {
                interim = `${interim} ${text}`.trim();
              }
            }
            const combined = `${finalTranscriptRef.current} ${interim}`.trim();
            if (combined) {
              setLiveTranscript(combined);
              setScriptText(combined);
            }
          };
          recognition.onerror = (ev) => {
            if (ev.error !== 'no-speech' && ev.error !== 'aborted') {
              setSttNotice(
                `Local SpeechRecognition (${ev.error}) unavailable — edit the transcript below before encoding.`
              );
            }
            setSttActive(false);
          };
          recognition.onend = () => {
            setSttActive(false);
          };
          recognitionRef.current = recognition;
          recognition.start();
          setSttActive(true);
        } catch {
          setSttActive(false);
          setSttNotice('Local SpeechRecognition could not start — edit the transcript manually.');
        }
      } else {
        setSttActive(false);
        setSttNotice(
          'This browser does not expose local SpeechRecognition — edit the transcript below before encoding in Offline Edge mode.'
        );
      }
    } catch {
      setErrorMsg('Microphone permission was denied or no microphone is available.');
    }
  };

  const stopRecording = () => {
    if (recordTimerRef.current) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // Ignore stop race
      }
      recognitionRef.current = null;
    }
    setSttActive(false);
    if (recorderRef.current && recorderRef.current.state !== 'inactive') {
      recorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const runAudioPipeline = useCallback(async () => {
    setErrorMsg(null);
    stopPlayback();
    setIsProcessing(true);

    try {
      const useMic = Boolean(recordedAudio);
      let typed: AudioCodecResponse;

      if (engineMode === 'offline-edge') {
        const rawText = scriptText.trim() || 'Offline tactical voice dispatch active.';
        typed = encodeAudioOfflineEdge({
          text: rawText,
          voiceName,
          styleHint,
          durationSec: useMic && recordedAudio ? recordedAudio.durationSec : undefined,
          measuredSourceAudioBytes:
            useMic && recordedAudio ? recordedAudio.rawBuffer.byteLength : null,
        });
      } else {
        const resp = await fetch(apiUrl('/api/encode-reconstruct-audio'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(
            useMic && recordedAudio
              ? {
                  mode: 'mic',
                  audioBase64: recordedAudio.base64,
                  mimeType: recordedAudio.mimeType,
                  durationSec: recordedAudio.durationSec,
                  preferredVoice: voiceName,
                }
              : {
                  mode: 'preset',
                  scriptText,
                  presetStyle: styleHint,
                  preferredVoice: voiceName,
                }
          ),
        });

        const data = await resp.json();
        if (!resp.ok) {
          throw new Error(data.error || `Audio codec error (${resp.status})`);
        }

        typed = data as AudioCodecResponse;
        typed.engineMode = 'cloud-gemini';
      }
      setResult(typed);

      // Decode reconstructed studio-clear WAV base64 to Blob + ArrayBuffer
      const binary = atob(typed.reconstructedAudioBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      // Use the user's REAL mic recording as the noisy RF baseline when recording live;
      // fall back to synthesized waveform only in text-preset mode.
      const rfBaselineSourceBuffer =
        useMic && recordedAudio ? recordedAudio.rawBuffer.slice(0) : bytes.buffer.slice(0);
      cleanBufferRef.current = rfBaselineSourceBuffer;

      const cleanBlob = new Blob([bytes], { type: typed.reconstructedMimeType || 'audio/wav' });
      const newCleanUrl = URL.createObjectURL(cleanBlob);
      setCleanAudioUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return newCleanUrl;
      });

      const [cPeaks, noisyOut] = await Promise.all([
        extractAudioPeaksFromBase64(typed.reconstructedAudioBase64).catch(() =>
          Array.from({ length: 140 }, () => 0.2)
        ),
        synthesizeNoisyRfAudioBlob(
          rfBaselineSourceBuffer.slice(0),
          rfConfig.snrDb,
          computeRFLinkMetrics(rfConfig, typed.metrics.conventionalCodecBytes, typed.metrics.fecProtectedBytes, 1)
            .rawPacketErrorRate
        ).catch(() => ({
          blobUrl: newCleanUrl,
          peaks: Array.from({ length: 140 }, () => 0.25),
        })),
      ]);
      setCleanPeaks(cPeaks);
      setNoisyAudioUrl((prev) => {
        if (prev && prev !== newCleanUrl) URL.revokeObjectURL(prev);
        return noisyOut.blobUrl;
      });
      setNoisyPeaks(noisyOut.peaks);

      const presetName = AUDIO_PRESETS.find((p) => p.id === selectedPresetId)?.name || 'Voice Feed';
      onRecordBenchmark({
        mode: 'Audio',
        sourceName: useMic ? `Live Mic (${recordedAudio?.durationSec}s)` : presetName,
        rawBytes: typed.metrics.rawPcmBytes,
        conventionalBytes: typed.metrics.conventionalCodecBytes,
        semanticBytes: typed.metrics.fecProtectedBytes,
        compressionVsConventional: Number(
          (typed.metrics.conventionalCodecBytes / Math.max(1, typed.metrics.fecProtectedBytes)).toFixed(1)
        ),
        capacityMultiplier: typed.metrics.capacityMultiplier,
        snrDb: rfConfig.snrDb,
        latencyMs: computeRFLinkMetrics(
          rfConfig,
          typed.metrics.conventionalCodecBytes,
          typed.metrics.fecProtectedBytes,
          1
        ).semanticFrameLatencyMs,
      });
      if (typed.binaryBase64) {
        onSemanticFrameEncoded?.({
          binaryBase64: typed.binaryBase64,
          magic: 'SA',
          streamSeq: typed.packet.streamSeq,
        });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Audio semantic encoding failed.');
    } finally {
      setIsProcessing(false);
    }
  }, [
    recordedAudio,
    voiceName,
    scriptText,
    styleHint,
    rfConfig,
    selectedPresetId,
    engineMode,
    onRecordBenchmark,
    onSemanticFrameEncoded,
  ]);

  useEffect(() => {
    if (triggerNonce !== lastTriggerRef.current) {
      lastTriggerRef.current = triggerNonce;
      runAudioPipeline();
    }
  }, [triggerNonce, runAudioPipeline]);

  const handleSelectAudioPreset = (presetId: string) => {
    const p = AUDIO_PRESETS.find((x) => x.id === presetId);
    if (!p) return;
    setSelectedPresetId(p.id);
    setScriptText(p.scriptText);
    setVoiceName(p.voiceName);
    setStyleHint(p.style);
    setRecordedAudio(null);
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[336px_minmax(0,1fr)] gap-6 items-start">
      {/* Left Audio Source & RF Controls */}
      <aside className="bg-white border border-slate-200 rounded-md p-5 space-y-6">
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">Voice &amp; Field Radio Source</h2>
            <span className="text-xs font-mono text-slate-500">16 kHz → 24 kHz</span>
          </div>

          <div className="space-y-1.5">
            {AUDIO_PRESETS.map((p) => {
              const active = !recordedAudio && selectedPresetId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => handleSelectAudioPreset(p.id)}
                  className={`w-full text-left px-3 py-2.5 rounded border transition-colors ${
                    active ? 'border-sky-600 bg-sky-50/50' : 'border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <div className="text-xs font-semibold text-slate-900">{p.name}</div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {p.domain} · Voice {p.voiceName}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Live Microphone Recorder */}
          <div className="pt-2 space-y-2">
            <div className="flex items-center gap-2">
              {!isRecording ? (
                <button
                  type="button"
                  onClick={startRecording}
                  className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded hover:bg-slate-50 transition-colors"
                >
                  <Mic className="w-3.5 h-3.5 text-rose-600" />
                  Record Live Voice
                </button>
              ) : (
                <button
                  type="button"
                  onClick={stopRecording}
                  className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded transition-colors font-mono tabular-nums"
                >
                  <Square className="w-3.5 h-3.5 fill-current" />
                  Stop Recording ({recordSeconds.toFixed(1)}s)
                </button>
              )}
              {recordedAudio && (
                <button
                  type="button"
                  onClick={() => setRecordedAudio(null)}
                  className="px-2.5 py-2 text-xs text-slate-600 border border-slate-300 rounded hover:bg-slate-50"
                >
                  Clear
                </button>
              )}
            </div>
            {isRecording && (
              <div className="text-xs bg-slate-900 text-slate-100 border border-slate-700 rounded px-3 py-2 space-y-1">
                <div className="flex items-center justify-between font-mono text-[10px]">
                  <span className={sttActive ? 'text-teal-300 font-semibold' : 'text-amber-300'}>
                    {sttActive
                      ? '● Local Speech-to-Text Active (0 Cloud)'
                      : 'Recording mic audio...'}
                  </span>
                  <span className="text-slate-400">{recordSeconds.toFixed(1)}s</span>
                </div>
                <p className="text-xs text-slate-200 leading-snug">
                  {liveTranscript || 'Speak clearly into your microphone...'}
                </p>
              </div>
            )}
            {sttNotice && (
              <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-3 py-2">
                {sttNotice}
              </div>
            )}
            {recordedAudio && (
              <div className="text-xs font-mono text-teal-700 bg-teal-50/60 border border-teal-200 rounded px-3 py-2">
                Recorded clip ready ({recordedAudio.durationSec}s) ·{' '}
                {engineMode === 'offline-edge'
                  ? 'local transcript ready below for SA binary encode'
                  : 'will transcribe & compress meaning'}
              </div>
            )}
          </div>
        </div>

        {/* Editable Script / Local Mic Transcript */}
        {(!recordedAudio || engineMode === 'offline-edge') && (
          <div className="space-y-3 pt-4 border-t border-slate-200">
            <div className="flex items-center justify-between">
              <label htmlFor="audio-script" className="block text-xs font-semibold text-slate-900">
                {recordedAudio ? 'Captured Live Mic Transcript' : 'Transmission Utterance'}
              </label>
              {recordedAudio && engineMode === 'offline-edge' && (
                <span className="text-[10px] font-mono text-teal-700">Editable before TX</span>
              )}
            </div>
            <textarea
              id="audio-script"
              rows={4}
              value={scriptText}
              onChange={(e) => setScriptText(e.target.value)}
              className="w-full text-xs leading-relaxed text-slate-800 bg-slate-50 border border-slate-300 rounded p-2.5 focus:outline-none focus:border-sky-600"
            />
          </div>
        )}

        <div className="space-y-3 pt-4 border-t border-slate-200">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-900">Receiver Voice Synthesis</span>
            <span className="font-mono text-slate-500">24 kHz WAV</span>
          </div>
          <div className="grid grid-cols-5 gap-1 p-1 bg-slate-100 rounded">
            {VOICES.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setVoiceName(v)}
                className={`py-1.5 text-[11px] font-medium rounded transition-colors ${
                  voiceName === v ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {v}
              </button>
            ))}
          </div>

          <div className="space-y-1.5 pt-2">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="audio-snr" className="text-slate-600">
                RF Channel SNR
              </label>
              <span className="font-mono tabular-nums font-medium text-slate-900">{rfConfig.snrDb} dB</span>
            </div>
            <input
              id="audio-snr"
              type="range"
              min={-2}
              max={26}
              step={1}
              value={rfConfig.snrDb}
              onChange={(e) => onChangeRf({ ...rfConfig, snrDb: Number(e.target.value) })}
              className="lab-slider"
            />
            <div className="flex justify-between text-[11px] font-mono text-slate-400">
              <span>-2 dB Heavy Static</span>
              <span>26 dB Clear</span>
            </div>
          </div>
        </div>

        <div className="pt-4 border-t border-slate-200">
          <button
            type="button"
            disabled={isProcessing || isRecording}
            onClick={runAudioPipeline}
            className="w-full flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold text-white bg-sky-700 hover:bg-sky-800 disabled:bg-slate-400 rounded transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-4 h-4 ${isProcessing ? 'animate-spin' : ''}`} />
            {isProcessing ? 'Encoding & Synthesizing...' : 'Encode & Reconstruct Audio'}
          </button>
        </div>
      </aside>

      {/* Main Dual Audio Channel Oscilloscope Stage */}
      <div className="space-y-6 min-w-0">
        {errorMsg && (
          <div
            role="alert"
            className="flex items-start gap-3 p-4 bg-rose-50 border border-rose-200 rounded-md text-sm text-rose-900"
          >
            <AlertCircle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            <div className="flex-1">{errorMsg}</div>
            <button type="button" onClick={() => setErrorMsg(null)} aria-label="Dismiss error">
              <X className="w-4 h-4 text-rose-700" />
            </button>
          </div>
        )}

        <section className="bg-white border border-slate-200 rounded-md p-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 pb-4">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Dual-Channel Acoustic Comparison
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Compare narrowband RF-degraded voice against SemantLink 24 kHz audio reconstructed strictly from a
                ~110-byte semantic speech packet.
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              Channel SNR {rfConfig.snrDb} dB · PER {(rfLink.rawPacketErrorRate * 100).toFixed(1)}%
            </span>
          </div>

          {!result && !isProcessing ? (
            <div className="py-12 text-center bg-slate-50 border border-slate-200 rounded">
              <Volume2 className="w-7 h-7 text-slate-400 mx-auto mb-3" />
              <p className="text-sm font-medium text-slate-900">
                Run the Audio Semantic Codec to listen side-by-side
              </p>
              <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
                Compresses speech into a compact meaning + prosody packet (~0.15 kbps) and reconstructs studio-clear
                voice on the receiver end.
              </p>
              <button
                type="button"
                onClick={runAudioPipeline}
                className="mt-4 px-4 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors"
              >
                Encode &amp; Reconstruct Audio
              </button>
            </div>
          ) : isProcessing ? (
            <div className="py-16 text-center bg-slate-50 border border-slate-200 rounded">
              <RefreshCw className="w-6 h-6 text-sky-700 animate-spin mx-auto mb-3" />
              <p className="text-sm font-medium text-slate-900">
                Extracting speech meaning &amp; synthesizing crisp 24 kHz receiver waveform...
              </p>
              <p className="text-xs font-mono text-slate-500 mt-1">
                {recordedAudio ? 'Transcribe → Semantic Encoder → Receiver TTS' : 'Semantic Encoder → Receiver TTS'}
              </p>
            </div>
          ) : (
            result && (
              <div className="space-y-5">
                {/* Channel A: Conventional RF Voice */}
                <div className="p-4 bg-slate-50 border border-slate-200 rounded space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        disabled={!noisyAudioUrl}
                        onClick={() => togglePlay('noisy')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded hover:bg-slate-100 disabled:opacity-40"
                      >
                        {playingChannel === 'noisy' ? (
                          <Pause className="w-3.5 h-3.5" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {playingChannel === 'noisy' ? 'Pause' : 'Play Noisy RF'}
                      </button>
                      <div>
                        <div className="text-sm font-semibold text-slate-900">
                          Conventional RF Voice Channel
                        </div>
                        <div className="text-xs font-mono tabular-nums text-slate-500">
                          Raw PCM {formatBytes(result.metrics.rawPcmBytes)} (256 kbps) · Cellular AMR{' '}
                          {formatBytes(result.metrics.conventionalCodecBytes)} (24 kbps)
                        </div>
                      </div>
                    </div>
                    <span className="text-xs font-mono text-amber-700">
                      ▲ Bandpass 340–2400 Hz · Static + Dropouts
                    </span>
                  </div>
                  <WaveformCanvas
                    peaks={noisyPeaks}
                    progress={playingChannel === 'noisy' ? playProgress : 0}
                    barColor="#d97706"
                    bgColor="#ffffff"
                  />
                </div>

                {/* Channel B: SemantLink Reconstructed Crisp Audio */}
                <div className="p-4 bg-sky-50/40 border border-sky-200 rounded space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        disabled={!cleanAudioUrl}
                        onClick={() => togglePlay('clean')}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 rounded disabled:opacity-40"
                      >
                        {playingChannel === 'clean' ? (
                          <Pause className="w-3.5 h-3.5" />
                        ) : (
                          <Play className="w-3.5 h-3.5" />
                        )}
                        {playingChannel === 'clean' ? 'Pause' : 'Play Reconstructed'}
                      </button>
                      <div>
                        <div className="text-sm font-semibold text-slate-900">
                          SemantLink Receiver Synthesis (24 kHz Crisp Audio)
                        </div>
                        <div className="text-xs font-mono tabular-nums text-sky-800">
                          Transmitted {formatBytes(result.metrics.fecProtectedBytes)} ·{' '}
                          {formatBitrate(result.metrics.semanticBitrateKbps)} · {result.metrics.compressionVsRaw}× vs
                          PCM
                        </div>
                      </div>
                    </div>
                    <span className="text-xs font-mono text-teal-700 font-medium">
                      ● Zero RF Static · {result.metrics.capacityMultiplier}× Voice Capacity
                    </span>
                  </div>
                  <WaveformCanvas
                    peaks={cleanPeaks}
                    progress={playingChannel === 'clean' ? playProgress : 0}
                    barColor="#0284c7"
                    bgColor="#ffffff"
                  />
                </div>

                {/* Semantic Speech Packet Readout */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
                  <div className="p-4 border border-slate-200 rounded space-y-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-900">Transmitted Meaning Packet</span>
                      <span className="font-mono text-slate-500">{result.packet.packetId}</span>
                    </div>
                    <p className="text-sm text-slate-800 leading-relaxed">“{result.packet.meaningText}”</p>
                    <div className="text-xs font-mono text-slate-500 flex flex-wrap gap-x-2 gap-y-1 pt-1 border-t border-slate-100">
                      <span>Intent: {result.packet.intent}</span>
                      <span>·</span>
                      <span>Voice: {result.packet.voiceName}</span>
                      <span>·</span>
                      <span>Urgency: {result.packet.urgency}</span>
                      <span>·</span>
                      <span>Noise Suppressed: -{result.packet.backgroundNoiseSuppressedDb} dB</span>
                    </div>
                  </div>

                  <div className="p-4 border border-slate-200 rounded space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-900">Binary Wire Frame (SA v2 + CRC-32)</span>
                      <span className="font-mono tabular-nums text-sky-700">
                        {result.metrics.fecProtectedBytes} B wire
                        {result.metrics.strataFramedBytes ? ` · ${result.metrics.strataFramedBytes} B STRA` : ''}
                      </span>
                    </div>
                    <div className="p-3 bg-slate-950 text-slate-200 rounded font-mono text-[11px] leading-5 break-all max-h-28 overflow-y-auto">
                      {result.binaryHex}
                    </div>
                  </div>
                </div>
              </div>
            )
          )}
        </section>
      </div>
    </div>
  );
}

function WaveformCanvas({
  peaks,
  progress,
  barColor,
  bgColor,
}: {
  peaks: number[];
  progress: number;
  barColor: string;
  bgColor: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const width = 760;
    const height = 76;
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.scale(dpr, dpr);
    ctx.fillStyle = bgColor;
    ctx.fillRect(0, 0, width, height);

    // Center axis hairline
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();

    const data = peaks.length > 0 ? peaks : Array.from({ length: 120 }, () => 0.08);
    const barW = width / data.length;
    const activeIndex = Math.floor(progress * data.length);

    for (let i = 0; i < data.length; i++) {
      const amp = Math.max(0.04, data[i]);
      const h = amp * (height - 14);
      const x = i * barW;
      const y = (height - h) / 2;
      ctx.fillStyle = i <= activeIndex && progress > 0 ? '#0f172a' : barColor;
      ctx.globalAlpha = i <= activeIndex && progress > 0 ? 0.92 : 0.72;
      ctx.fillRect(x + 1, y, Math.max(1.5, barW - 2), h);
    }
    ctx.globalAlpha = 1;
  }, [peaks, progress, barColor, bgColor]);

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-[76px] rounded border border-slate-200 block"
    />
  );
}
