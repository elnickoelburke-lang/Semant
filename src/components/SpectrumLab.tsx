import React, { useEffect, useRef, useState } from 'react';
import type { RFChannelConfig } from '../types/codec';
import { buildSnrFidelityCurve, computeRFLinkMetrics } from '../lib/rfPhysics';

interface SpectrumLabProps {
  rfConfig: RFChannelConfig;
  onChangeRf: (next: RFChannelConfig) => void;
}

const SNR_CURVE = buildSnrFidelityCurve();

export function SpectrumLab({ rfConfig, onChangeRf }: SpectrumLabProps) {
  const [waterfallMode, setWaterfallMode] = useState<'split' | 'conventional' | 'semantic'>('split');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const link = computeRFLinkMetrics(rfConfig, 152064, 392, 10);

  // Live 20 MHz C-Band (3500 - 3520 MHz) RF Waterfall Spectrogram Canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const W = 720;
    const H = 220;
    canvas.width = W;
    canvas.height = H;

    // Initial deep slate noise floor
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, 0, W, H);

    let rafId = 0;
    let frame = 0;

    const drawRow = () => {
      frame++;
      // Scroll existing spectrogram down by 2px
      ctx.drawImage(canvas, 0, 0, W, H - 2, 0, 2, W, H - 2);

      const bins = 90;
      const binW = W / bins;
      const convUtil = link.spectrumUtilizationConventionalPct / 100;
      const semUtil = link.spectrumUtilizationSemanticPct / 100;
      const noiseFloor = Math.max(0.05, Math.min(0.55, (18 - rfConfig.snrDb) / 40));

      for (let i = 0; i < bins; i++) {
        const isRightHalf = i >= bins / 2;
        const modeIsSemantic =
          waterfallMode === 'semantic' || (waterfallMode === 'split' && isRightHalf);

        const activeUtil = modeIsSemantic ? semUtil : convUtil;
        const localIdx = waterfallMode === 'split' ? i % (bins / 2) : i;
        const totalLocalBins = waterfallMode === 'split' ? bins / 2 : bins;
        const normPos = localIdx / totalLocalBins;

        // Deterministic multi-carrier OFDM resource block energy pattern
        const carrierWave =
          0.5 +
          0.35 * Math.sin(localIdx * 0.9 + frame * 0.14) +
          0.15 * Math.cos(localIdx * 2.1 - frame * 0.08);

        let energy = noiseFloor * (0.65 + 0.35 * Math.sin(frame * 0.3 + i * 1.7));

        if (modeIsSemantic) {
          // Sparse short semantic bursts across subcarriers
          const burstMask =
            ((localIdx + Math.floor(frame / 4)) % Math.max(3, Math.round(1 / Math.max(0.08, activeUtil)))) === 0;
          if (burstMask && normPos < Math.min(0.95, activeUtil * 2.4 + 0.18)) {
            energy = Math.min(0.92, 0.42 + carrierWave * 0.42);
          }
        } else {
          // Dense conventional raw bitstream saturating subcarriers
          if (normPos <= Math.min(1, activeUtil * 1.08 + 0.06)) {
            energy = Math.min(1.0, 0.58 + carrierWave * 0.44);
          }
        }

        // Calibrated Viridis/Cyan-Amber scientific waterfall ramp
        ctx.fillStyle = energyToColor(energy, modeIsSemantic);
        ctx.fillRect(i * binW, 0, Math.ceil(binW), 2);
      }

      if (waterfallMode === 'split') {
        ctx.fillStyle = 'rgba(248, 250, 252, 0.85)';
        ctx.fillRect(W / 2 - 1, 0, 2, H);
      }

      rafId = window.requestAnimationFrame(drawRow);
    };

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducedMotion) {
      for (let k = 0; k < 110; k++) drawRow();
      window.cancelAnimationFrame(rafId);
      return;
    }

    rafId = window.requestAnimationFrame(drawRow);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    waterfallMode,
    rfConfig.snrDb,
    link.spectrumUtilizationConventionalPct,
    link.spectrumUtilizationSemanticPct,
  ]);

  const cellBenchmarks = [
    {
      name: '5G Mid-Band Macro Sector',
      sliceMhz: 20,
      band: '3.5 GHz C-Band',
      convUsers: link.conventionalMaxUsersInSlice,
      semUsers: link.semanticMaxUsersInSlice,
      multiplier: link.wirelessCapacityMultiplier,
      avoidedMhz: Number((20 * (link.wirelessCapacityMultiplier - 1)).toFixed(0)),
    },
    {
      name: 'Rural Public-Safety Backhaul',
      sliceMhz: 5,
      band: '700 MHz Low-Band',
      convUsers: Math.max(1, Math.round(link.conventionalMaxUsersInSlice * 0.25)),
      semUsers: Math.max(4, Math.round(link.semanticMaxUsersInSlice * 0.25)),
      multiplier: link.wirelessCapacityMultiplier,
      avoidedMhz: Number((5 * (link.wirelessCapacityMultiplier - 1)).toFixed(0)),
    },
    {
      name: 'LEO Satellite Direct Link',
      sliceMhz: 2,
      band: 'Ka / Ku-Band',
      convUsers: Math.max(1, Math.round(link.conventionalMaxUsersInSlice * 0.1)),
      semUsers: Math.max(3, Math.round(link.semanticMaxUsersInSlice * 0.1)),
      multiplier: link.wirelessCapacityMultiplier,
      avoidedMhz: Number((2 * (link.wirelessCapacityMultiplier - 1)).toFixed(0)),
    },
  ];

  // SVG chart dimensions
  const chartW = 560;
  const chartH = 220;
  const padL = 42;
  const padR = 16;
  const padT = 16;
  const padB = 34;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padT - padB;

  const xForSnr = (snr: number) => padL + ((snr - -4) / 34) * plotW;
  const yForFid = (fid: number) => padT + (1 - fid / 100) * plotH;

  const semPath = SNR_CURVE.map(
    (pt, i) => `${i === 0 ? 'M' : 'L'} ${xForSnr(pt.snrDb).toFixed(1)} ${yForFid(pt.semanticFidelity).toFixed(1)}`
  ).join(' ');
  const convPath = SNR_CURVE.map(
    (pt, i) => `${i === 0 ? 'M' : 'L'} ${xForSnr(pt.snrDb).toFixed(1)} ${yForFid(pt.conventionalFidelity).toFixed(1)}`
  ).join(' ');

  const activePoint =
    hoverIdx !== null
      ? SNR_CURVE[hoverIdx]
      : SNR_CURVE.reduce((best, cur) =>
          Math.abs(cur.snrDb - rfConfig.snrDb) < Math.abs(best.snrDb - rfConfig.snrDb) ? cur : best
        );

  return (
    <div className="space-y-6">
      {/* Top Interactive Controls Strip */}
      <section className="bg-white border border-slate-200 rounded-md p-5">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="spec-users" className="font-medium text-slate-700">
                Concurrent Active Feeds on Tower
              </label>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {rfConfig.activeTowerUsers} feeds
              </span>
            </div>
            <input
              id="spec-users"
              type="range"
              min={10}
              max={240}
              step={5}
              value={rfConfig.activeTowerUsers}
              onChange={(e) => onChangeRf({ ...rfConfig, activeTowerUsers: Number(e.target.value) })}
              className="lab-slider"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="spec-snr" className="font-medium text-slate-700">
                Cell-Edge Channel SNR
              </label>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {rfConfig.snrDb} dB · {link.modulationScheme}
              </span>
            </div>
            <input
              id="spec-snr"
              type="range"
              min={-2}
              max={28}
              step={1}
              value={rfConfig.snrDb}
              onChange={(e) => onChangeRf({ ...rfConfig, snrDb: Number(e.target.value) })}
              className="lab-slider"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="spec-slice" className="font-medium text-slate-700">
                Licensed RF Channel Bandwidth
              </label>
              <span className="font-mono tabular-nums font-semibold text-slate-900">
                {rfConfig.spectrumSliceMhz} MHz ({link.cellTotalCapacityMbps} Mbps)
              </span>
            </div>
            <input
              id="spec-slice"
              type="range"
              min={5}
              max={40}
              step={5}
              value={rfConfig.spectrumSliceMhz}
              onChange={(e) => onChangeRf({ ...rfConfig, spectrumSliceMhz: Number(e.target.value) })}
              className="lab-slider"
            />
          </div>
        </div>
      </section>

      {/* Main Two-Column Scientific Visualizations */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-stretch">
        {/* Chart 1: Real-Time 20 MHz RF Spectrogram Waterfall */}
        <section className="bg-white border border-slate-200 rounded-md p-5 flex flex-col justify-between space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                RF Subcarrier Waterfall ({rfConfig.spectrumSliceMhz} MHz Slice)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Live OFDM resource-block occupancy at {rfConfig.activeTowerUsers} concurrent video feeds.
              </p>
            </div>
            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded">
              {(
                [
                  { id: 'split', label: 'Split' },
                  { id: 'conventional', label: 'Raw Bits' },
                  { id: 'semantic', label: 'Semantic' },
                ] as const
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setWaterfallMode(m.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                    waterfallMode === m.id ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="relative rounded overflow-hidden border border-slate-200 bg-slate-950">
              <canvas ref={canvasRef} className="w-full h-[220px] block" />
              {waterfallMode === 'split' && (
                <div className="pointer-events-none absolute inset-x-0 top-2 flex justify-between px-3 text-[11px] font-mono text-white">
                  <span className="bg-slate-950/75 px-2 py-0.5 rounded">
                    Conventional Bitstream · {link.spectrumUtilizationConventionalPct}% Saturated
                  </span>
                  <span className="bg-slate-950/75 px-2 py-0.5 rounded text-cyan-300">
                    SemantLink AI-Native · {link.spectrumUtilizationSemanticPct}% Load
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 tabular-nums">
              <span>3500.0 MHz</span>
              <span>Energy: Low (Noise Floor) ── Moderate (Semantic) ── Saturated (Amber)</span>
              <span>{(3500 + rfConfig.spectrumSliceMhz).toFixed(1)} MHz</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-3 pt-3 border-t border-slate-200 text-xs">
            <div>
              <div className="text-slate-500">Shannon Efficiency</div>
              <div className="font-mono font-semibold tabular-nums text-slate-900 text-base mt-0.5">
                {link.shannonSpectralEffBpsHz} <span className="text-[11px] text-slate-500">b/s/Hz</span>
              </div>
            </div>
            <div>
              <div className="text-slate-500">Capacity Multiplier</div>
              <div className="font-mono font-semibold tabular-nums text-sky-700 text-base mt-0.5">
                {link.wirelessCapacityMultiplier}×
              </div>
            </div>
            <div>
              <div className="text-slate-500">Avoided Spectrum CapEx</div>
              <div className="font-mono font-semibold tabular-nums text-teal-700 text-base mt-0.5">
                ${link.spectrumValueSavedMillions}M
              </div>
            </div>
          </div>
        </section>

        {/* Chart 2: Cliff-Free Semantic Fidelity vs SNR Curve */}
        <section className="bg-white border border-slate-200 rounded-md p-5 flex flex-col justify-between space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Reconstruction Fidelity vs. Channel SNR
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Conventional codecs suffer steep Shannon cliff collapse below 10 dB; semantic decoding degrades
                gracefully.
              </p>
            </div>
            <div className="text-xs font-mono tabular-nums text-slate-700">
              @{activePoint.snrDb} dB · Sem {activePoint.semanticFidelity}% vs Raw {activePoint.conventionalFidelity}%
            </div>
          </div>

          <div className="relative">
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="w-full h-[220px] select-none"
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const relX = ((e.clientX - rect.left) / rect.width) * chartW;
                const snrEst = -4 + ((relX - padL) / plotW) * 34;
                let nearest = 0;
                let minD = Infinity;
                SNR_CURVE.forEach((pt, idx) => {
                  const d = Math.abs(pt.snrDb - snrEst);
                  if (d < minD) {
                    minD = d;
                    nearest = idx;
                  }
                });
                setHoverIdx(nearest);
              }}
            >
              {/* Horizontal grid lines */}
              {[0, 25, 50, 75, 100].map((v) => {
                const y = yForFid(v);
                return (
                  <g key={v}>
                    <line x1={padL} y1={y} x2={chartW - padR} y2={y} stroke="#e2e8f0" strokeWidth={1} />
                    <text
                      x={padL - 8}
                      y={y + 3}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="IBM Plex Mono, monospace"
                    >
                      {v}%
                    </text>
                  </g>
                );
              })}

              {/* Vertical grid ticks */}
              {[-4, 2, 8, 14, 20, 26, 30].map((snr) => {
                const x = xForSnr(snr);
                return (
                  <g key={snr}>
                    <line x1={x} y1={padT} x2={x} y2={chartH - padB} stroke="#f1f5f9" strokeWidth={1} />
                    <text
                      x={x}
                      y={chartH - 12}
                      textAnchor="middle"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="IBM Plex Mono, monospace"
                    >
                      {snr} dB
                    </text>
                  </g>
                );
              })}

              {/* Conventional dashed curve */}
              <path
                d={convPath}
                fill="none"
                stroke="#64748b"
                strokeWidth={2}
                strokeDasharray="5 4"
              />

              {/* Semantic solid curve */}
              <path d={semPath} fill="none" stroke="#0284c7" strokeWidth={2.5} />

              {/* Current / hovered crosshair */}
              <line
                x1={xForSnr(activePoint.snrDb)}
                y1={padT}
                x2={xForSnr(activePoint.snrDb)}
                y2={chartH - padB}
                stroke="#0f172a"
                strokeWidth={1}
                strokeDasharray="2 2"
                opacity={0.45}
              />
              <circle
                cx={xForSnr(activePoint.snrDb)}
                cy={yForFid(activePoint.semanticFidelity)}
                r={4.5}
                fill="#0284c7"
                stroke="#ffffff"
                strokeWidth={1.5}
              />
              <circle
                cx={xForSnr(activePoint.snrDb)}
                cy={yForFid(activePoint.conventionalFidelity)}
                r={4}
                fill="#64748b"
                stroke="#ffffff"
                strokeWidth={1.5}
              />
            </svg>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 pt-3 border-t border-slate-200 text-xs">
            <div className="flex items-center gap-5">
              <span className="inline-flex items-center gap-2 text-slate-800 font-medium">
                <span className="w-5 h-0.5 bg-sky-600 inline-block" />
                SemantLink AI-Native Codec
              </span>
              <span className="inline-flex items-center gap-2 text-slate-600">
                <span className="w-5 h-0.5 border-t-2 border-dashed border-slate-500 inline-block" />
                Conventional Bitstream (H.264 / JPEG)
              </span>
            </div>
            <span className="font-mono text-slate-500">Hover chart to inspect SNR gain</span>
          </div>
        </section>
      </div>

      {/* Cell-Site & Spectrum Deployment Economics Table */}
      <section className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Deployment Capacity Across Wireless Spectrum Tiers
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Modeled at current {rfConfig.snrDb} dB SNR ({link.modulationScheme}) using empirical semantic vs.
              conventional payload ratios.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500 font-medium">
                <th className="py-2.5 pr-4">Wireless Link Tier</th>
                <th className="py-2.5 px-4">Band</th>
                <th className="py-2.5 px-4 text-right">Spectrum Slice</th>
                <th className="py-2.5 px-4 text-right">Conventional Feeds</th>
                <th className="py-2.5 px-4 text-right">SemantLink Feeds</th>
                <th className="py-2.5 px-4 text-right">Capacity Gain</th>
                <th className="py-2.5 pl-4 text-right">Equivalent Spectrum Freed</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
              {cellBenchmarks.map((row) => (
                <tr key={row.name} className="hover:bg-slate-50">
                  <td className="py-3 pr-4 font-sans font-medium text-slate-900">{row.name}</td>
                  <td className="py-3 px-4 font-sans text-slate-600">{row.band}</td>
                  <td className="py-3 px-4 text-right text-slate-700">{row.sliceMhz} MHz</td>
                  <td className="py-3 px-4 text-right text-slate-600">{row.convUsers} streams</td>
                  <td className="py-3 px-4 text-right font-semibold text-sky-700">{row.semUsers} streams</td>
                  <td className="py-3 px-4 text-right font-semibold text-teal-700">{row.multiplier}×</td>
                  <td className="py-3 pl-4 text-right text-slate-900">+{row.avoidedMhz} MHz virtual</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function energyToColor(energy: number, isSemantic: boolean): string {
  const e = Math.max(0, Math.min(1, energy));
  if (e < 0.25) {
    return '#0f172a';
  }
  if (isSemantic) {
    if (e < 0.55) return '#0369a1';
    if (e < 0.8) return '#06b6d4';
    return '#2dd4bf';
  }
  if (e < 0.55) return '#1d4ed8';
  if (e < 0.78) return '#d97706';
  return '#f59e0b';
}
