/**
 * Receiver-Side Stateful SceneStateStore.
 *
 * Fixes the SemantLink v1 bug where delta endpoints re-transmitted a full T1 SVG.
 * On receiving an SL keyframe, caches the decoded scene by streamSeq.
 * On receiving an SD delta, validates baseKeyframeSeq is present in cache and mutates
 * only changed camera, lighting, and entities in place to synthesize the T1 SceneState.
 */

import { clamp } from './bitstream.ts';
import { decodeDeltaFrame, decodeVisualFrame } from './codec.ts';
import type {
  SceneState,
  SemanticEntityV2,
  VisualDeltaV2,
  WireEnvelopeKind,
} from './types.ts';

export class MissingBaseKeyframeError extends Error {
  constructor(public readonly requestedBaseSeq: number) {
    super(`Cannot apply SD delta: base keyframe seq=${requestedBaseSeq} is not cached on receiver`);
    this.name = 'MissingBaseKeyframeError';
  }
}

function cloneSceneState(state: SceneState): SceneState {
  return {
    streamSeq: state.streamSeq,
    quantizationBits: state.quantizationBits,
    camera: { ...state.camera },
    palette: { ...state.palette },
    structures: state.structures.map((s) => ({
      ...s,
      points: s.points.map(([x, y]) => [x, y] as [number, number]),
    })),
    entities: state.entities.map((e) => ({
      ...e,
      bbox: [...e.bbox] as [number, number, number, number],
      velocity: [...e.velocity] as [number, number],
    })),
  };
}

export class SceneStateStore {
  private readonly statesBySeq = new Map<number, SceneState>();
  private readonly insertionOrder: number[] = [];
  private latestSeq: number | null = null;

  constructor(private readonly maxCachedFrames = 64) {}

  private rememberState(state: SceneState): void {
    const seq = state.streamSeq >>> 0;
    if (!this.statesBySeq.has(seq)) {
      this.insertionOrder.push(seq);
    }
    this.statesBySeq.set(seq, state);
    this.latestSeq = seq;

    while (this.insertionOrder.length > this.maxCachedFrames) {
      const oldest = this.insertionOrder.shift();
      if (oldest !== undefined && oldest !== this.latestSeq) {
        this.statesBySeq.delete(oldest);
      }
    }
  }

  getLatestState(): SceneState | null {
    if (this.latestSeq === null) return null;
    const s = this.statesBySeq.get(this.latestSeq);
    return s ? cloneSceneState(s) : null;
  }

  getState(streamSeq: number): SceneState | null {
    const s = this.statesBySeq.get(streamSeq >>> 0);
    return s ? cloneSceneState(s) : null;
  }

  applyDecodedKeyframe(keyframe: SceneState): SceneState {
    const copy = cloneSceneState(keyframe);
    this.rememberState(copy);
    return cloneSceneState(copy);
  }

  applyDecodedDelta(delta: VisualDeltaV2): SceneState {
    const base = this.statesBySeq.get(delta.baseKeyframeSeq >>> 0);
    if (!base) {
      throw new MissingBaseKeyframeError(delta.baseKeyframeSeq >>> 0);
    }

    const next = cloneSceneState(base);
    next.streamSeq = delta.streamSeq >>> 0;
    next.palette.lightingKelvin = clamp(
      Math.round(next.palette.lightingKelvin + delta.lightingShiftKelvin),
      2000,
      10000
    );

    const [panX, panY] = delta.cameraPan;
    if (panX !== 0 || panY !== 0) {
      for (const s of next.structures) {
        s.points = s.points.map(([px, py]) => [
          clamp(Number((px + panX * 0.25).toFixed(5)), 0, 1),
          clamp(Number((py + panY * 0.25).toFixed(5)), 0, 1),
        ]);
      }
    }

    const entityMap = new Map<number, SemanticEntityV2>();
    for (const ent of next.entities) {
      entityMap.set(ent.id, ent);
    }

    for (const op of delta.ops) {
      if (op.action === 'exited') {
        entityMap.delete(op.entityId);
        continue;
      }

      const existing = entityMap.get(op.entityId);
      if (op.action === 'entered' || !existing) {
        entityMap.set(op.entityId, {
          id: op.entityId,
          label: op.label || existing?.label || `Entity ${op.entityId}`,
          category: op.category,
          priority: op.priority,
          bbox: [...op.nextBbox] as [number, number, number, number],
          headingDeg: op.headingDeg,
          velocity: [...op.velocity] as [number, number],
          primaryColor: op.primaryColor,
          secondaryColor: op.secondaryColor,
          confidence: op.confidence,
        });
      } else if (op.action === 'moved') {
        existing.bbox = [...op.nextBbox] as [number, number, number, number];
        existing.headingDeg = op.headingDeg;
        existing.velocity = [...op.velocity] as [number, number];
        existing.confidence = op.confidence;
      } else if (op.action === 'state_changed') {
        existing.bbox = [...op.nextBbox] as [number, number, number, number];
        existing.headingDeg = op.headingDeg;
        existing.velocity = [...op.velocity] as [number, number];
        existing.confidence = op.confidence;
        existing.primaryColor = op.primaryColor;
        existing.secondaryColor = op.secondaryColor;
      }
    }

    next.entities = Array.from(entityMap.values());
    this.rememberState(next);
    return cloneSceneState(next);
  }

  ingestVisualWire(wireBytes: Uint8Array, envelope: WireEnvelopeKind = 'raw'): SceneState {
    const { frame } = decodeVisualFrame(wireBytes, envelope);
    return this.applyDecodedKeyframe(frame);
  }

  ingestDeltaWire(wireBytes: Uint8Array, envelope: WireEnvelopeKind = 'raw'): SceneState {
    const { frame } = decodeDeltaFrame(wireBytes, envelope);
    return this.applyDecodedDelta(frame);
  }

  clear(): void {
    this.statesBySeq.clear();
    this.insertionOrder.length = 0;
    this.latestSeq = null;
  }
}
