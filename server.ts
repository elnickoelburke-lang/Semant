import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import type {
  AudioSemanticPacket,
  DeltaEntityChange,
  QuantizationBits,
  SemanticEntity,
  SemanticScenePacket,
  SemanticStructure,
  VoiceProfile,
} from './src/types/codec.ts';
import {
  ALLOWED_VOICES,
  MissingBaseKeyframeError,
  SceneStateStore,
  bytesToHex,
  clamp,
  computeSceneQuantizationMetrics,
  decodeAudioFrame,
  decodeDeltaFrame,
  decodeSemanticFrame,
  decodeVisualFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  hexToBytes,
  normalizeQuantizationBits,
  peekFrameMagic,
  renderSceneSvg,
  selectAdaptiveQuantization,
} from './semantlink-v2/packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  DeltaEntityOpV2,
  EntityCategory,
  EntityPriority,
  SceneState,
  SemantLinkCapabilitiesManifest,
  SemanticEntityV2,
  SemanticStructureV2,
  StrataLinkHint,
  StructureKind,
  UrgencyLevel,
  VisualDeltaV2,
  WireEnvelopeKind,
} from './semantlink-v2/packages/semantlink-core/index.ts';
import { StrataBridgeController } from './src/lib/strataBridgeServer.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  PLI_MIN_INTERVAL_MS,
  SEMANTIC_FEC_MAX_BLOCKS,
  SEMANTIC_STREAM_DEFAULT_ID,
  SEMANTIC_STREAM_MAX_ID,
  SEMANTIC_STREAM_MIN_ID,
  SEMANTIC_WINDOW_MAX_BYTES,
  SEMANTIC_WINDOW_MAX_FRAMES,
} from './semantlink-v2/strata-integration/StrataSemanticAdapter.ts';
import type { StrataBridgeMode, StrataDispatchPolicy } from './src/lib/strataBridgeTypes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Always honor --port (e.g. 3000 from AI Studio dev runner) or explicit SEMANTLINK_PORT, defaulting to 3000
const cliPortIdx = process.argv.indexOf('--port');
const cliPort = cliPortIdx !== -1 ? Number(process.argv[cliPortIdx + 1]) : NaN;
const PORT =
  Number.isFinite(cliPort) && cliPort > 0
    ? cliPort
    : Number(process.env.SEMANTLINK_PORT || 3000);

// Shared Gemini clients (module-scope, server-only)
const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

// Dedicated v1beta client required for Gemini 3.8 TTS speechMetadata / speechConfig
const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: 'v1beta',
  httpOptions: {
    headers: {
      'User-Agent': 'aistudio-build',
    },
  },
});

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

// Authoritative encoder & receiver stores for true stateful SD delta mutation
const encoderStore = new SceneStateStore(64);
const receiverStore = new SceneStateStore(64);
const strataBridge = new StrataBridgeController();
let nextStreamSeq = 1;

function getApiErrorPayload(err: unknown): { status: number; message: string } {
  if (err instanceof MissingBaseKeyframeError) {
    return { status: 409, message: err.message };
  }
  const e = err as { status?: number; message?: string };
  const msg = e?.message || 'Unexpected error communicating with Gemini API.';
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

async function extractSceneDescriptors(
  cleanBase64: string,
  mimeType: string,
  quantBits: QuantizationBits,
  assignedSeq: number
): Promise<{
  sceneState: SceneState;
  sceneType: string;
  summary: string;
  vantage: string;
  structureLabels: Map<number, string>;
  entityDetails: Map<number, string>;
}> {
  const prompt = `You are an Edge AI-Native Semantic Compression Encoder operating over a severely constrained wireless radio link.
Extract ONLY a compact mathematical Semantic Scene descriptor (zero SVG or pixel output):
- Exact normalized bounding boxes [x, y, w, h] in 0..1 coordinates (x,y = top-left) for the 4 to 10 most important objects/entities in the image (vehicles, people, robotic arms, circuit boards, emergency equipment, buildings, markers, etc.). Be spatially accurate!
- Accurate primaryColor and secondaryColor hex codes sampled from the image.
- Structural surfaces/paths (roads, water, cliffs, conveyor belts, crosswalks, buildings) with normalized [x, y] polygon or polyline points and strokeWidthPx.
- Camera vantage, pitchDeg, fovDeg, horizonY (0..1), and accurate lighting palette hex colors.`;

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        {
          inlineData: {
            mimeType,
            data: cleanBase64,
          },
        },
        { text: prompt },
      ],
    },
    config: {
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          sceneType: { type: Type.STRING },
          summary: { type: Type.STRING },
          camera: {
            type: Type.OBJECT,
            properties: {
              vantage: { type: Type.STRING },
              pitchDeg: { type: Type.NUMBER },
              fovDeg: { type: Type.NUMBER },
              horizonY: { type: Type.NUMBER },
            },
            required: ['vantage', 'pitchDeg', 'fovDeg', 'horizonY'],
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
                label: { type: Type.STRING },
                kind: { type: Type.STRING },
                color: { type: Type.STRING },
                strokeWidthPx: { type: Type.NUMBER },
                points: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.ARRAY,
                    items: { type: Type.NUMBER },
                  },
                },
              },
              required: ['label', 'kind', 'color', 'points'],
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
                bbox: {
                  type: Type.ARRAY,
                  items: { type: Type.NUMBER },
                },
                headingDeg: { type: Type.NUMBER },
                velocity: {
                  type: Type.ARRAY,
                  items: { type: Type.NUMBER },
                },
                primaryColor: { type: Type.STRING },
                secondaryColor: { type: Type.STRING },
                confidence: { type: Type.NUMBER },
                priority: { type: Type.STRING },
                detail: { type: Type.STRING },
              },
              required: [
                'label',
                'category',
                'bbox',
                'headingDeg',
                'velocity',
                'primaryColor',
                'secondaryColor',
                'confidence',
                'priority',
                'detail',
              ],
            },
          },
        },
        required: ['sceneType', 'summary', 'camera', 'palette', 'structures', 'entities'],
      },
    },
  });

  const parsed = JSON.parse((response.text ?? '{}').trim());

  const structureLabels = new Map<number, string>();
  const structures: SemanticStructureV2[] = (
    Array.isArray(parsed.structures) ? parsed.structures : []
  ).map((s: Record<string, unknown>, idx: number) => {
    const id = Number.isFinite(Number(s.id)) && Number(s.id) > 0 ? Number(s.id) : idx + 1;
    structureLabels.set(id, String(s.label || 'Surface'));
    return {
      id,
      kind: STRUCTURE_KIND_SET.has(String(s.kind) as StructureKind)
        ? (String(s.kind) as StructureKind)
        : 'surface',
      color: String(s.color || '#64748b'),
      strokeWidthPx: clamp(Number(s.strokeWidthPx ?? 28), 3, 140),
      points: (Array.isArray(s.points) ? s.points : [])
        .filter((p): p is number[] => Array.isArray(p) && p.length >= 2)
        .map((p) => [clamp(Number(p[0]), 0, 1), clamp(Number(p[1]), 0, 1)] as [number, number]),
    };
  });

  const entityDetails = new Map<number, string>();
  const entities: SemanticEntityV2[] = (
    Array.isArray(parsed.entities) ? parsed.entities : []
  ).map((e: Record<string, unknown>, idx: number) => {
    const id = Number.isFinite(Number(e.id)) && Number(e.id) > 0 ? Number(e.id) : idx + 1;
    entityDetails.set(id, String(e.detail || ''));
    const bboxArr = Array.isArray(e.bbox) ? e.bbox.map(Number) : [0.4, 0.4, 0.1, 0.1];
    const velArr = Array.isArray(e.velocity) ? e.velocity.map(Number) : [0, 0];
    return {
      id,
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
      confidence: clamp(Number(e.confidence ?? 0.92), 0.1, 0.99),
    };
  });

  const sceneState: SceneState = {
    streamSeq: assignedSeq,
    quantizationBits: quantBits,
    camera: {
      pitchDeg: clamp(Number(parsed.camera?.pitchDeg ?? -30), -90, 90),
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
      lightingKelvin: clamp(Number(parsed.palette?.lightingKelvin ?? 5600), 2200, 10000),
    },
    structures,
    entities,
  };

  return {
    sceneState,
    sceneType: String(parsed.sceneType || 'optical_sensor'),
    summary: String(parsed.summary || 'Semantic scene state encoded.'),
    vantage: String(parsed.camera?.vantage || 'elevated'),
    structureLabels,
    entityDetails,
  };
}

function buildCapabilitiesManifest(): SemantLinkCapabilitiesManifest {
  return {
    service: 'semantlink-v2',
    codecVersion: 2,
    wireMagics: ['SL', 'SD', 'SA'],
    quantizationModes: [8, 12, 16],
    requiredHardwarePorts: ['camera-io', 'mic-io'],
    endpoints: {
      health: '/api/health',
      capabilities: '/api/semant/capabilities',
      encodeVisual: '/api/encode-visual',
      encodeDelta: '/api/encode-delta',
      encodeAudio: '/api/encode-reconstruct-audio',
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '18mb' }));

  // Allow Capacitor Android / iOS WebView apps to pair with this SemantLink relay server
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (
      origin &&
      (origin === 'https://localhost' ||
        origin === 'http://localhost' ||
        origin === 'capacitor://localhost' ||
        origin.startsWith('http://localhost:') ||
        origin.startsWith('http://127.0.0.1:'))
    ) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'SemantLink Edge Codec API',
      codecVersion: 2,
      wireMagics: ['SL', 'SD', 'SA'],
    });
  });

  // Strata CentralApplicationBrain discovery endpoint
  app.get('/api/semant/capabilities', (_req, res) => {
    res.json(buildCapabilitiesManifest());
  });

  // 1. Visual Semantic Encoder -> Bit-Packed SL Binary -> Symmetric Receiver Decode -> Deterministic SVG
  app.post('/api/encode-visual', async (req, res) => {
    const startTime = performance.now();
    try {
      const {
        imageBase64,
        mimeType = 'image/jpeg',
        width = 1280,
        height = 720,
        quantizationBits = 12,
        linkHint,
      } = req.body as {
        imageBase64?: string;
        mimeType?: string;
        width?: number;
        height?: number;
        quantizationBits?: QuantizationBits;
        linkHint?: StrataLinkHint;
      };

      if (!imageBase64 || typeof imageBase64 !== 'string') {
        return res.status(400).json({ error: 'Missing imageBase64 payload.' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({
          error: 'GEMINI_API_KEY is not configured. Check Settings > Secrets.',
        });
      }

      const requestedQuant: QuantizationBits = normalizeQuantizationBits(quantizationBits);
      const validQuant = selectAdaptiveQuantization(requestedQuant, linkHint);
      const cleanBase64 = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64;
      const measuredInputImageBytes = Buffer.byteLength(cleanBase64, 'base64');
      const assignedSeq = nextStreamSeq++;

      const extracted = await extractSceneDescriptors(cleanBase64, mimeType, validQuant, assignedSeq);

      // True symmetric binary round-trip (SL v2 + CRC-32 standalone envelope)
      encoderStore.applyDecodedKeyframe(extracted.sceneState);
      const encoded = encodeVisualFrame(extracted.sceneState, { envelope: 'crc32' });
      const decodedWrap = decodeVisualFrame(encoded.wireBytes, 'crc32');
      const decodedScene = receiverStore.applyDecodedKeyframe(decodedWrap.frame);

      // Pure receiver-side SVG reconstruction strictly from decoded binary bytes
      const semanticSvg = renderSceneSvg(decodedScene, { showLabels: false, showMotionVectors: true });

      const safeWidth = clamp(Math.round(Number(width) || 1280), 160, 7680);
      const safeHeight = clamp(Math.round(Number(height) || 720), 120, 4320);
      const rawRgbBytes = safeWidth * safeHeight * 3;

      const quantizationMetrics = computeSceneQuantizationMetrics(
        extracted.sceneState,
        decodedScene,
        safeWidth,
        safeHeight
      );

      // Build UI-compatible packet view strictly from DECODED wire state
      const packet: SemanticScenePacket = {
        packetId: `SL2-${String(assignedSeq).padStart(4, '0')}`,
        streamSeq: assignedSeq,
        timestampIso: new Date().toISOString(),
        sceneType: extracted.sceneType,
        summary: extracted.summary,
        camera: {
          vantage: extracted.vantage,
          pitchDeg: decodedScene.camera.pitchDeg,
          fovDeg: decodedScene.camera.fovDeg,
          horizonY: decodedScene.camera.horizonY,
        },
        palette: decodedScene.palette,
        structures: decodedScene.structures.map((s) => ({
          id: s.id,
          label: extracted.structureLabels.get(s.id) || s.kind,
          kind: s.kind,
          color: s.color,
          strokeWidth: s.strokeWidthPx,
          points: s.points,
        })) as SemanticStructure[],
        entities: decodedScene.entities.map((e) => ({
          id: `ent_${e.id}`,
          numericId: e.id,
          label: e.label,
          category: e.category,
          bbox: e.bbox,
          headingDeg: e.headingDeg,
          velocity: e.velocity,
          primaryColor: e.primaryColor,
          secondaryColor: e.secondaryColor,
          confidence: e.confidence,
          priority: e.priority,
          detail: extracted.entityDetails.get(e.id) || '',
        })) as SemanticEntity[],
      };

      const encodeLatencyMs = Math.round(performance.now() - startTime);
      const jsonPacketBytes = Buffer.byteLength(JSON.stringify(decodedScene), 'utf8');

      return res.json({
        packet,
        semanticSvg,
        reconstructedImageDataUrl: '',
        decoderModel: 'semantlink-v2-binary-receiver',
        codecVersion: 2,
        streamSeq: assignedSeq,
        crc32Verified: decodedWrap.crc32Verified,
        quantizationMetrics,
        metrics: {
          width: safeWidth,
          height: safeHeight,
          rawRgbBytes,
          estimatedJpegBytes: measuredInputImageBytes,
          measuredInputImageBytes,
          jsonPacketBytes,
          binarySsvBytes: encoded.payloadBytes.byteLength,
          fecProtectedBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          compressionVsRaw: Number((rawRgbBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)),
          compressionVsJpeg: Number(
            (measuredInputImageBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)
          ),
          encodeLatencyMs,
          binaryEncodeMs: encoded.encodeMs,
          decodeLatencyMs: decodedWrap.decodeMs,
          quantizationBits: validQuant,
        },
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
        packetSegments: encoded.segments,
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 2. Stateful Semantic Delta Encoder (T0 -> T1) -> Binary SD -> Receiver Mutation -> Deterministic SVG
  app.post('/api/encode-delta', async (req, res) => {
    const startTime = performance.now();
    try {
      const {
        frameABase64,
        frameAMimeType = 'image/jpeg',
        frameBBase64,
        frameBMimeType = 'image/jpeg',
        width = 1280,
        height = 720,
        quantizationBits = 12,
        baseKeyframeSeq,
        linkHint,
      } = req.body as {
        frameABase64?: string;
        frameAMimeType?: string;
        frameBBase64?: string;
        frameBMimeType?: string;
        width?: number;
        height?: number;
        quantizationBits?: QuantizationBits;
        baseKeyframeSeq?: number;
        linkHint?: StrataLinkHint;
      };

      if (!frameABase64 || !frameBBase64) {
        return res.status(400).json({ error: 'Both Frame A and Frame B are required for delta encoding.' });
      }
      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured. Check Settings > Secrets.' });
      }

      const requestedQuant: QuantizationBits = normalizeQuantizationBits(quantizationBits);
      const validQuant = selectAdaptiveQuantization(requestedQuant, linkHint);
      const cleanA = frameABase64.includes(',') ? frameABase64.split(',')[1] : frameABase64;
      const cleanB = frameBBase64.includes(',') ? frameBBase64.split(',')[1] : frameBBase64;
      const measuredFrameBBytes = Buffer.byteLength(cleanB, 'base64');

      // Ensure receiver has a cached T0 keyframe state (auto-seeds T0 once if user started on Delta tab)
      let baseState =
        typeof baseKeyframeSeq === 'number'
          ? encoderStore.getState(baseKeyframeSeq)
          : encoderStore.getLatestState();

      if (!baseState) {
        const keySeq = nextStreamSeq++;
        const extractedT0 = await extractSceneDescriptors(cleanA, frameAMimeType, validQuant, keySeq);
        encoderStore.applyDecodedKeyframe(extractedT0.sceneState);
        const keyWire = encodeVisualFrame(extractedT0.sceneState, { envelope: 'crc32' });
        baseState = receiverStore.ingestVisualWire(keyWire.wireBytes, 'crc32');
      }

      const cachedSummary = JSON.stringify(
        baseState.entities.map((e) => ({
          id: e.id,
          label: e.label,
          category: e.category,
          bbox: e.bbox,
          primaryColor: e.primaryColor,
        }))
      );

      const prompt = `You are a Stateful Semantic Delta Encoder comparing Frame T0 (first image) and Frame T1 (second image).
Cached Receiver T0 Entities: ${cachedSummary}
Encode ONLY mathematical semantic changes against the cached T0 entity IDs (NO SVG output):
1) Identify entities that moved, entered (use new integer entityId >= 100), exited, or state_changed. Provide matching numeric entityId, label, action, category, priority, nextBbox [x,y,w,h], headingDeg, velocity [vx,vy], primaryColor, secondaryColor, confidence, and brief note.
2) Estimate unchangedAreaPct (0..100), lightingShiftKelvin (-2000..2000), cameraPan [dx, dy] (-1..1), and summary.`;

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
              summary: { type: Type.STRING },
              unchangedAreaPct: { type: Type.NUMBER },
              lightingShiftKelvin: { type: Type.NUMBER },
              cameraPan: {
                type: Type.ARRAY,
                items: { type: Type.NUMBER },
              },
              ops: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    entityId: { type: Type.INTEGER },
                    label: { type: Type.STRING },
                    action: { type: Type.STRING },
                    category: { type: Type.STRING },
                    priority: { type: Type.STRING },
                    nextBbox: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    headingDeg: { type: Type.NUMBER },
                    velocity: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                    primaryColor: { type: Type.STRING },
                    secondaryColor: { type: Type.STRING },
                    confidence: { type: Type.NUMBER },
                    note: { type: Type.STRING },
                  },
                  required: ['entityId', 'label', 'action', 'nextBbox', 'note'],
                },
              },
            },
            required: ['summary', 'unchangedAreaPct', 'lightingShiftKelvin', 'cameraPan', 'ops'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim());
      const assignedSeq = nextStreamSeq++;
      const notesById = new Map<number, string>();
      const baseEntitiesById = new Map(baseState.entities.map((e) => [e.id, e]));

      const ops: DeltaEntityOpV2[] = (Array.isArray(parsed.ops) ? parsed.ops : []).map(
        (c: Record<string, unknown>, idx: number) => {
          const entityId = Number.isFinite(Number(c.entityId)) ? Number(c.entityId) : idx + 1;
          notesById.set(entityId, String(c.note || ''));
          const prevEnt = baseEntitiesById.get(entityId);
          const next = Array.isArray(c.nextBbox) ? c.nextBbox.map(Number) : [0.45, 0.35, 0.08, 0.08];
          const vel = Array.isArray(c.velocity) ? c.velocity.map(Number) : [0, 0];
          const action = ['moved', 'entered', 'exited', 'state_changed'].includes(String(c.action))
            ? (String(c.action) as DeltaEntityOpV2['action'])
            : 'moved';
          return {
            entityId,
            action,
            category: ENTITY_CAT_SET.has(String(c.category) as EntityCategory)
              ? (String(c.category) as EntityCategory)
              : prevEnt?.category ?? 'other',
            priority: PRIORITY_SET.has(String(c.priority) as EntityPriority)
              ? (String(c.priority) as EntityPriority)
              : prevEnt?.priority ?? 'high',
            nextBbox: [
              clamp(next[0] ?? 0, 0, 1),
              clamp(next[1] ?? 0, 0, 1),
              clamp(next[2] ?? 0.08, 0.01, 1),
              clamp(next[3] ?? 0.08, 0.01, 1),
            ],
            headingDeg: Number.isFinite(Number(c.headingDeg))
              ? Number(c.headingDeg)
              : prevEnt?.headingDeg ?? 0,
            velocity: [clamp(vel[0] ?? 0, -1, 1), clamp(vel[1] ?? 0, -1, 1)],
            primaryColor: String(c.primaryColor || prevEnt?.primaryColor || '#0284c7'),
            secondaryColor: String(c.secondaryColor || prevEnt?.secondaryColor || '#f8fafc'),
            confidence: clamp(Number(c.confidence ?? 0.92), 0.1, 1),
            label: String(c.label || prevEnt?.label || `Object ${entityId}`).slice(0, 20),
          };
        }
      );

      const camPanArr = Array.isArray(parsed.cameraPan) ? parsed.cameraPan.map(Number) : [0, 0];
      const deltaFrame: VisualDeltaV2 = {
        streamSeq: assignedSeq,
        baseKeyframeSeq: baseState.streamSeq,
        quantizationBits: validQuant,
        unchangedAreaPct: clamp(Number(parsed.unchangedAreaPct ?? 82), 0, 99.5),
        lightingShiftKelvin: clamp(Number(parsed.lightingShiftKelvin ?? 0), -2000, 2000),
        cameraPan: [clamp(camPanArr[0] ?? 0, -1, 1), clamp(camPanArr[1] ?? 0, -1, 1)],
        ops,
      };

      // True binary SD encode -> CRC-32 decode -> stateful receiver SceneStateStore mutation -> SVG
      const encoded = encodeDeltaFrame(deltaFrame, { envelope: 'crc32' });
      const decodedWrap = decodeDeltaFrame(encoded.wireBytes, 'crc32');
      const mutatedReceiverState = receiverStore.applyDecodedDelta(decodedWrap.frame);
      encoderStore.applyDecodedDelta(deltaFrame);
      const reconstructedSvg = renderSceneSvg(mutatedReceiverState, {
        showLabels: false,
        showMotionVectors: true,
      });

      const uiChanges: DeltaEntityChange[] = decodedWrap.frame.ops.map((op) => {
        const prev = baseEntitiesById.get(op.entityId);
        const prevBbox: [number, number, number, number] = prev ? prev.bbox : op.nextBbox;
        return {
          id: `ent_${op.entityId}`,
          numericId: op.entityId,
          label: op.label || prev?.label || `Entity ${op.entityId}`,
          action: op.action,
          prevBbox,
          nextBbox: op.nextBbox,
          deltaVec: [
            Number((op.nextBbox[0] - prevBbox[0]).toFixed(4)),
            Number((op.nextBbox[1] - prevBbox[1]).toFixed(4)),
          ],
          deltaHeadingDeg: Number((op.headingDeg - (prev?.headingDeg ?? 0)).toFixed(1)),
          color: op.action === 'moved' ? prev?.primaryColor ?? '#0284c7' : op.primaryColor,
          note: notesById.get(op.entityId) || '',
        };
      });

      const deltaPacket = {
        deltaId: `SD2-${String(assignedSeq).padStart(4, '0')}`,
        streamSeq: assignedSeq,
        baseKeyframeSeq: baseState.streamSeq,
        summary: String(parsed.summary || 'Stateful semantic delta applied to cached T0 scene.'),
        unchangedAreaPct: decodedWrap.frame.unchangedAreaPct,
        lightingShiftKelvin: decodedWrap.frame.lightingShiftKelvin,
        cameraPan: decodedWrap.frame.cameraPan,
        changes: uiChanges,
      };

      const safeWidth = clamp(Math.round(Number(width) || 1280), 160, 7680);
      const safeHeight = clamp(Math.round(Number(height) || 720), 120, 4320);
      const rawFrameBBytes = safeWidth * safeHeight * 3;
      const jsonDeltaBytes = Buffer.byteLength(JSON.stringify(decodedWrap.frame), 'utf8');

      return res.json({
        deltaPacket,
        reconstructedSvg,
        reconstructedImageDataUrl: '',
        decoderModel: 'semantlink-v2-stateful-delta-receiver',
        codecVersion: 2,
        crc32Verified: decodedWrap.crc32Verified,
        metrics: {
          rawFrameBBytes,
          estimatedH264PFrameBytes: measuredFrameBBytes,
          measuredFrameBBytes,
          jsonDeltaBytes,
          binaryDeltaBytes: encoded.payloadBytes.byteLength,
          fecProtectedBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          compressionVsRaw: Number((rawFrameBBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)),
          compressionVsH264: Number(
            (measuredFrameBBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)
          ),
          encodeLatencyMs: Math.round(performance.now() - startTime),
          decodeLatencyMs: decodedWrap.decodeMs,
        },
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 3. Audio Semantic Codec -> Bit-Packed SA Binary -> Symmetric Decode -> Synthesize strictly from decoded SA
  app.post('/api/encode-reconstruct-audio', async (req, res) => {
    const startTime = performance.now();
    try {
      const {
        mode = 'preset',
        audioBase64,
        mimeType = 'audio/webm',
        durationSec = 5.5,
        scriptText,
        presetStyle,
        preferredVoice,
      } = req.body as {
        mode?: 'mic' | 'preset';
        audioBase64?: string;
        mimeType?: string;
        durationSec?: number;
        scriptText?: string;
        presetStyle?: string;
        preferredVoice?: VoiceProfile;
      };

      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: 'GEMINI_API_KEY is not configured. Check Settings > Secrets.' });
      }

      let sourceTranscript = (scriptText || '').trim();
      let measuredSourceAudioBytes: number | null = null;

      if (mode === 'mic') {
        if (!audioBase64) {
          return res.status(400).json({ error: 'No audio recording was supplied.' });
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
          return res.status(422).json({
            error: 'No intelligible speech detected in the recording. Please speak clearly and try again.',
          });
        }
      } else if (!sourceTranscript) {
        return res.status(400).json({ error: 'Provide either a script or an audio recording.' });
      }

      const semanticRes = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: `You are an Edge Semantic Audio Encoder. Compress this voice transmission into a compact Semantic Speech Packet for an ultra-low-bitrate wireless link.
Preserve every critical operational fact verbatim while stripping hesitation fillers, and assign an appropriate prosodyStyle and voiceName from [Kore, Puck, Charon, Fenrir, Zephyr].
${presetStyle ? `Requested style hint: ${presetStyle}` : ''}
${preferredVoice ? `Preferred voice: ${preferredVoice}` : ''}

Input utterance: "${sourceTranscript}"`,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              meaningText: { type: Type.STRING },
              intent: { type: Type.STRING },
              prosodyStyle: { type: Type.STRING },
              voiceName: { type: Type.STRING },
              urgency: { type: Type.STRING },
              speakingRateWpm: { type: Type.NUMBER },
              backgroundNoiseSuppressedDb: { type: Type.NUMBER },
            },
            required: [
              'meaningText',
              'intent',
              'prosodyStyle',
              'voiceName',
              'urgency',
              'speakingRateWpm',
              'backgroundNoiseSuppressedDb',
            ],
          },
        },
      });

      const semParsed = JSON.parse((semanticRes.text ?? '{}').trim());
      const chosenVoice: VoiceProfile = ALLOWED_VOICES.includes(preferredVoice as VoiceProfile)
        ? (preferredVoice as VoiceProfile)
        : ALLOWED_VOICES.includes(semParsed.voiceName)
          ? semParsed.voiceName
          : 'Kore';

      const urgency: UrgencyLevel = ['routine', 'elevated', 'critical'].includes(semParsed.urgency)
        ? semParsed.urgency
        : 'elevated';

      const assignedSeq = nextStreamSeq++;
      const wireAudioFrame: AudioFrameV2 = {
        streamSeq: assignedSeq,
        voiceName: chosenVoice,
        urgency,
        speakingRateWpm: clamp(Number(semParsed.speakingRateWpm ?? 145), 60, 240),
        noiseSuppressedDb: clamp(Number(semParsed.backgroundNoiseSuppressedDb ?? 24), 0, 60),
        prosodyStyle: String(semParsed.prosodyStyle || presetStyle || 'Clear radio controller').slice(0, 36),
        meaningText: String(semParsed.meaningText || sourceTranscript).slice(0, 500),
      };

      // Symmetric SA binary encode -> CRC-32 verify & decode -> TTS strictly from decoded wire frame
      const encoded = encodeAudioFrame(wireAudioFrame, { envelope: 'crc32' });
      const decoded = decodeAudioFrame(encoded.wireBytes, 'crc32');

      const ttsResponse = await ttsAi.models.generateContent({
        model: 'gemini-3.8-flash-lite-tts',
        contents: [
          {
            role: 'user',
            parts: [
              {
                text: decoded.frame.meaningText,
                speechMetadata: {
                  style: decoded.frame.prosodyStyle,
                },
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
        return res.status(502).json({
          error: 'Receiver TTS synthesizer did not return an audio waveform. Please retry.',
        });
      }

      const packet: AudioSemanticPacket = {
        packetId: `SA2-${String(assignedSeq).padStart(4, '0')}`,
        streamSeq: assignedSeq,
        meaningText: decoded.frame.meaningText,
        intent: String(semParsed.intent || 'operational_voice'),
        prosodyStyle: decoded.frame.prosodyStyle,
        voiceName: decoded.frame.voiceName,
        urgency: decoded.frame.urgency,
        speakingRateWpm: decoded.frame.speakingRateWpm,
        backgroundNoiseSuppressedDb: decoded.frame.noiseSuppressedDb,
      };

      const words = decoded.frame.meaningText.split(/\s+/).filter(Boolean).length;
      const effectiveDurationSec =
        mode === 'mic'
          ? clamp(Number(durationSec) || 4.0, 1.0, 60.0)
          : clamp(Number(((words / (decoded.frame.speakingRateWpm / 60)) * 1.05).toFixed(2)), 2.2, 30.0);

      const rawPcmBytes = Math.round(effectiveDurationSec * 32000);
      const conventionalCodecBytes =
        measuredSourceAudioBytes ?? Math.round(effectiveDurationSec * 3000);
      const semanticBitrateKbps = Number(
        ((encoded.wireBytes.byteLength * 8) / effectiveDurationSec / 1000).toFixed(3)
      );
      const capacityMultiplier = Number(
        Math.min(48, Math.max(4, conventionalCodecBytes / Math.max(1, encoded.wireBytes.byteLength))).toFixed(1)
      );

      return res.json({
        packet,
        reconstructedAudioBase64: base64Audio,
        reconstructedMimeType: audioPart?.inlineData?.mimeType || 'audio/wav',
        codecVersion: 2,
        crc32Verified: decoded.crc32Verified,
        metrics: {
          durationSec: effectiveDurationSec,
          rawPcmBytes,
          conventionalCodecBytes,
          measuredSourceAudioBytes,
          semanticBinaryBytes: encoded.payloadBytes.byteLength,
          fecProtectedBytes: encoded.wireBytes.byteLength,
          strataFramedBytes: encoded.strataFramedBytes,
          rawBitrateKbps: 256,
          semanticBitrateKbps,
          compressionVsRaw: Number((rawPcmBytes / Math.max(1, encoded.wireBytes.byteLength)).toFixed(1)),
          capacityMultiplier,
          encodeLatencyMs: Math.round(performance.now() - startTime),
          decodeLatencyMs: decoded.decodeMs,
        },
        binaryBase64: Buffer.from(encoded.wireBytes).toString('base64'),
        binaryHex: bytesToHex(encoded.wireBytes),
      });
    } catch (err) {
      const apiErr = getApiErrorPayload(err);
      return res.status(apiErr.status).json({ error: apiErr.message });
    }
  });

  // 4. Pure Binary Receiver Endpoint (Zero Gemini Calls; directly consumes SL/SD/SA frames from Strata)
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

  // 5. Strata Multipath Transport Bridge (Local STRA Concentrator or Live Remote Strata Server)
  app.get('/api/strata-bridge/status', (_req, res) => {
    return res.json(strataBridge.getStatus());
  });

  app.post('/api/strata-bridge/connect', async (req, res) => {
    try {
      const { mode = 'local', strataUrl, cid, token } = req.body as {
        mode?: StrataBridgeMode;
        strataUrl?: string;
        cid?: string;
        token?: string;
      };
      const status = await strataBridge.connect({
        mode: mode === 'remote' ? 'remote' : 'local',
        strataUrl,
        cid,
        token,
      });
      return res.json(status);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to connect Strata bridge.';
      return res.status(400).json({ error: msg, status: strataBridge.getStatus() });
    }
  });

  app.post('/api/strata-bridge/disconnect', (_req, res) => {
    return res.json(strataBridge.disconnect());
  });

  app.post('/api/strata-bridge/path-toggle', (req, res) => {
    const slot = Number(req.body?.slot);
    if (slot !== 0 && slot !== 1 && slot !== 2) {
      return res.status(400).json({ error: 'Invalid Strata path slot (expected 0, 1, or 2).' });
    }
    return res.json(strataBridge.togglePath(slot));
  });

  app.post('/api/strata-bridge/transmit', async (req, res) => {
    try {
      const {
        binaryBase64,
        binaryHex,
        envelope = 'crc32',
        policy = 'mirror',
        streamSeq,
        simulatePathDrop = false,
        safetyLayer,
        clientFrameId,
        radioTransport,
      } = req.body as {
        binaryBase64?: string;
        binaryHex?: string;
        envelope?: WireEnvelopeKind;
        policy?: StrataDispatchPolicy;
        streamSeq?: number;
        simulatePathDrop?: boolean;
        clientFrameId?: string;
        radioTransport?: string;
        safetyLayer?: {
          microThumbnailDataUrl: string;
          microThumbnailBytes: number;
          anomalies: Array<{
            id: string;
            bbox: [number, number, number, number];
            score: number;
            reason: string;
          }>;
          coveragePct: number;
        };
      };

      let wireBytes: Uint8Array;
      if (binaryBase64) {
        wireBytes = new Uint8Array(Buffer.from(binaryBase64, 'base64'));
      } else if (binaryHex) {
        wireBytes = hexToBytes(binaryHex);
      } else {
        return res.status(400).json({ error: 'Provide binaryBase64 or binaryHex SemantLink frame.' });
      }

      const result = await strataBridge.transmitSemanticPayload({
        rawOrEnvelopedBytes: wireBytes,
        envelope: envelope === 'raw' ? 'raw' : 'crc32',
        policy: policy === 'fec' ? 'fec' : 'mirror',
        streamSeq: typeof streamSeq === 'number' ? streamSeq : undefined,
        simulatePathDrop: Boolean(simulatePathDrop),
        safetyLayer,
        clientFrameId: typeof clientFrameId === 'string' ? clientFrameId : undefined,
        radioTransport: typeof radioTransport === 'string' ? radioTransport : undefined,
      });
      return res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Strata transmission failed.';
      return res.status(400).json({ error: msg, status: strataBridge.getStatus() });
    }
  });

  app.post('/api/strata-bridge/self-test', async (_req, res) => {
    try {
      const result = await strataBridge.runSelfTest();
      return res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Strata self-test failed.';
      return res.status(500).json({ error: msg, status: strataBridge.getStatus() });
    }
  });

  app.post('/api/strata-bridge/encryption', (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      return res.json(strataBridge.configureEncryption(enabled, passphrase));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update encryption settings.';
      return res.status(400).json({ error: msg, status: strataBridge.getStatus() });
    }
  });

  // Two-Device Live Receiver: issue short-lived ticket (never puts passphrase in URL query logs)
  app.post('/api/strata-bridge/receiver-auth', (req, res) => {
    try {
      const cid = typeof req.body?.cid === 'string' ? req.body.cid : '';
      const passphrase = typeof req.body?.passphrase === 'string' ? req.body.passphrase : undefined;
      const allowSessionRefresh = Boolean(req.body?.allowSessionRefresh);
      const issued = strataBridge.issueReceiverTicket(cid, passphrase, allowSessionRefresh);
      return res.json(issued);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Receiver authentication failed.';
      return res.status(401).json({ error: msg });
    }
  });

  // Two-Device Live Receiver: real-time Server-Sent Events stream of verified SL/SD/SA frames
  app.get('/api/strata-bridge/events', (req, res) => {
    const ticket = String(req.query.ticket || '').trim();
    if (!ticket) {
      return res.status(401).json({ error: 'Missing receiver session ticket.' });
    }

    let sub: ReturnType<typeof strataBridge.subscribeReceiver>;
    try {
      sub = strataBridge.subscribeReceiver(ticket, (event) => {
        res.write(`event: frame\ndata: ${JSON.stringify(event)}\n\n`);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unauthorized receiver ticket.';
      return res.status(401).json({ error: msg });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // Send authoritative initial sync state right on connect
    res.write(`event: init\ndata: ${JSON.stringify(sub.init)}\n\n`);

    const keepalive = setInterval(() => {
      res.write(`: keepalive ${Date.now()}\n\n`);
    }, 15000);

    req.on('close', () => {
      clearInterval(keepalive);
      sub.unsubscribe();
    });
  });

  // Contract v1.1.0 Receiver -> Sender PLI (Picture Loss Indication) backchannel (ticket-authorized + 500ms rate-limited)
  app.post('/api/strata-bridge/pli', async (req, res) => {
    const authHeader = String(req.headers.authorization || '');
    const bearerTicket = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const ticket =
      bearerTicket ||
      String(req.headers['x-receiver-ticket'] || '').trim() ||
      (typeof req.body?.ticket === 'string' ? req.body.ticket.trim() : '');
    if (!ticket) {
      return res.status(401).json({ error: 'Missing receiver session ticket for PLI request.' });
    }
    const streamId = Number(req.body?.streamId ?? SEMANTIC_STREAM_DEFAULT_ID);
    const missingBaseSeq = Number(req.body?.missingBaseSeq ?? 0);
    const lastGoodSeq = Number(req.body?.lastGoodSeq ?? 0);
    const rawReason = String(req.body?.reason || 'missing-keyframe');
    const reason =
      rawReason === 'decode-error' || rawReason === 'late-join' ? rawReason : 'missing-keyframe';

    const result = await strataBridge.handleReceiverPli(ticket, {
      streamId,
      missingBaseSeq,
      lastGoodSeq,
      reason,
    });
    return res.status(result.status).json(result);
  });

  // Canonical Integration Contract v1.1.0 discovery metadata
  app.get('/api/strata-bridge/contract', (_req, res) => {
    return res.json({
      contractVersion: INTEGRATION_CONTRACT_VERSION,
      reservedSemanticStreamIds: {
        min: SEMANTIC_STREAM_MIN_ID,
        max: SEMANTIC_STREAM_MAX_ID,
        default: SEMANTIC_STREAM_DEFAULT_ID,
      },
      quantizationBitsSupported: [8, 12, 16],
      seV1HeaderBytes: 32,
      slidingWindow: {
        maxFrames: SEMANTIC_WINDOW_MAX_FRAMES,
        maxBytes: SEMANTIC_WINDOW_MAX_BYTES,
        maxFecBlocks: SEMANTIC_FEC_MAX_BLOCKS,
      },
      pliMinIntervalMs: PLI_MIN_INTERVAL_MS,
    });
  });

  // Mount Vite dev middleware in development, or serve built dist/ in production
  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(__dirname, 'dist');

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SemantLink v2 server listening on http://0.0.0.0:${PORT}`);
    const envStrataUrl = (process.env.STRATA_URL || '').trim();
    const envStrataPassphrase = (process.env.STRATA_PASSPHRASE || '').trim();
    if (envStrataUrl || envStrataPassphrase) {
      strataBridge.startAutoBindRemote({
        strataUrl: envStrataUrl,
        cid: (process.env.STRATA_CID || '').trim() || undefined,
        token: (process.env.STRATA_TOKEN || '').trim() || undefined,
        passphrase: envStrataPassphrase || undefined,
      });
    }
  });
}

startServer();
