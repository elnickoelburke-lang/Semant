import React, { useState } from 'react';
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  Link2,
  Play,
  Power,
  RefreshCw,
  ShieldCheck,
  Unlink,
} from 'lucide-react';
import type {
  StrataBridgeMode,
  StrataBridgeStatus,
  StrataDispatchPolicy,
  StrataSelfTestResult,
} from '../lib/strataBridgeTypes';
import { formatBytes } from '../lib/rfPhysics';

interface StrataTransportPanelProps {
  status: StrataBridgeStatus | null;
  autoTransmit: boolean;
  onChangeAutoTransmit: (enabled: boolean) => void;
  adaptiveQuantSync: boolean;
  onChangeAdaptiveQuantSync: (enabled: boolean) => void;
  dispatchPolicy: StrataDispatchPolicy;
  onChangeDispatchPolicy: (policy: StrataDispatchPolicy) => void;
  onRefreshStatus: () => Promise<void>;
  onConnect: (options: {
    mode: StrataBridgeMode;
    strataUrl?: string;
    cid?: string;
    token?: string;
  }) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onTogglePath: (slot: 0 | 1 | 2) => Promise<void>;
  onRunSelfTest: () => Promise<StrataSelfTestResult | null>;
  busy: boolean;
  errorMsg: string | null;
}

export function StrataTransportPanel({
  status,
  autoTransmit,
  onChangeAutoTransmit,
  adaptiveQuantSync,
  onChangeAdaptiveQuantSync,
  dispatchPolicy,
  onChangeDispatchPolicy,
  onRefreshStatus,
  onConnect,
  onDisconnect,
  onTogglePath,
  onRunSelfTest,
  busy,
  errorMsg,
}: StrataTransportPanelProps) {
  const [targetMode, setTargetMode] = useState<StrataBridgeMode>(status?.mode ?? 'local');
  const [strataUrl, setStrataUrl] = useState<string>(status?.strataUrl || '');
  const [joinCid, setJoinCid] = useState<string>('');
  const [joinToken, setJoinToken] = useState<string>('');
  const [selfTestResult, setSelfTestResult] = useState<StrataSelfTestResult | null>(null);

  const handleConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onConnect({
      mode: targetMode,
      strataUrl: targetMode === 'remote' ? strataUrl : undefined,
      cid: targetMode === 'remote' && joinCid.trim() ? joinCid.trim() : undefined,
      token: targetMode === 'remote' && joinToken.trim() ? joinToken.trim() : undefined,
    });
  };

  const handleRunTest = async () => {
    const res = await onRunSelfTest();
    if (res) setSelfTestResult(res);
  };

  const modeTone =
    status?.operationalMode === 'normal'
      ? 'text-teal-700'
      : status?.operationalMode === 'congested'
        ? 'text-amber-700'
        : 'text-rose-700';

  return (
    <div className="space-y-6">
      {/* Connection & Policy Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-7 bg-white border border-slate-200 rounded-md p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Strata Multipath Transport Bridge
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Wraps SemantLink v2 binary frames (SL / SD / SA) inside Strata&apos;s 36-byte STRA wire
                header with IEEE CRC-32, MIRROR_DUP failover, and systematic XOR-FEC.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onRefreshStatus}
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${busy ? 'animate-spin' : ''}`} />
                Refresh
              </button>
              {status?.connected && (
                <button
                  type="button"
                  onClick={onDisconnect}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded transition-colors disabled:opacity-50"
                >
                  <Unlink className="w-3.5 h-3.5" />
                  Disconnect
                </button>
              )}
            </div>
          </div>

          <form onSubmit={handleConnectSubmit} className="space-y-4">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setTargetMode('local')}
                className={`p-3 text-left border rounded transition-colors ${
                  targetMode === 'local'
                    ? 'border-sky-700 bg-sky-50/60'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-semibold text-slate-900">
                  Local STRA Wire Concentrator
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Built-in 36B STRA receiver + 3 path slots (instant test, zero external setup)
                </div>
              </button>
              <button
                type="button"
                onClick={() => setTargetMode('remote')}
                className={`p-3 text-left border rounded transition-colors ${
                  targetMode === 'remote'
                    ? 'border-sky-700 bg-sky-50/60'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-semibold text-slate-900">
                  Live Remote Strata Server
                </div>
                <div className="text-[11px] text-slate-500 mt-0.5">
                  Connect to your running Strata concentrator URL over HTTP binary ingest + SHA-256 verify
                </div>
              </button>
            </div>

            {targetMode === 'remote' && (
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    Strata Concentrator Base URL
                  </label>
                  <input
                    type="url"
                    required
                    value={strataUrl}
                    onChange={(e) => setStrataUrl(e.target.value)}
                    placeholder="https://your-strata-app.run.app or http://127.0.0.1:3000"
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Existing 64-bit CID (optional)
                    </label>
                    <input
                      type="text"
                      value={joinCid}
                      onChange={(e) => setJoinCid(e.target.value)}
                      placeholder="Leave blank to bind new CID"
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Session Bearer Token (optional)
                    </label>
                    <input
                      type="password"
                      value={joinToken}
                      onChange={(e) => setJoinToken(e.target.value)}
                      placeholder="Required only when joining CID"
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded focus:outline-none focus:border-sky-700 focus:bg-white"
                    />
                  </div>
                </div>
              </div>
            )}

            {errorMsg && (
              <div className="flex items-start gap-2 p-3 text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{errorMsg}</span>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <div className="text-xs font-mono text-slate-500">
                {status?.connected && status.cid ? (
                  <>
                    CID <span className="text-slate-900 font-semibold">{status.cid}</span> ·{' '}
                    {status.mode === 'remote' ? status.strataUrl : 'Local Concentrator'}
                  </>
                ) : (
                  'Not bound to a Strata session'
                )}
              </div>
              <button
                type="submit"
                disabled={busy}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-sky-700 hover:bg-sky-800 rounded transition-colors disabled:opacity-50"
              >
                <Link2 className="w-3.5 h-3.5" />
                {targetMode === 'remote'
                  ? joinCid.trim()
                    ? 'Join Remote Strata CID'
                    : 'Bind Remote Strata Session'
                  : 'Bind Local STRA Session'}
              </button>
            </div>
          </form>
        </section>

        {/* Live Coupling Controls & Brain Hint */}
        <section className="lg:col-span-5 bg-white border border-slate-200 rounded-md p-5 flex flex-col justify-between space-y-4">
          <div className="space-y-4">
            <div className="border-b border-slate-100 pb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Codec ↔ Transport Coupling</h3>
              <span className={`text-xs font-mono font-semibold uppercase ${modeTone}`}>
                {status?.operationalMode ?? 'disconnected'}
              </span>
            </div>

            <div className="space-y-3">
              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div>
                  <div className="text-xs font-medium text-slate-900">
                    Auto-Transmit Encoded Frames via Strata
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Every Visual (SL), Delta (SD), and Audio (SA) encode dispatches live STRA frames
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={autoTransmit}
                  onChange={(e) => onChangeAutoTransmit(e.target.checked)}
                  className="mt-1 h-4 w-4 accent-sky-700"
                />
              </label>

              <label className="flex items-start justify-between gap-3 cursor-pointer">
                <div>
                  <div className="text-xs font-medium text-slate-900">
                    Adaptive Quantization from Strata Brain
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Automatically drops coordinate precision to{' '}
                    <span className="font-mono text-slate-700">
                      {status?.recommendedQuantizationBits ?? 12}-bit
                    </span>{' '}
                    when paths degrade
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={adaptiveQuantSync}
                  onChange={(e) => onChangeAdaptiveQuantSync(e.target.checked)}
                  className="mt-1 h-4 w-4 accent-sky-700"
                />
              </label>

              <div className="pt-1">
                <div className="text-xs font-medium text-slate-700 mb-1.5">
                  Strata Multipath Redundancy Mode
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onChangeDispatchPolicy('mirror')}
                    className={`px-3 py-2 text-xs font-medium border rounded text-left transition-colors ${
                      dispatchPolicy === 'mirror'
                        ? 'border-sky-700 bg-sky-50 text-sky-900'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-semibold">MIRROR_DUP (0 ms)</div>
                    <div className="text-[11px] opacity-80">Duplicate across 2 paths</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onChangeDispatchPolicy('fec')}
                    className={`px-3 py-2 text-xs font-medium border rounded text-left transition-colors ${
                      dispatchPolicy === 'fec'
                        ? 'border-sky-700 bg-sky-50 text-sky-900'
                        : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-semibold">XOR-FEC (k=2+1)</div>
                    <div className="text-[11px] opacity-80">Stripe shards + parity</div>
                  </button>
                </div>
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-3">
            <div className="text-[11px] font-mono text-slate-500">
              {status?.activePathCount ?? 0}/3 paths · {status?.totals.semanticFramesSent ?? 0} frames sent
            </div>
            <button
              type="button"
              onClick={handleRunTest}
              disabled={busy || !status?.connected}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded transition-colors disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              Run 3-Frame E2E Self-Test
            </button>
          </div>
        </section>
      </div>

      {/* 3-Path Subflow Matrix with Live Fault Injection */}
      <section className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">
              Bonded Subflow Paths (Interactive Fault Injection)
            </h3>
            <p className="text-xs text-slate-500">
              Sever individual paths below to verify automatic Strata failover and adaptive coordinate
              quantization in real time.
            </p>
          </div>
          <div className="text-xs font-mono text-slate-500 tabular-nums">
            Total STRA Wire: {formatBytes(status?.totals.wireBytesSent ?? 0)} · Deduped:{' '}
            {status?.totals.duplicatesDeduped ?? 0} · FEC Recovered: {status?.totals.fecRecovered ?? 0}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {(status?.paths ?? []).map((p) => {
            const online = p.connected && !p.severed;
            return (
              <div
                key={p.slot}
                className={`border rounded-md p-4 flex flex-col justify-between gap-3 ${
                  online ? 'border-slate-200 bg-white' : 'border-rose-200 bg-rose-50/40'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-slate-900">{p.label}</div>
                    <div className="text-[11px] text-slate-500">{p.transport}</div>
                  </div>
                  <span
                    className={`text-[11px] font-mono font-semibold uppercase ${
                      online ? 'text-teal-700' : 'text-rose-700'
                    }`}
                  >
                    {p.severed ? 'SEVERED' : p.connected ? 'ONLINE' : 'OFFLINE'}
                  </span>
                </div>

                <div className="grid grid-cols-3 gap-2 text-xs font-mono tabular-nums pt-1 border-t border-slate-100">
                  <div>
                    <div className="text-[10px] text-slate-400">RTT</div>
                    <div className="text-slate-900">
                      {online && p.rttMs !== null ? `${p.rttMs} ms` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">FRAMES</div>
                    <div className="text-slate-900">{p.framesSent}</div>
                  </div>
                  <div>
                    <div className="text-[10px] text-slate-400">WIRE</div>
                    <div className="text-slate-900">{formatBytes(p.bytesSent)}</div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onTogglePath(p.slot)}
                  disabled={busy || !status?.connected}
                  className={`w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium border rounded transition-colors disabled:opacity-50 ${
                    p.severed
                      ? 'border-teal-600 text-teal-800 bg-teal-50 hover:bg-teal-100'
                      : 'border-slate-200 text-slate-700 bg-slate-50 hover:bg-rose-50 hover:border-rose-300 hover:text-rose-800'
                  }`}
                >
                  <Power className="w-3.5 h-3.5" />
                  {p.severed ? 'Restore Path' : 'Sever Path'}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {/* Self-Test Verification Banner */}
      {selfTestResult && (
        <section className="bg-white border border-slate-200 rounded-md p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <ShieldCheck
                className={`w-4 h-4 ${selfTestResult.ok ? 'text-teal-700' : 'text-rose-700'}`}
              />
              <h3 className="text-sm font-semibold text-slate-900">
                Strata ↔ SemantLink E2E Verification ({selfTestResult.mode.toUpperCase()})
              </h3>
            </div>
            <span
              className={`text-xs font-mono font-semibold ${
                selfTestResult.ok ? 'text-teal-700' : 'text-rose-700'
              }`}
            >
              {selfTestResult.ok ? 'ALL 3 CHECKS PASSED' : 'ISSUES DETECTED'}
            </span>
          </div>
          <div className="divide-y divide-slate-100 border border-slate-100 rounded">
            {selfTestResult.checks.map((chk) => (
              <div key={chk.id} className="p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  {chk.passed ? (
                    <CheckCircle2 className="w-4 h-4 text-teal-700 shrink-0" />
                  ) : (
                    <AlertCircle className="w-4 h-4 text-rose-700 shrink-0" />
                  )}
                  <div>
                    <div className="font-medium text-slate-900">{chk.name}</div>
                    <div className="text-[11px] font-mono text-slate-500">{chk.detail}</div>
                  </div>
                </div>
                <span className="font-mono text-slate-500 tabular-nums">{chk.durationMs} ms</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Bonded Frame Wire Ledger */}
      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Activity className="w-4 h-4 text-sky-700" />
            <h3 className="text-sm font-semibold text-slate-900">Live Bonded Frame Ledger</h3>
          </div>
          <span className="text-xs font-mono text-slate-500">
            36-byte STRA v1 + IEEE CRC-32
          </span>
        </div>

        {!status || status.recentFrames.length === 0 ? (
          <div className="p-8 text-center text-xs text-slate-500">
            No semantic frames dispatched over Strata yet. Click <strong>Run 3-Frame E2E Self-Test</strong>{' '}
            above or run any encode in Visual / Audio Codec with Auto-Transmit enabled.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 border-b border-slate-200 text-[11px] font-mono text-slate-500 uppercase">
                <tr>
                  <th className="px-4 py-2.5">Frame</th>
                  <th className="px-4 py-2.5">Mode</th>
                  <th className="px-4 py-2.5">Payload → STRA</th>
                  <th className="px-4 py-2.5">Paths</th>
                  <th className="px-4 py-2.5">Integrity &amp; Recovery</th>
                  <th className="px-4 py-2.5 text-right">RTT / Decode</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono">
                {status.recentFrames.map((f) => (
                  <tr key={f.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span className="font-semibold text-slate-900">{f.magic}</span>{' '}
                      <span className="text-slate-400">#{f.streamSeq}</span>
                    </td>
                    <td className="px-4 py-2.5 uppercase text-slate-700">{f.policy}</td>
                    <td className="px-4 py-2.5 tabular-nums text-slate-900 whitespace-nowrap">
                      {f.semanticPayloadBytes} B → {f.strataTotalWireBytes} B ({f.framesEmitted}×)
                    </td>
                    <td className="px-4 py-2.5 text-slate-700 whitespace-nowrap">
                      {f.pathsUsed.map((s) => `P${s}`).join(' + ')}
                      {f.droppedPathSimulated !== null && (
                        <span className="text-amber-700"> (P{f.droppedPathSimulated} drop)</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-sans text-slate-700">
                      <span className="text-teal-700 font-medium">CRC-32 OK</span>
                      {f.fecRecovered && <span className="text-sky-700 font-medium"> · XOR-FEC</span>}
                      {f.deduped && <span className="text-slate-500"> · Deduped</span>}
                      {f.remoteSha256Verified === true && (
                        <span className="text-teal-700 font-medium"> · Remote SHA-256</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums text-slate-600 whitespace-nowrap">
                      {f.roundTripMs} ms / {f.decodeMs.toFixed(2)} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
