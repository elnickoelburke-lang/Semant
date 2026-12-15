/**
 * SemantLink v2 Independent Edge Codec Server.
 *
 * - Runs on SEMANTLINK_PORT || PORT || 3001 so it never collides with Strata (:3000)
 *   when paired, or on PORT=3000 when deployed standalone.
 * - Exposes GET /api/semant/capabilities for Strata CentralApplicationBrain discovery.
 * - All visual/delta reconstructions run symmetrically through the binary SL/SD wire
 *   codec and SceneStateStore with zero out-of-band SVG transmission.
 */

import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import { pathToFileURL } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  ALLOWED_VOICES,
  SceneStateStore,
  bytesToHex,
  clamp,
  computeSceneQuantizationMetrics,
  decodeAudioFrame,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  hexToBytes,
  peekFrameMagic,
  renderSceneSvg,
  selectAdaptiveQuantization,
  MissingBaseKeyframeError,
} from './packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  DeltaEntityOpV2,
  EntityCategory,
  EntityPriority,
  QuantizationBits,
  SceneState,
  SemantLinkCapabilitiesManifest,
  SemanticEntityV2,
  SemanticStructureV2,
  StrataLinkHint,
  StructureKind,
  UrgencyLevel,
  VisualDeltaV2,
  VoiceProfile,
  WireEnvelopeKind,
} from './packages/semantlink-core/index.ts';

const DEFAULT_PORT = Number(process.env.SEMANTLINK_PORT || process.env.PORT || 3001);

const STRUCTURE_KIND_SET = new Set<StructureKind>([
  'road',
  'water',
  'terrain',
  'building',
  'conveyor',
  'crosswalk',
  'horizon',
  'surface',
]);

const ENTITY_CAT_SET = new Set<EntityCategory>([
  'vehicle',
  'person',
  'structure',
  'equipment',
  'terrain',
  'roadway',
  'hazard',
  'marker',
  'other',
]);

const PRIORITY_SET = new Set<EntityPriority>(['critical', 'high', 'background']);

function getAiClients() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw Object.assign(
      new Error('GEMINI_API_KEY is not configured. Check Settings > Secrets.'),
      { status: 500 }
    );
  }
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  const ttsAi = new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
  return { ai, ttsAi };
}

function getApiErrorPayload(err: unknown): { status: number; message: string } {
  if (err instanceof MissingBaseKeyframeError) {
    return { status: 409, message: err.message };
  }
  const e = err as { status?: number; message?: string };
  const msg = e?.message || 'Unexpected error in SemantLink v2 codec server.';
  if (msg.includes('API_KEY_INVALID') || msg.includes('PERMISSION_DENIED') || e?.status === 403) {
    return {
      status: 403,
      message: 'Gemini API key permission error. Please verify your API key in Settings > Secrets.',
    };
  }
  if (msg.includes('RESOURCE_EXHAUSTED') || e?.status === 429) {
    return {
      status: 429,
      message: 'Gemini API rate limit reached. Please wait a few seconds and retry.',
    };
  }
  return {
    status: e?.status && e.status >= 400 && e.status < 600 ? e.status : 500,
    message: msg,
  };
}

export function buildCapabilitiesManifest(): SemantLinkCapabilitiesManifest {
  return {
    service: 'semantlink-v2',
    codecVersion: 2,
    wireMagics: ['SL', 'SD', 'SA'],
    quantizationModes: [8, 12, 16],
    requiredHardwarePorts: ['camera-io', 'mic-io'],
    endpoints: {
      health: '/api/health',
      capabilities: '/api/semant/capabilities',
      encodeVisual: '/api/v2/encode-visual',
      encodeDelta: '/api/v2/encode-delta',
      encodeAudio: '/api/v2/encode-audio',
      decode: '/api/v2/decode',
    },
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    models: {
      visionSemantic: 'gemini-4-hydrogen',
      audioTranscribe: 'gemini-3.5-transcribe',
      audioSemantic: 'gemini-4-hydrogen',
      audioSynthesize: 'gemini-3.8-flash-lite-tts',
    },
  };
}

export function createSemantLinkV2App() {
  const app = express();
  app.use(express.json({ limit: '18mb' }));

  // Stateful encoder/receiver stores for stateful SD delta continuity
  const encoderStore = new SceneStateStore(64);
  const receiverStore = new SceneStateStore(64);
  let nextSeq = 1;

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'semantlink-v2',
      codecVersion: 2,
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    });
  });

  app.get('/api/semant/capabilities', (_req, res) => {
    res.json(buildCapabilitiesManifest());
  });

  // 1. Visual Keyframe Encoder -> Wire Binary ("SL") -> Symmetric Receiver Decode -> SVG
  app.post('/api/v2/encode-visual', async (req, res) => {
    const reqStart = performance.now();
    try {
      const {
        imageBase64,
        mimeType = 'image/jpeg',
        width = 1280,
        height = 720,
        quantizationBits = 12,
        linkHint,
        streamSeq,
        envelope = 'raw',
      } = req.body as {
        imageBase64?: string;
        mimeType?: string;
        width?: number;
        height?: number;
        quantizationBits?: QuantizationBits;
        linkHint?: StrataLinkHint;
        streamSeq?: number;
        envelope?: WireEnvelopeKind;
      };

      if (!imageBase64 || typeof imageBase64 !== 'string') {
        return res.status(400).json({ error: 'Missing imageBase64 payload.' });
      }

      const { ai } = getAiClients();
      const requestedQuant: QuantizationBits =
        quantizationBits === 8 || quantizationBits === 16 ? quantizationBits : 12;
      const effectiveQuant = selectAdaptiveQuantization(requestedQuant, linkHint);
      const wireEnvelope: WireEnvelopeKind = envelope === 'crc32' ? 'crc32' : 'raw';

      const cleanBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
      const measuredInputImageBytes = Buffer.byteLength(cleanBase64, 'base64');

      const prompt = `You are a Semantic Scene Extractor for a binary wireless visual codec.
Extract ONLY compact mathematical scene descriptors (NO SVG or image output):
1. Camera pitchDeg (-90..90), fovDeg (15..160), horizonY (0..1).
2. Lighting palette hex colors (skyTop, skyBottom, groundPrimary, groundSecondary, surfacePrimary, accent) and lightingKelvin (2200..10000).
3. Structural geometries (roads, water, terrain, buildings, conveyors, crosswalks, horizon, surface) with normalized [x, y] points in [0, 1] and strokeWidthPx.
4. Up to 10 key entities with numeric id (1..10), short label (<= 18 chars), category, priority, normalized bbox [x, y, w, h] in [0, 1], headingDeg, velocity [vx, vy], primaryColor hex, secondaryColor hex, and confidence (0..1).`;

      const aiStart = performance.now();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            { inlineData: { mimeType, data: cleanBase64 } },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              camera: {
                type: Type.OBJECT,
                properties: {
                  pitchDeg: { type: Type.NUMBER },
                  fovDeg: { type: Type.NUMBER },
                  horizonY: { type: Type.NUMBER },
                },
                required: ['pitchDeg', 'fovDeg', 'horizonY'],
              },
              palette: {
                type: Type.OBJECT,
                properties: {
                  skyTop: { type: Type.STRING },
                  skyBottom: { type: Type.STRING },
                  groundPrimary: { type: Type.STRING },
                  groundSecondary: { type: Type.STRING },
                  surfacePrimary: { type: Type.STRING },
                  accent: { type: Type.STRING },
                  lightingKelvin: { type: Type.NUMBER },
                },
                required: [
                  'skyTop',
                  'skyBottom',
                  'groundPrimary',
                  'groundSecondary',
                  'surfacePrimary',
                  'accent',
                  'lightingKelvin',
                ],
              },
              structures: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.INTEGER },
                    kind: { type: Type.STRING },
                    color: { type: Type.STRING },
                    strokeWidthPx: { type: Type.NUMBER },
                    points: {
                      type: Type.ARRAY,
                      items: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    },
                  },
                  required: ['id', 'kind', 'color', 'strokeWidthPx', 'points'],
                },
              },
              entities: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.INTEGER },
                    label: { type: Type.STRING },
                    category: { type: Type.STRING },
                    priority: { type: Type.STRING },
                    bbox: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    headingDeg: { type: Type.NUMBER },
                    velocity: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    primaryColor: { type: Type.STRING },
                    secondaryColor: { type: Type.STRING },
                    confidence: { type: Type.NUMBER },
                  },
                  required: [
                    'id',
                    'label',
                    'category',
                    'priority',
                    'bbox',
                    'headingDeg',
                    'velocity',
                    'primaryColor',
                    'secondaryColor',
                    'confidence',
                  ],
                },
              },
            },
            required: ['camera', 'palette', 'structures', 'entities'],
          },
        },
      });
      const semanticExtractMs = Number((performance.now() - aiStart).toFixed(2));

      const parsed = JSON.parse((response.text ?? '{}').trim());
      const assignedSeq = typeof streamSeq === 'number' && streamSeq > 0 ? streamSeq >>> 0 : nextSeq++;

      const structures: SemanticStructureV2[] = (
        Array.isArray(parsed.structures) ? parsed.structures : []
      ).map((s: Record<string, unknown>, idx: number) => ({
        id: Number.isFinite(Number(s.id)) ? Number(s.id) : idx + 1,
        kind: STRUCTURE_KIND_SET.has(String(s.kind) as StructureKind)
          ? (String(s.kind) as StructureKind)
          : 'surface',
        color: String(s.color || '#64748b'),
        strokeWidthPx: clamp(Number(s.strokeWidthPx ?? 24), 2, 140),
        points: (Array.isArray(s.points) ? s.points : [])
          .filter((p): p is number[] => Array.isArray(p) && p.length >= 2)
          .map((p) => [clamp(Number(p[0]), 0, 1), clamp(Number(p[1]), 0, 1)] as [number, number]),
      }));

      const entities: SemanticEntityV2[] = (
        Array.isArray(parsed.entities) ? parsed.entities : []
      ).map((e: Record<string, unknown>, idx: number) => {
        const bboxArr = Array.isArray(e.bbox) ? e.bbox.map(Number) : [0.4, 0.4, 0.1, 0.1];
        const velArr = Array.isArray(e.velocity) ? e.velocity.map(Number) : [0, 0];
        return {
          id: Number.isFinite(Number(e.id)) ? Number(e.id) : idx + 1,
          label: String(e.label || `Object ${idx + 1}`).slice(0, 20),
          category: ENTITY_CAT_SET.has(String(e.category) as EntityCategory)
            ? (String(e.category) as EntityCategory)
            : 'other',
          priority: PRIORITY_SET.has(String(e.priority) as EntityPriority)
            ? (String(e.priority) as EntityPriority)
            : 'high',
          bbox: [
            clamp(bboxArr[0] ?? 0.4, 0, 0.98),
            clamp(bboxArr[1] ?? 0.4, 0, 0.98),
            clamp(bboxArr[2] ?? 0.1, 0.02, 1),
            clamp(bboxArr[3] ?? 0.1, 0.02, 1),
          ],
          headingDeg: Number.isFinite(Number(e.headingDeg)) ? Number(e.headingDeg) : 0,
          velocity: [clamp(velArr[0] ?? 0, -1, 1), clamp(velArr[1] ?? 0, -1, 1)],
          primaryColor: String(e.primaryColor || '#334155'),
          secondaryColor: String(e.secondaryColor || '#94a3b8'),
          confidence: clamp(Number(e.confidence ?? 0.9), 0.1, 1),
        };
      });

      const sourceScene: SceneState = {
        streamSeq: assignedSeq,
        quantizationBits: effectiveQuant,
        camera: {
          pitchDeg: clamp(Number(parsed.camera?.pitchDeg ?? -25), -90, 90),
          fovDeg: clamp(Number(parsed.camera?.fovDeg ?? 65), 15, 160),
          horizonY: clamp(Number(parsed.camera?.horizonY ?? 0.25), 0, 1),
        },
        palette: {
          skyTop: String(parsed.palette?.skyTop || '#dbeafe'),
          skyBottom: String(parsed.palette?.skyBottom || '#f1f5f9'),
          groundPrimary: String(parsed.palette?.groundPrimary || '#64748b'),
          groundSecondary: String(parsed.palette?.groundSecondary || '#475569'),
          surfacePrimary: String(parsed.palette?.surfacePrimary || '#334155'),
          accent: String(parsed.palette?.accent || '#0284c7'),
          lightingKelvin: clamp(Number(parsed.palette?.lightingKelvin ?? 5600), 2000, 10000),
        },
        structures,
        entities,
      };

      // Cache encoder baseline and run real symmetric encode -> decode -> render
      encoderStore.applyDecodedKeyframe(sourceScene);
      const encoded = encodeVisualFrame(sourceScene, { envelope: wireEnvelope });
      const decodedScene = receiverStore.ingestVisualWire(encoded.wireBytes, wireEnvelope);
      const decodeRes = decodeSemanticFrame(encoded.wireBytes, wireEnvelope);

      const safeWidth = clamp(Math.round(Number(width) || 1280), 160, 7680);
      const safeHeight = clamp(Math.round(Number(height) || 720), 120, 4320);
      const rawRgbBytes = safeWidth * safeHeight * 3;
      const jsonPacketBytes = Buffer.byteLength(JSON.stringify(sourceScene), 'utf8');

      const quantizationMetrics = computeSceneQuantizationMetrics(
        sourceScene,
        decodedScene,
        safeWidth,
        safeHeight
      );
      const reconstructedSvg = renderSceneSvg(decodedScene, { showLabels: true });

      return res.json({
        streamSeq: assignedSeq,
        envelope: wireEnvelope,
        quantizationBits: effectiveQuant,
        decodedState: decodedScene,
        reconstructedSvg,
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
        segments: encoded.segments,
        quantizationMetrics,
        metrics: {
          width: safeWidth,
          height: safeHeight,
          rawRgbBytes,
          measuredInputImageBytes,
          jsonPacketBytes,
          semanticPayloadBytes: encoded.payloadBytes.byteLength,
          wireBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          compressionVsInputImage: Number(
            (measuredInputImageBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(2)
          ),
          compressionVsRaw: Number(
            (rawRgbBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)
          ),
          semanticExtractMs,
          binaryEncodeMs: encoded.encodeMs,
          binaryDecodeMs: decodeRes.decodeMs,
          totalEndpointMs: Number((performance.now() - reqStart).toFixed(2)),
        },
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 2. Stateful Delta Encoder -> Wire Binary ("SD") -> Receiver State Mutation -> SVG
  app.post('/api/v2/encode-delta', async (req, res) => {
    const reqStart = performance.now();
    try {
      const {
        baseKeyframeSeq,
        frameABase64,
        frameAMimeType = 'image/jpeg',
        frameBBase64,
        frameBMimeType = 'image/jpeg',
        streamSeq,
        linkHint,
        quantizationBits = 12,
        envelope = 'raw',
      } = req.body as {
        baseKeyframeSeq?: number;
        frameABase64?: string;
        frameAMimeType?: string;
        frameBBase64?: string;
        frameBMimeType?: string;
        streamSeq?: number;
        linkHint?: StrataLinkHint;
        quantizationBits?: QuantizationBits;
        envelope?: WireEnvelopeKind;
      };

      if (!frameABase64 || !frameBBase64) {
        return res.status(400).json({ error: 'Both frameABase64 and frameBBase64 are required.' });
      }

      const baseState =
        typeof baseKeyframeSeq === 'number'
          ? encoderStore.getState(baseKeyframeSeq)
          : encoderStore.getLatestState();

      if (!baseState) {
        return res.status(409).json({
          error:
            'No base SL keyframe cached in SceneStateStore. Encode a visual keyframe first or pass a valid baseKeyframeSeq.',
        });
      }

      const { ai } = getAiClients();
      const wireEnvelope: WireEnvelopeKind = envelope === 'crc32' ? 'crc32' : 'raw';
      const requestedQuant: QuantizationBits =
        quantizationBits === 8 || quantizationBits === 16 ? quantizationBits : 12;
      const effectiveQuant = selectAdaptiveQuantization(requestedQuant, linkHint);

      const cleanA = frameABase64.includes(',') ? frameABase64.split(',')[1] : frameABase64;
      const cleanB = frameBBase64.includes(',') ? frameBBase64.split(',')[1] : frameBBase64;
      const measuredFrameBBytes = Buffer.byteLength(cleanB, 'base64');

      const baseEntitiesSummary = JSON.stringify(
        baseState.entities.map((e) => ({
          id: e.id,
          label: e.label,
          category: e.category,
          bbox: e.bbox,
        }))
      );

      const prompt = `Compare Frame T0 (first image) and Frame T1 (second image) against the cached T0 entity table below:
Cached T0 Entities: ${baseEntitiesSummary}
Return ONLY compact delta operations referencing matching entityId (or new id > 100 for newly entered objects):
- action: "moved" | "entered" | "exited" | "state_changed"
- nextBbox [x, y, w, h] in 0..1
- headingDeg, velocity [vx, vy], primaryColor, secondaryColor, confidence, category, priority, label
- unchangedAreaPct (0..100), lightingShiftKelvin (-2000..2000), cameraPan [dx, dy] (-1..1).`;

      const aiStart = performance.now();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            { inlineData: { mimeType: frameAMimeType, data: cleanA } },
            { inlineData: { mimeType: frameBMimeType, data: cleanB } },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              unchangedAreaPct: { type: Type.NUMBER },
              lightingShiftKelvin: { type: Type.NUMBER },
              cameraPan: { type: Type.ARRAY, items: { type: Type.NUMBER } },
              ops: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    entityId: { type: Type.INTEGER },
                    action: { type: Type.STRING },
                    category: { type: Type.STRING },
                    priority: { type: Type.STRING },
                    nextBbox: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    headingDeg: { type: Type.NUMBER },
                    velocity: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    primaryColor: { type: Type.STRING },
                    secondaryColor: { type: Type.STRING },
                    confidence: { type: Type.NUMBER },
                    label: { type: Type.STRING },
                  },
                  required: ['entityId', 'action', 'nextBbox'],
                },
              },
            },
            required: ['unchangedAreaPct', 'lightingShiftKelvin', 'cameraPan', 'ops'],
          },
        },
      });
      const semanticExtractMs = Number((performance.now() - aiStart).toFixed(2));

      const parsed = JSON.parse((response.text ?? '{}').trim());
      const assignedSeq = typeof streamSeq === 'number' && streamSeq > 0 ? streamSeq >>> 0 : nextSeq++;

      const ops: DeltaEntityOpV2[] = (Array.isArray(parsed.ops) ? parsed.ops : []).map(
        (o: Record<string, unknown>, idx: number) => {
          const action = ['moved', 'entered', 'exited', 'state_changed'].includes(String(o.action))
            ? (String(o.action) as DeltaEntityOpV2['action'])
            : 'moved';
          const bbox = Array.isArray(o.nextBbox) ? o.nextBbox.map(Number) : [0.4, 0.4, 0.1, 0.1];
          const vel = Array.isArray(o.velocity) ? o.velocity.map(Number) : [0, 0];
          return {
            entityId: Number.isFinite(Number(o.entityId)) ? Number(o.entityId) : idx + 1,
            action,
            category: ENTITY_CAT_SET.has(String(o.category) as EntityCategory)
              ? (String(o.category) as EntityCategory)
              : 'other',
            priority: PRIORITY_SET.has(String(o.priority) as EntityPriority)
              ? (String(o.priority) as EntityPriority)
              : 'high',
            nextBbox: [
              clamp(bbox[0] ?? 0, 0, 1),
              clamp(bbox[1] ?? 0, 0, 1),
              clamp(bbox[2] ?? 0.08, 0.01, 1),
              clamp(bbox[3] ?? 0.08, 0.01, 1),
            ],
            headingDeg: Number.isFinite(Number(o.headingDeg)) ? Number(o.headingDeg) : 0,
            velocity: [clamp(vel[0] ?? 0, -1, 1), clamp(vel[1] ?? 0, -1, 1)],
            primaryColor: String(o.primaryColor || '#0284c7'),
            secondaryColor: String(o.secondaryColor || '#e2e8f0'),
            confidence: clamp(Number(o.confidence ?? 0.9), 0.1, 1),
            label: String(o.label || '').slice(0, 20),
          };
        }
      );

      const camPanArr = Array.isArray(parsed.cameraPan) ? parsed.cameraPan.map(Number) : [0, 0];
      const deltaFrame: VisualDeltaV2 = {
        streamSeq: assignedSeq,
        baseKeyframeSeq: baseState.streamSeq,
        quantizationBits: effectiveQuant,
        unchangedAreaPct: clamp(Number(parsed.unchangedAreaPct ?? 80), 0, 100),
        lightingShiftKelvin: clamp(Number(parsed.lightingShiftKelvin ?? 0), -2000, 2000),
        cameraPan: [clamp(camPanArr[0] ?? 0, -1, 1), clamp(camPanArr[1] ?? 0, -1, 1)],
        ops,
      };

      const encoded = encodeDeltaFrame(deltaFrame, { envelope: wireEnvelope });
      const decodedResult = decodeSemanticFrame(encoded.wireBytes, wireEnvelope);
      const mutatedReceiverState = receiverStore.ingestDeltaWire(encoded.wireBytes, wireEnvelope);
      encoderStore.applyDecodedDelta(deltaFrame);
      const reconstructedSvg = renderSceneSvg(mutatedReceiverState, { showLabels: true });

      return res.json({
        streamSeq: assignedSeq,
        baseKeyframeSeq: baseState.streamSeq,
        envelope: wireEnvelope,
        delta: decodedResult.magic === 'SD' ? decodedResult.frame : deltaFrame,
        mutatedState: mutatedReceiverState,
        reconstructedSvg,
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
        segments: encoded.segments,
        metrics: {
          measuredFrameBBytes,
          semanticPayloadBytes: encoded.payloadBytes.byteLength,
          wireBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          compressionVsInputFrame: Number(
            (measuredFrameBBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(2)
          ),
          semanticExtractMs,
          binaryEncodeMs: encoded.encodeMs,
          binaryDecodeMs: decodedResult.decodeMs,
          totalEndpointMs: Number((performance.now() - reqStart).toFixed(2)),
        },
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 3. Semantic Audio Encoder ("SA") -> Wire Binary -> Decode -> Synthesize strictly from decoded wire bytes
  app.post('/api/v2/encode-audio', async (req, res) => {
    const reqStart = performance.now();
    try {
      const {
        mode = 'preset',
        audioBase64,
        mimeType = 'audio/webm',
        durationSec = 5.0,
        scriptText,
        presetStyle,
        preferredVoice,
        streamSeq,
        envelope = 'raw',
      } = req.body as {
        mode?: 'mic' | 'preset';
        audioBase64?: string;
        mimeType?: string;
        durationSec?: number;
        scriptText?: string;
        presetStyle?: string;
        preferredVoice?: VoiceProfile;
        streamSeq?: number;
        envelope?: WireEnvelopeKind;
      };

      const { ai, ttsAi } = getAiClients();
      const wireEnvelope: WireEnvelopeKind = envelope === 'crc32' ? 'crc32' : 'raw';
      let sourceTranscript = (scriptText || '').trim();
      let measuredSourceAudioBytes: number | null = null;

      if (mode === 'mic') {
        if (!audioBase64) {
          return res.status(400).json({ error: 'No audioBase64 recording supplied.' });
        }
        const cleanAudio = audioBase64.includes(',') ? audioBase64.split(',')[1] : audioBase64;
        measuredSourceAudioBytes = Buffer.byteLength(cleanAudio, 'base64');

        const transcribeRes = await ai.models.generateContent({
          model: 'gemini-3.5-transcribe',
          contents: {
            parts: [
              { inlineData: { mimeType, data: cleanAudio } },
              { text: 'Transcribe the spoken words accurately in plain text.' },
            ],
          },
        });
        sourceTranscript = (transcribeRes.text ?? '').trim();
        if (!sourceTranscript) {
          return res.status(422).json({ error: 'No intelligible speech detected in recording.' });
        }
      } else if (!sourceTranscript) {
        return res.status(400).json({ error: 'Provide scriptText or mic audioBase64.' });
      }

      const semanticRes = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `You are an Edge Semantic Audio Encoder. Preserve critical meaning verbatim while stripping filler words, and pick voiceName from [Kore, Puck, Charon, Fenrir, Zephyr].
${presetStyle ? `Requested style: ${presetStyle}` : ''}
${preferredVoice ? `Preferred voice: ${preferredVoice}` : ''}
Utterance: "${sourceTranscript}"`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              meaningText: { type: Type.STRING },
              prosodyStyle: { type: Type.STRING },
              voiceName: { type: Type.STRING },
              urgency: { type: Type.STRING },
              speakingRateWpm: { type: Type.NUMBER },
              noiseSuppressedDb: { type: Type.NUMBER },
            },
            required: [
              'meaningText',
              'prosodyStyle',
              'voiceName',
              'urgency',
              'speakingRateWpm',
              'noiseSuppressedDb',
            ],
          },
        },
      });

      const semParsed = JSON.parse((semanticRes.text ?? '{}').trim());
      const voiceName: VoiceProfile = ALLOWED_VOICES.includes(preferredVoice as VoiceProfile)
        ? (preferredVoice as VoiceProfile)
        : ALLOWED_VOICES.includes(semParsed.voiceName)
          ? semParsed.voiceName
          : 'Kore';

      const urgency: UrgencyLevel = ['routine', 'elevated', 'critical'].includes(semParsed.urgency)
        ? semParsed.urgency
        : 'elevated';

      const assignedSeq = typeof streamSeq === 'number' && streamSeq > 0 ? streamSeq >>> 0 : nextSeq++;
      const audioFrame: AudioFrameV2 = {
        streamSeq: assignedSeq,
        voiceName,
        urgency,
        speakingRateWpm: clamp(Number(semParsed.speakingRateWpm ?? 145), 60, 240),
        noiseSuppressedDb: clamp(Number(semParsed.noiseSuppressedDb ?? 24), 0, 60),
        prosodyStyle: String(semParsed.prosodyStyle || presetStyle || 'Clear radio controller').slice(0, 36),
        meaningText: String(semParsed.meaningText || sourceTranscript).slice(0, 500),
      };

      // Encode -> Decode strictly from wire bytes -> Synthesize audio from decoded payload
      const encoded = encodeAudioFrame(audioFrame, { envelope: wireEnvelope });
      const decoded = decodeAudioFrame(encoded.wireBytes, wireEnvelope);

      const ttsResponse = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: decoded.frame.meaningText,
                speechMetadata: { style: decoded.frame.prosodyStyle },
              },
            ],
          },
        ],
        config: {
          responseModalities: ['AUDIO'],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: decoded.frame.voiceName },
            },
          },
        },
      });

      const audioPart = ttsResponse.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
      const base64Audio = audioPart?.inlineData?.data;
      if (!base64Audio) {
        return res.status(502).json({ error: 'TTS synthesizer returned no waveform.' });
      }

      const words = decoded.frame.meaningText.split(/\s+/).filter(Boolean).length;
      const effectiveDurationSec =
        mode === 'mic'
          ? clamp(Number(durationSec) || 4.0, 0.5, 120)
          : clamp(Number(((words / (decoded.frame.speakingRateWpm / 60)) * 1.05).toFixed(2)), 1.5, 60);

      const referencePcm16kBytes = Math.round(effectiveDurationSec * 32000);
      const referenceOpus24kBytes = Math.round(effectiveDurationSec * 3000);

      return res.json({
        streamSeq: assignedSeq,
        envelope: wireEnvelope,
        decodedFrame: decoded.frame,
        reconstructedAudioBase64: base64Audio,
        reconstructedMimeType: audioPart?.inlineData?.mimeType || 'audio/wav',
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
        segments: encoded.segments,
        metrics: {
          durationSec: effectiveDurationSec,
          measuredSourceAudioBytes,
          referencePcm16kBytes,
          referenceOpus24kBytes,
          semanticPayloadBytes: encoded.payloadBytes.byteLength,
          wireBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          semanticBitrateKbps: Number(
            ((encoded.wireBytes.byteLength * 8) / effectiveDurationSec / 1000).toFixed(3)
          ),
          compressionVsSource:
            measuredSourceAudioBytes !== null
              ? Number((measuredSourceAudioBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(2))
              : null,
          binaryEncodeMs: encoded.encodeMs,
          binaryDecodeMs: decoded.decodeMs,
          totalEndpointMs: Number((performance.now() - reqStart).toFixed(2)),
        },
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 4. Pure Receiver Binary Decoder (Zero Gemini calls for SL/SD; returns SVG/State)
  app.post('/api/v2/decode', (req, res) => {
    try {
      const {
        binaryBase64,
        binaryHex,
        envelope = 'raw',
        resetStore = false,
      } = req.body as {
        binaryBase64?: string;
        binaryHex?: string;
        envelope?: WireEnvelopeKind;
        resetStore?: boolean;
      };

      if (resetStore) {
        receiverStore.clear();
      }

      let wireBytes: Uint8Array;
      if (binaryBase64) {
        wireBytes = new Uint8Array(Buffer.from(binaryBase64, 'base64'));
      } else if (binaryHex) {
        wireBytes = hexToBytes(binaryHex);
      } else {
        return res.status(400).json({ error: 'Provide binaryBase64 or binaryHex payload.' });
      }

      const wireEnvelope: WireEnvelopeKind = envelope === 'crc32' ? 'crc32' : 'raw';
      const magic = peekFrameMagic(wireBytes);
      const decoded = decodeSemanticFrame(wireBytes, wireEnvelope);

      if (magic === 'SL' && decoded.magic === 'SL') {
        const state = receiverStore.applyDecodedKeyframe(decoded.frame);
        return res.json({
          magic: 'SL',
          crc32Verified: decoded.crc32Verified,
          decodeMs: decoded.decodeMs,
          state,
          reconstructedSvg: renderSceneSvg(state, { showLabels: true }),
        });
      }

      if (magic === 'SD' && decoded.magic === 'SD') {
        const state = receiverStore.applyDecodedDelta(decoded.frame);
        return res.json({
          magic: 'SD',
          crc32Verified: decoded.crc32Verified,
          decodeMs: decoded.decodeMs,
          delta: decoded.frame,
          state,
          reconstructedSvg: renderSceneSvg(state, { showLabels: true }),
        });
      }

      return res.json({
        magic: 'SA',
        crc32Verified: decoded.crc32Verified,
        decodeMs: decoded.decodeMs,
        audio: decoded.frame,
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  return { app, encoderStore, receiverStore };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const resolvedArg = fs.realpathSync(process.argv[1]);
    return pathToFileURL(resolvedArg).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { app } = createSemantLinkV2App();
  app.listen(DEFAULT_PORT, '0.0.0.0', () => {
    console.log(`SemantLink v2 codec server listening on http://0.0.0.0:${DEFAULT_PORT}`);
  });
}
