import React, { useState } from 'react';
import { Download, Trash2 } from 'lucide-react';
import type { BenchmarkRun } from '../types/codec';
import { formatBytes } from '../lib/rfPhysics';

interface BenchmarkLogProps {
  runs: BenchmarkRun[];
  onClearCustom: () => void;
}

export function BenchmarkLog({ runs, onClearCustom }: BenchmarkLogProps) {
  const [filter, setFilter] = useState<'All' | 'Visual' | 'Delta' | 'Audio'>('All');

  const filtered = filter === 'All' ? runs : runs.filter((r) => r.mode === filter);
  const customCount = runs.filter((r) => !r.isReference).length;

  const avgMultiplier =
    filtered.length > 0
      ? (filtered.reduce((acc, r) => acc + r.capacityMultiplier, 0) / filtered.length).toFixed(1)
      : '0.0';

  const avgCompression =
    filtered.length > 0
      ? Math.round(
          filtered.reduce((acc, r) => acc + r.compressionVsConventional, 0) / filtered.length
        )
      : 0;

  const handleExportCsv = () => {
    const header = [
      'ID',
      'Timestamp',
      'Mode',
      'Source',
      'RawBytes',
      'ConventionalBytes',
      'SemanticBytes',
      'CompressionVsConventional',
      'CapacityMultiplier',
      'SnrDb',
      'LatencyMs',
    ].join(',');
    const rows = filtered.map((r) =>
      [
        r.id,
        `"${r.timestamp}"`,
        r.mode,
        `"${r.sourceName.replace(/"/g, '""')}"`,
        r.rawBytes,
        r.conventionalBytes,
        r.semanticBytes,
        r.compressionVsConventional,
        r.capacityMultiplier,
        r.snrDb,
        r.latencyMs,
      ].join(',')
    );
    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'semantlink-benchmarks.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportJson = () => {
    const blob = new Blob([JSON.stringify(filtered, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'semantlink-benchmarks.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-4 px-5 py-4 border-b border-slate-200 bg-slate-50/70">
        <div className="flex flex-wrap items-center gap-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Empirical Transmission Log</h2>
            <div className="text-xs font-mono text-slate-500 mt-0.5 tabular-nums">
              {filtered.length} runs · Mean gain {avgMultiplier}× · Mean reduction {avgCompression}× vs conventional
            </div>
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded">
            {(['All', 'Visual', 'Delta', 'Audio'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  filter === tab ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportCsv}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50 whitespace-nowrap"
          >
            <Download className="w-3.5 h-3.5" />
            Export JSON
          </button>
          {customCount > 0 && (
            <button
              type="button"
              onClick={onClearCustom}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-rose-700 bg-white border border-rose-200 rounded hover:bg-rose-50 whitespace-nowrap"
            >
              <Trash2 className="w-3.5 h-3.5" />
              Clear Recorded ({customCount})
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-slate-200 text-slate-500 font-medium bg-white">
              <th className="py-3 pl-5 pr-3">Run ID</th>
              <th className="py-3 px-3">Mode</th>
              <th className="py-3 px-3">Source Feed</th>
              <th className="py-3 px-3 text-right">Raw Size</th>
              <th className="py-3 px-3 text-right">Conventional</th>
              <th className="py-3 px-3 text-right">SemantLink</th>
              <th className="py-3 px-3 text-right">Reduction</th>
              <th className="py-3 px-3 text-right">Capacity Gain</th>
              <th className="py-3 pl-3 pr-5 text-right">SNR / Latency</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 font-mono tabular-nums">
            {filtered.map((run) => (
              <tr key={run.id} className="hover:bg-slate-50">
                <td className="py-3 pl-5 pr-3 text-slate-700">
                  <div>{run.id}</div>
                  <div className="text-[11px] font-sans text-slate-400">{run.timestamp}</div>
                </td>
                <td className="py-3 px-3 font-sans font-medium text-slate-800">{run.mode}</td>
                <td className="py-3 px-3 font-sans text-slate-900">{run.sourceName}</td>
                <td className="py-3 px-3 text-right text-slate-500">{formatBytes(run.rawBytes)}</td>
                <td className="py-3 px-3 text-right text-slate-700">{formatBytes(run.conventionalBytes)}</td>
                <td className="py-3 px-3 text-right font-semibold text-sky-700">
                  {formatBytes(run.semanticBytes)}
                </td>
                <td className="py-3 px-3 text-right text-slate-900">
                  {run.compressionVsConventional}×
                </td>
                <td className="py-3 px-3 text-right font-semibold text-teal-700">
                  {run.capacityMultiplier}×
                </td>
                <td className="py-3 pl-3 pr-5 text-right text-slate-600">
                  {run.snrDb} dB · {run.latencyMs} ms
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
