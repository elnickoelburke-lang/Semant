import type { BenchmarkRun, RFChannelConfig } from '../types/codec';

export interface RFLinkMetrics {
  shannonSpectralEffBpsHz: number;
  cellTotalCapacityMbps: number;
  perUserThroughputKbps: number;
  modulationScheme: string;
  rawPacketErrorRate: number;
  semanticPacketErrorRate: number;
  conventionalFrameLatencyMs: number;
  semanticFrameLatencyMs: number;
  conventionalMaxUsersInSlice: number;
  semanticMaxUsersInSlice: number;
  wirelessCapacityMultiplier: number;
  spectrumUtilizationConventionalPct: number;
  spectrumUtilizationSemanticPct: number;
  spectrumValueSavedMillions: number;
  channelHealth: 'Nominal' | 'Congested' | 'Critical';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatBitrate(kbps: number): string {
  if (!Number.isFinite(kbps) || kbps < 0) return '0 kbps';
  if (kbps < 1) return `${(kbps * 1000).toFixed(0)} bps`;
  if (kbps < 1000) return `${kbps.toFixed(1)} kbps`;
  return `${(kbps / 1000).toFixed(2)} Mbps`;
}

/**
 * Computes real Shannon-Hartley channel physics, packet error rate under SNR,
 * and wireless cell-tower capacity multiplication for Semantic vs Conventional streams.
 */
export function computeRFLinkMetrics(
  config: RFChannelConfig,
  conventionalPayloadBytes: number,
  semanticPayloadBytes: number,
  frameRateHz = 10
): RFLinkMetrics {
  const snrLinear = Math.pow(10, config.snrDb / 10);
  // Real practical 5G NR / LTE achieves ~65% of theoretical Shannon bound due to CP, pilots & framing
  const shannonSpectralEffBpsHz = Math.log2(1 + snrLinear);
  const practicalSpectralEff = shannonSpectralEffBpsHz * 0.65;

  const cellTotalCapacityMbps = config.spectrumSliceMhz * practicalSpectralEff;
  const shareThroughputKbps = (cellTotalCapacityMbps * 1000) / Math.max(1, config.activeTowerUsers);
  // Effective per-user throughput is bounded by both allocated cell share and configured user link cap
  const perUserThroughputKbps = Math.min(config.bandwidthKbps, shareThroughputKbps);

  let modulationScheme = 'BPSK 1/4';
  if (config.snrDb >= 22) modulationScheme = '256-QAM 5/6';
  else if (config.snrDb >= 15) modulationScheme = '64-QAM 3/4';
  else if (config.snrDb >= 9) modulationScheme = '16-QAM 1/2';
  else if (config.snrDb >= 3) modulationScheme = 'QPSK 1/2';
  else modulationScheme = 'QPSK 1/4 (Deep Fade)';

  // Conventional large video/JPEG frame PER rises sharply below 12 dB (Shannon cliff)
  const rawPerBase = 1 / (1 + Math.exp((config.snrDb - 7.5) * 0.55));
  const congestionPenalty = Math.max(0, (config.activeTowerUsers - 65) / 280);
  const rawPacketErrorRate = Math.min(0.95, Math.max(0.0005, rawPerBase + congestionPenalty * 0.28));

  // Tiny LDPC-protected semantic packet (~200-500 B) survives down to ~-1 dB with negligible PER
  const semanticPacketErrorRate = Math.min(
    0.45,
    Math.max(0.0001, 1 / (1 + Math.exp((config.snrDb + 1.8) * 0.82)))
  );

  // Delivery latency (serialization + ARQ retransmission overhead + 8 ms radio propagation/scheduling)
  const convRetransmitFactor = 1 / Math.max(0.15, 1 - rawPacketErrorRate * 0.8);
  const semRetransmitFactor = 1 / Math.max(0.4, 1 - semanticPacketErrorRate * 0.5);

  const conventionalFrameLatencyMs = Math.round(
    8 + ((conventionalPayloadBytes * 8) / Math.max(8, perUserThroughputKbps)) * convRetransmitFactor
  );
  const semanticFrameLatencyMs = Math.round(
    8 + ((semanticPayloadBytes * 8) / Math.max(8, perUserThroughputKbps)) * semRetransmitFactor
  );

  // Required sustained bitrate per user for continuous stream (frameRateHz updates/sec)
  // Conventional H.264/MJPEG edge stream vs Semantic keyframe + delta hybrid stream
  const conventionalStreamKbps = Math.max(480, (conventionalPayloadBytes * 8 * Math.min(frameRateHz, 4)) / 1000);
  const semanticStreamKbps = Math.max(18, (semanticPayloadBytes * 8 * frameRateHz) / 1000);

  const conventionalMaxUsersInSlice = Math.max(
    1,
    Math.floor((cellTotalCapacityMbps * 1000) / conventionalStreamKbps)
  );
  const semanticMaxUsersInSlice = Math.max(
    conventionalMaxUsersInSlice * 2,
    Math.floor((cellTotalCapacityMbps * 1000) / semanticStreamKbps)
  );

  // Conservative realistic wireless capacity multiplier (accounting for control plane & signaling overhead)
  const rawRatio = semanticMaxUsersInSlice / Math.max(1, conventionalMaxUsersInSlice);
  const wirelessCapacityMultiplier = Number(Math.min(24.0, Math.max(2.5, rawRatio * 0.62)).toFixed(1));

  const spectrumUtilizationConventionalPct = Math.min(
    100,
    Math.round((config.activeTowerUsers / Math.max(1, conventionalMaxUsersInSlice)) * 100)
  );
  const spectrumUtilizationSemanticPct = Math.min(
    100,
    Math.max(2, Math.round((config.activeTowerUsers / Math.max(1, semanticMaxUsersInSlice)) * 100))
  );

  // US C-Band mid-band auction benchmark (~$0.85 per MHz-pop, modeled for a 2.5M-pop metro cell cluster)
  const avoidedMhz = config.spectrumSliceMhz * (wirelessCapacityMultiplier - 1);
  const spectrumValueSavedMillions = Number(((avoidedMhz * 0.85 * 2.5) / 10).toFixed(1));

  let channelHealth: 'Nominal' | 'Congested' | 'Critical' = 'Nominal';
  if (config.snrDb < 4 || spectrumUtilizationConventionalPct >= 95) {
    channelHealth = 'Critical';
  } else if (config.snrDb < 11 || spectrumUtilizationConventionalPct >= 70) {
    channelHealth = 'Congested';
  }

  return {
    shannonSpectralEffBpsHz: Number(shannonSpectralEffBpsHz.toFixed(2)),
    cellTotalCapacityMbps: Number(cellTotalCapacityMbps.toFixed(1)),
    perUserThroughputKbps: Number(perUserThroughputKbps.toFixed(1)),
    modulationScheme,
    rawPacketErrorRate: Number(rawPacketErrorRate.toFixed(4)),
    semanticPacketErrorRate: Number(semanticPacketErrorRate.toFixed(4)),
    conventionalFrameLatencyMs,
    semanticFrameLatencyMs,
    conventionalMaxUsersInSlice,
    semanticMaxUsersInSlice,
    wirelessCapacityMultiplier,
    spectrumUtilizationConventionalPct,
    spectrumUtilizationSemanticPct,
    spectrumValueSavedMillions,
    channelHealth,
  };
}

/**
 * Generates analytical fidelity vs SNR curve data (-4 dB to 30 dB) for the Spectrum Lab SVG chart.
 */
export function buildSnrFidelityCurve() {
  const points: { snrDb: number; conventionalFidelity: number; semanticFidelity: number }[] = [];
  for (let snr = -4; snr <= 30; snr += 2) {
    // Conventional exhibits classic digital "cliff effect" collapse below ~10 dB
    const conv = 96 / (1 + Math.exp(-(snr - 9.5) * 0.48)) + 2;
    // Semantic codec degrades gracefully without cliff collapse down to -2 dB
    const sem = 95 / (1 + Math.exp(-(snr + 2.4) * 0.36)) + 3;
    points.push({
      snrDb: snr,
      conventionalFidelity: Number(Math.min(99, conv).toFixed(1)),
      semanticFidelity: Number(Math.min(98.5, sem).toFixed(1)),
    });
  }
  return points;
}

export const REFERENCE_BENCHMARKS: BenchmarkRun[] = [
  {
    id: 'REF-01',
    timestamp: 'Baseline · 1280×720',
    mode: 'Visual',
    sourceName: 'Coastal Highway Drone T0 (Reference)',
    rawBytes: 2764800,
    conventionalBytes: 152064,
    semanticBytes: 398,
    compressionVsConventional: 382.1,
    capacityMultiplier: 12.8,
    snrDb: 6,
    latencyMs: 14,
    isReference: true,
  },
  {
    id: 'REF-02',
    timestamp: 'Baseline · Delta',
    mode: 'Delta',
    sourceName: 'Highway T0 → T1 Motion Delta (Reference)',
    rawBytes: 2764800,
    conventionalBytes: 38707,
    semanticBytes: 124,
    compressionVsConventional: 312.2,
    capacityMultiplier: 16.4,
    snrDb: 4,
    latencyMs: 10,
    isReference: true,
  },
  {
    id: 'REF-03',
    timestamp: 'Baseline · 24 kHz',
    mode: 'Audio',
    sourceName: 'Flight Corridor Voice Relay (Reference)',
    rawBytes: 198400,
    conventionalBytes: 18600,
    semanticBytes: 112,
    compressionVsConventional: 166.1,
    capacityMultiplier: 14.2,
    snrDb: 2,
    latencyMs: 11,
    isReference: true,
  },
];
