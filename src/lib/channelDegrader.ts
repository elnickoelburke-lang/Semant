import type { RFChannelConfig } from '../types/codec';
import { computeRFLinkMetrics } from './rfPhysics';
import { computeImageQualityMetrics } from '../../semantlink-v2/packages/semantlink-core/metrics';

export interface DegradedVisualResult {
  psnrDb: number;
  ssimEstimate: number;
  droppedPacketsPct: number;
  effectiveJpegQuality: number;
  stalled: boolean;
}

/**
 * Renders a realistic conventional wireless bitstream degradation of a source image
 * directly onto a target HTMLCanvasElement based on current RF channel bandwidth, SNR,
 * and tower congestion. Computes genuine PSNR against the original pixels.
 */
export async function renderConventionalDegradedCanvas(
  sourceImg: HTMLImageElement,
  targetCanvas: HTMLCanvasElement,
  rfConfig: RFChannelConfig
): Promise<DegradedVisualResult> {
  const W = 640;
  const H = 360;
  targetCanvas.width = W;
  targetCanvas.height = H;
  const ctx = targetCanvas.getContext('2d');
  if (!ctx) {
    return { psnrDb: 0, ssimEstimate: 0, droppedPacketsPct: 100, effectiveJpegQuality: 0.05, stalled: true };
  }

  // Reference clean pixels for genuine PSNR math
  const refCanvas = document.createElement('canvas');
  refCanvas.width = W;
  refCanvas.height = H;
  const refCtx = refCanvas.getContext('2d')!;
  refCtx.drawImage(sourceImg, 0, 0, W, H);
  const refData = refCtx.getImageData(0, 0, W, H).data;

  const link = computeRFLinkMetrics(rfConfig, 152000, 390, 10);

  // Determine severe downscaling + JPEG quantization from per-user throughput
  const bwFactor = Math.max(0.06, Math.min(1, link.perUserThroughputKbps / 1400));
  const scaleFactor = Math.max(0.12, Math.min(1, 0.14 + Math.pow(bwFactor, 0.55) * 0.86));
  const jpegQuality = Math.max(0.05, Math.min(0.88, 0.05 + bwFactor * 0.82));

  // Step 1: Compress through downscaled JPEG quantization
  const tinyW = Math.max(48, Math.round(W * scaleFactor));
  const tinyH = Math.max(27, Math.round(H * scaleFactor));
  const workCanvas = document.createElement('canvas');
  workCanvas.width = tinyW;
  workCanvas.height = tinyH;
  const workCtx = workCanvas.getContext('2d')!;
  workCtx.drawImage(sourceImg, 0, 0, tinyW, tinyH);

  const compressedDataUrl = workCanvas.toDataURL('image/jpeg', jpegQuality);
  const jpegImg = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = compressedDataUrl;
  });

  // Draw blocky quantized frame back to full canvas
  ctx.imageSmoothingEnabled = bwFactor > 0.45;
  ctx.drawImage(jpegImg, 0, 0, W, H);

  // Step 2: Simulate UDP macroblock slice losses & chroma bit errors when PER is elevated
  const droppedPacketsPct = Math.round(link.rawPacketErrorRate * 100);
  const seedBase = Math.round(rfConfig.snrDb * 13 + rfConfig.bandwidthKbps + rfConfig.activeTowerUsers * 7);
  const pseudoRand = (n: number) => {
    const x = Math.sin(seedBase + n * 12.9898) * 43758.5453;
    return x - Math.floor(x);
  };

  if (link.rawPacketErrorRate > 0.025) {
    const blockSize = 16;
    const cols = Math.ceil(W / blockSize);
    const rows = Math.ceil(H / blockSize);
    const imgData = ctx.getImageData(0, 0, W, H);
    const px = imgData.data;

    let idx = 0;
    for (let r = 0; r < rows; r++) {
      // Slice-level corruption (horizontal scanline packet drops in H.264/UDP)
      const sliceDropped = pseudoRand(r * 31 + 3) < link.rawPacketErrorRate * 0.72;
      const shiftX = sliceDropped ? Math.round((pseudoRand(r * 19) - 0.5) * 48) : 0;

      for (let c = 0; c < cols; c++) {
        idx++;
        const blockDropped = sliceDropped || pseudoRand(idx * 17) < link.rawPacketErrorRate * 0.55;
        if (!blockDropped) continue;

        const mode = pseudoRand(idx * 53);
        const y0 = r * blockSize;
        const x0 = c * blockSize;

        for (let y = y0; y < Math.min(H, y0 + blockSize); y++) {
          for (let x = x0; x < Math.min(W, x0 + blockSize); x++) {
            const p = (y * W + x) * 4;
            if (mode < 0.38) {
              // Lost packet gray/dark macroblock freeze
              px[p] = 74;
              px[p + 1] = 82;
              px[p + 2] = 94;
            } else if (mode < 0.72) {
              // Chroma/luma bit-flip artifact (classic MPEG green/magenta decode desync)
              const srcX = Math.max(0, Math.min(W - 1, x + shiftX));
              const sp = (y * W + srcX) * 4;
              px[p] = Math.min(255, px[sp] * 0.45 + 24);
              px[p + 1] = Math.min(255, px[sp + 1] * 1.25 + 32);
              px[p + 2] = Math.min(255, px[sp + 2] * 0.5 + 18);
            } else {
              // Salt-and-pepper RF noise burst
              const n = Math.floor(pseudoRand(p * 0.01) * 255);
              px[p] = (px[p] + n) >> 1;
              px[p + 1] = (px[p + 1] + n) >> 1;
              px[p + 2] = (px[p + 2] + n) >> 1;
            }
          }
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);
  }

  // Step 3: Compute true PSNR & windowed 8x8 SSIM against reference clean frame
  const degData = ctx.getImageData(0, 0, W, H).data;
  const quality = computeImageQualityMetrics(refData, degData, W, H);
  const psnrDb = Number(Math.min(48, quality.psnrDb).toFixed(1));
  const ssimEstimate = Number(Math.max(0, Math.min(1, quality.ssim)).toFixed(2));
  const stalled = link.conventionalFrameLatencyMs > 1800 || droppedPacketsPct > 65;

  return {
    psnrDb,
    ssimEstimate,
    droppedPacketsPct,
    effectiveJpegQuality: Number(jpegQuality.toFixed(2)),
    stalled,
  };
}

/**
 * Generates a real noisy / RF-degraded WAV Blob from a clean audio ArrayBuffer
 * using Web Audio API OfflineAudioContext (narrowband radio bandpass, calibrated SNR static,
 * and wireless packet drop micro-stutters).
 */
function getAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

function tryExtractPcmWavPeaks(bytes: Uint8Array, bins: number): number[] | null {
  if (bytes.byteLength <= 44) return null;
  // Check RIFF....WAVE header and 16-bit PCM format tag (1)
  if (
    bytes[0] !== 0x52 ||
    bytes[1] !== 0x49 ||
    bytes[2] !== 0x46 ||
    bytes[3] !== 0x46 ||
    bytes[8] !== 0x57 ||
    bytes[9] !== 0x41 ||
    bytes[10] !== 0x56 ||
    bytes[11] !== 0x45
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const audioFormat = view.getUint16(20, true);
  const bitsPerSample = view.getUint16(34, true);
  if (audioFormat !== 1 || bitsPerSample !== 16) return null;
  const sampleCount = Math.floor((bytes.byteLength - 44) / 2);
  if (sampleCount <= 0) return null;
  const samples = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(44 + i * 2, true) / 32768;
  }
  return extractWaveformPeaks(samples, bins);
}

export async function synthesizeNoisyRfAudioBlob(
  cleanAudioBytes: ArrayBuffer,
  snrDb: number,
  packetErrorRate: number
): Promise<{ blobUrl: string; peaks: number[] }> {
  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx || typeof OfflineAudioContext === 'undefined') {
    const fallbackBlob = new Blob([cleanAudioBytes], { type: 'audio/wav' });
    const fallbackPeaks =
      tryExtractPcmWavPeaks(new Uint8Array(cleanAudioBytes), 140) ??
      Array.from({ length: 140 }, () => 0.2);
    return { blobUrl: URL.createObjectURL(fallbackBlob), peaks: fallbackPeaks };
  }

  const tempCtx = new AudioCtx();
  let decoded: AudioBuffer;
  try {
    decoded = await tempCtx.decodeAudioData(cleanAudioBytes.slice(0));
  } finally {
    await tempCtx.close().catch(() => {});
  }

  const sampleRate = decoded.sampleRate;
  const length = decoded.length;
  const offline = new OfflineAudioContext(1, length, sampleRate);

  const src = offline.createBufferSource();
  src.buffer = decoded;

  // Narrowband cellular/RF channel filter (340 Hz - 2400 Hz)
  const hp = offline.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = 340;
  const lp = offline.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = snrDb < 8 ? 1950 : 2650;

  // Simulated packet-drop mute envelope on speech path
  const voiceGain = offline.createGain();
  voiceGain.gain.setValueAtTime(0.85, 0);
  const dropCount = Math.min(28, Math.round(packetErrorRate * 32));
  const dur = decoded.duration;
  for (let i = 0; i < dropCount; i++) {
    const t = ((i + 0.4) / (dropCount + 1)) * dur;
    const gap = Math.min(0.14, 0.045 + packetErrorRate * 0.09);
    voiceGain.gain.setValueAtTime(0.06, Math.max(0, t));
    voiceGain.gain.setValueAtTime(0.85, Math.min(dur, t + gap));
  }

  // Calibrated Gaussian white + burst RF static noise buffer scaled inversely to SNR
  const noiseBuffer = offline.createBuffer(1, length, sampleRate);
  const noiseData = noiseBuffer.getChannelData(0);
  const noiseAmp = Math.min(0.42, Math.max(0.015, Math.pow(10, -snrDb / 18) * 0.24));
  for (let i = 0; i < length; i++) {
    const burst = i % 4800 < 240 && snrDb < 10 ? 1.8 : 1.0;
    noiseData[i] = (Math.random() * 2 - 1) * noiseAmp * burst;
  }
  const noiseSrc = offline.createBufferSource();
  noiseSrc.buffer = noiseBuffer;

  src.connect(hp);
  hp.connect(lp);
  lp.connect(voiceGain);
  voiceGain.connect(offline.destination);
  noiseSrc.connect(offline.destination);

  src.start(0);
  noiseSrc.start(0);

  const rendered = await offline.startRendering();
  const channelData = rendered.getChannelData(0);
  const peaks = extractWaveformPeaks(channelData, 140);
  const wavBlob = encodeFloat32ToWavBlob(channelData, sampleRate);
  return { blobUrl: URL.createObjectURL(wavBlob), peaks };
}

export async function extractAudioPeaksFromBase64(base64: string): Promise<number[]> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const directWavPeaks = tryExtractPcmWavPeaks(bytes, 140);
  if (directWavPeaks) return directWavPeaks;

  const AudioCtx = getAudioContextCtor();
  if (!AudioCtx) return Array.from({ length: 140 }, () => 0.18);
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(bytes.buffer.slice(0));
    return extractWaveformPeaks(decoded.getChannelData(0), 140);
  } finally {
    await ctx.close().catch(() => {});
  }
}

function extractWaveformPeaks(samples: Float32Array, bins: number): number[] {
  const peaks: number[] = [];
  const step = Math.max(1, Math.floor(samples.length / bins));
  for (let i = 0; i < bins; i++) {
    let maxVal = 0;
    const start = i * step;
    const end = Math.min(samples.length, start + step);
    for (let j = start; j < end; j++) {
      const a = Math.abs(samples[j]);
      if (a > maxVal) maxVal = a;
    }
    peaks.push(Number(Math.min(1, maxVal).toFixed(3)));
  }
  return peaks;
}

function encodeFloat32ToWavBlob(samples: Float32Array, sampleRate: number): Blob {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
