/**
 * Pure Receiver-Side Deterministic Scene Reconstructor.
 *
 * Generates crisp vector SVG strictly from decoded binary `SceneState`.
 * Zero out-of-band SVG strings are ever transmitted on the wire.
 */

import { clamp } from './bitstream.ts';
import type { SceneState, SemanticEntityV2 } from './types.ts';

export interface RenderOptions {
  width?: number;
  height?: number;
  showLabels?: boolean;
  showMotionVectors?: boolean;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderEntityShape(e: SemanticEntityV2, x: number, y: number, w: number, h: number): string {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const pri = escapeXml(e.primaryColor);
  const sec = escapeXml(e.secondaryColor);
  const rot = clamp(e.headingDeg, -360, 360).toFixed(1);

  if (e.category === 'person') {
    const rHead = Math.max(3, Math.min(w, h) * 0.24);
    return `<g transform="rotate(${rot} ${cx.toFixed(1)} ${cy.toFixed(1)})">
      <ellipse cx="${cx.toFixed(1)}" cy="${(y + h * 0.65).toFixed(1)}" rx="${(w * 0.42).toFixed(
      1
    )}" ry="${(h * 0.34).toFixed(1)}" fill="${pri}" stroke="${sec}" stroke-width="1.5" />
      <circle cx="${cx.toFixed(1)}" cy="${(y + h * 0.24).toFixed(1)}" r="${rHead.toFixed(
      1
    )}" fill="${sec}" stroke="${pri}" stroke-width="1.5" />
    </g>`;
  }

  if (e.category === 'vehicle') {
    const rx = Math.max(3, Math.min(w, h) * 0.18);
    const cabinW = w * 0.56;
    const cabinH = h * 0.52;
    return `<g transform="rotate(${rot} ${cx.toFixed(1)} ${cy.toFixed(1)})">
      <rect x="${(x + 2).toFixed(1)}" y="${(y + 3).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(
      1
    )}" rx="${rx.toFixed(1)}" fill="#020617" opacity="0.28" />
      <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(
      1
    )}" rx="${rx.toFixed(1)}" fill="${pri}" stroke="${sec}" stroke-width="1.8" />
      <rect x="${(cx - cabinW / 2).toFixed(1)}" y="${(cy - cabinH / 2).toFixed(
      1
    )}" width="${cabinW.toFixed(1)}" height="${cabinH.toFixed(1)}" rx="3" fill="${sec}" opacity="0.82" />
    </g>`;
  }

  if (e.category === 'hazard') {
    const p1 = `${cx.toFixed(1)},${y.toFixed(1)}`;
    const p2 = `${(x + w).toFixed(1)},${(y + h).toFixed(1)}`;
    const p3 = `${x.toFixed(1)},${(y + h).toFixed(1)}`;
    return `<g>
      <polygon points="${p1} ${p2} ${p3}" fill="${pri}" stroke="${sec}" stroke-width="2" stroke-linejoin="round" />
      <circle cx="${cx.toFixed(1)}" cy="${(y + h * 0.68).toFixed(1)}" r="${Math.max(
      2.5,
      Math.min(w, h) * 0.1
    ).toFixed(1)}" fill="${sec}" />
    </g>`;
  }

  if (e.category === 'marker') {
    const r = Math.max(4, Math.min(w, h) * 0.45);
    return `<g>
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(
      1
    )}" fill="${pri}" stroke="${sec}" stroke-width="2" />
      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.35).toFixed(1)}" fill="${sec}" />
    </g>`;
  }

  // Default: structure / equipment / terrain / other
  return `<g transform="rotate(${rot} ${cx.toFixed(1)} ${cy.toFixed(1)})">
    <rect x="${(x + 2).toFixed(1)}" y="${(y + 3).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(
    1
  )}" rx="4" fill="#0f172a" opacity="0.22" />
    <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(
    1
  )}" rx="4" fill="${pri}" stroke="${sec}" stroke-width="1.8" />
  </g>`;
}

export function renderSceneSvg(state: SceneState, options: RenderOptions = {}): string {
  const W = clamp(Math.round(options.width ?? 640), 160, 1920);
  const H = clamp(Math.round(options.height ?? 360), 90, 1080);
  const showLabels = options.showLabels ?? false;
  const showMotionVectors = options.showMotionVectors ?? true;

  const horizonPx = Math.round(clamp(state.camera.horizonY, 0.05, 0.85) * H);

  const structureEls = state.structures
    .map((s) => {
      if (!s.points || s.points.length < 2) return '';
      const pts = s.points
        .map(([px, py]) => `${(clamp(px, 0, 1) * W).toFixed(1)},${(clamp(py, 0, 1) * H).toFixed(1)}`)
        .join(' ');
      const col = escapeXml(s.color);
      if (s.kind === 'road' || s.kind === 'conveyor' || s.kind === 'horizon' || s.kind === 'crosswalk') {
        const sw = clamp(s.strokeWidthPx || 28, 3, 140);
        const dash = s.kind === 'crosswalk' ? ' stroke-dasharray="10 8"' : '';
        return `<polyline points="${pts}" fill="none" stroke="${col}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash} opacity="0.94" />`;
      }
      return `<polygon points="${pts}" fill="${col}" opacity="0.88" />`;
    })
    .filter(Boolean)
    .join('\n  ');

  const entityEls = state.entities
    .map((e) => {
      const x = clamp(e.bbox[0], 0, 0.98) * W;
      const y = clamp(e.bbox[1], 0, 0.98) * H;
      const w = Math.max(12, clamp(e.bbox[2], 0.02, 0.9) * W);
      const h = Math.max(10, clamp(e.bbox[3], 0.02, 0.9) * H);
      const cx = x + w / 2;
      const cy = y + h / 2;

      const shape = renderEntityShape(e, x, y, w, h);

      let vecEl = '';
      if (showMotionVectors && (Math.abs(e.velocity[0]) > 0.03 || Math.abs(e.velocity[1]) > 0.03)) {
        const tx = clamp(cx + e.velocity[0] * 48, 4, W - 4);
        const ty = clamp(cy + e.velocity[1] * 48, 4, H - 4);
        vecEl = `<line x1="${cx.toFixed(1)}" y1="${cy.toFixed(1)}" x2="${tx.toFixed(
          1
        )}" y2="${ty.toFixed(1)}" stroke="${escapeXml(
          state.palette.accent
        )}" stroke-width="2" stroke-dasharray="4 3" opacity="0.9" />`;
      }

      let labelEl = '';
      if (showLabels && e.label) {
        const ly = Math.max(12, y - 4);
        labelEl = `<text x="${x.toFixed(1)}" y="${ly.toFixed(
          1
        )}" font-family="monospace" font-size="10" font-weight="600" fill="#f8fafc" stroke="#0f172a" stroke-width="2.5" paint-order="stroke">${escapeXml(
          e.label
        )}</text>`;
      }

      return `${shape}${vecEl ? '\n  ' + vecEl : ''}${labelEl ? '\n  ' + labelEl : ''}`;
    })
    .join('\n  ');

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
  <defs>
    <linearGradient id="slSky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${escapeXml(state.palette.skyTop)}" />
      <stop offset="100%" stop-color="${escapeXml(state.palette.skyBottom)}" />
    </linearGradient>
    <linearGradient id="slGround" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${escapeXml(state.palette.groundPrimary)}" />
      <stop offset="100%" stop-color="${escapeXml(state.palette.groundSecondary)}" />
    </linearGradient>
  </defs>
  <rect width="${W}" height="${horizonPx}" fill="url(#slSky)" />
  <rect y="${horizonPx}" width="${W}" height="${H - horizonPx}" fill="url(#slGround)" />
  <line x1="0" y1="${horizonPx}" x2="${W}" y2="${horizonPx}" stroke="${escapeXml(
    state.palette.surfacePrimary
  )}" stroke-width="1.5" opacity="0.45" />
  ${structureEls}
  ${entityEls}
</svg>`;
}
