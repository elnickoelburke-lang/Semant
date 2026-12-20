/**
 * Stage 3 Reproducible SemantLink v2 <-> Strata Wire Benchmark Suite.
 *
 * Measures REAL file sizes on disk (`src/assets/images/*.jpg`), exact SL/SD/SA binary
 * payload bytes, exact 36-byte STRA framing overhead, MIRROR_DUP / XOR-FEC recovery
 * overhead under simulated path drops, encode/decode CPU latency, and Entity IoU.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeSceneQuantizationMetrics,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  renderSceneSvg,
  selectAdaptiveQuantization,
} from '../packages/semantlink-core/index.ts';
import type { AudioFrameV2, QuantizationBits, SceneState, VisualDeltaV2 } from '../packages/semantlink-core/index.ts';
import {
  STRATA_HEADER_SIZE,
  StrataFrameType,
  StrataPathSlot,
  StrataSemanticStreamReceiver,
  buildMirroredSemanticStrataFrames,
  encodeStrataFecBlock,
  encodeStrataFrame,
} from '../strata-integration/strataWireCompat.ts';
import { buildStrataLinkHint } from '../strata-integration/StrataSemanticAdapter.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const IMAGES_DIR = path.resolve(__dirname, '../../src/assets/images');

interface AssetBenchCase {
  name: string;
  fileName: string;
  scene: SceneState;
}

const CASES: AssetBenchCase[] = [
  {
    name: 'Drone Highway T0',
    fileName: 'drone_highway_t0_1797110399317.jpg',
    scene: {
      streamSeq: 1,
      quantizationBits: 12,
      camera: { pitchDeg: -34, fovDeg: 70, horizonY: 0.22 },
      palette: {
        skyTop: '#bae6fd',
        skyBottom: '#f1f5f9',
        groundPrimary: '#64748b',
        groundSecondary: '#334155',
        surfacePrimary: '#475569',
        accent: '#f59e0b',
        lightingKelvin: 5800,
      },
      structures: [
        {
          id: 1,
          kind: 'road',
          color: '#3f3f46',
          strokeWidthPx: 48,
          points: [
            [0.18, 0.96],
            [0.42, 0.56],
            [0.58, 0.22],
          ],
        },
      ],
      entities: [
        {
          id: 1,
          label: 'Cargo Semi A',
          category: 'vehicle',
          priority: 'critical',
          bbox: [0.34, 0.58, 0.12, 0.1],
          headingDeg: 35,
          velocity: [0.16, -0.24],
          primaryColor: '#dc2626',
          secondaryColor: '#f8fafc',
          confidence: 0.96,
        },
        {
          id: 2,
          label: 'Sedan B',
          category: 'vehicle',
          priority: 'high',
          bbox: [0.49, 0.41, 0.07, 0.06],
          headingDeg: 36,
          velocity: [0.14, -0.21],
          primaryColor: '#0284c7',
          secondaryColor: '#e2e8f0',
          confidence: 0.93,
        },
      ],
    },
  },
  {
    name: 'Urban Rescue Scene',
    fileName: 'urban_rescue_scene_1797110400624.jpg',
    scene: {
      streamSeq: 2,
      quantizationBits: 12,
      camera: { pitchDeg: -22, fovDeg: 64, horizonY: 0.28 },
      palette: {
        skyTop: '#cbd5e1',
        skyBottom: '#f8fafc',
        groundPrimary: '#475569',
        groundSecondary: '#1e293b',
        surfacePrimary: '#334155',
        accent: '#ef4444',
        lightingKelvin: 5200,
      },
      structures: [
        {
          id: 1,
          kind: 'crosswalk',
          color: '#f8fafc',
          strokeWidthPx: 14,
          points: [
            [0.2, 0.72],
            [0.82, 0.72],
          ],
        },
      ],
      entities: [
        {
          id: 1,
          label: 'Fire Engine 09',
          category: 'vehicle',
          priority: 'critical',
          bbox: [0.22, 0.46, 0.24, 0.18],
          headingDeg: 10,
          velocity: [0.02, 0],
          primaryColor: '#b91c1c',
          secondaryColor: '#fef08a',
          confidence: 0.97,
        },
        {
          id: 2,
          label: 'Medic Crew',
          category: 'person',
          priority: 'critical',
          bbox: [0.56, 0.58, 0.05, 0.12],
          headingDeg: 265,
          velocity: [-0.08, 0.01],
          primaryColor: '#eab308',
          secondaryColor: '#0f172a',
          confidence: 0.92,
        },
        {
          id: 3,
          label: 'Debris Hazard',
          category: 'hazard',
          priority: 'high',
          bbox: [0.68, 0.66, 0.11, 0.08],
          headingDeg: 0,
          velocity: [0, 0],
          primaryColor: '#ea580c',
          secondaryColor: '#fde047',
          confidence: 0.89,
        },
      ],
    },
  },
  {
    name: 'Robotics Lab Bench',
    fileName: 'robotics_lab_bench_1797110400241.jpg',
    scene: {
      streamSeq: 3,
      quantizationBits: 12,
      camera: { pitchDeg: -18, fovDeg: 58, horizonY: 0.2 },
      palette: {
        skyTop: '#e2e8f0',
        skyBottom: '#f8fafc',
        groundPrimary: '#64748b',
        groundSecondary: '#475569',
        surfacePrimary: '#1e293b',
        accent: '#0ea5e9',
        lightingKelvin: 4500,
      },
      structures: [
        {
          id: 1,
          kind: 'conveyor',
          color: '#334155',
          strokeWidthPx: 32,
          points: [
            [0.08, 0.68],
            [0.92, 0.68],
          ],
        },
      ],
      entities: [
        {
          id: 1,
          label: '6-DOF Arm',
          category: 'equipment',
          priority: 'critical',
          bbox: [0.38, 0.28, 0.22, 0.34],
          headingDeg: 0,
          velocity: [0.05, -0.04],
          primaryColor: '#0284c7',
          secondaryColor: '#e2e8f0',
          confidence: 0.98,
        },
        {
          id: 2,
          label: 'PCB Tray 02',
          category: 'marker',
          priority: 'high',
          bbox: [0.64, 0.56, 0.12, 0.09],
          headingDeg: 0,
          velocity: [0.12, 0],
          primaryColor: '#16a34a',
          secondaryColor: '#bbf7d0',
          confidence: 0.94,
        },
      ],
    },
  },
];

function runBenchmarks() {
  const cid = 'deadbeef01020304';
  const rows: Array<Record<string, string | number>> = [];

  // Verify Brain OperationalMode -> Adaptive Quantization mapping
  assert.equal(
    selectAdaptiveQuantization(16, buildStrataLinkHint('normal', 3)),
    16
  );
  assert.equal(
    selectAdaptiveQuantization(16, buildStrataLinkHint('congested', 2)),
    12
  );
  assert.equal(
    selectAdaptiveQuantization(12, buildStrataLinkHint('degraded', 1)),
    8
  );
  assert.equal(
    selectAdaptiveQuantization(16, buildStrataLinkHint('survival', 0)),
    8
  );

  for (const c of CASES) {
    const jpgPath = path.join(IMAGES_DIR, c.fileName);
    const stat = fs.statSync(jpgPath);
    const realJpgBytes = stat.size;
    assert.ok(realJpgBytes > 10000, `Expected real JPEG >10KB at ${jpgPath}`);

    for (const bits of [8, 12, 16] as QuantizationBits[]) {
      const scene: SceneState = { ...c.scene, quantizationBits: bits };
      const enc = encodeVisualFrame(scene, { envelope: 'raw' });
      const dec = decodeSemanticFrame(enc.wireBytes, 'raw');
      assert.equal(dec.magic, 'SL');
      if (dec.magic !== 'SL') continue;

      const iou = computeSceneQuantizationMetrics(scene, dec.frame, 1280, 720);
      const svg = renderSceneSvg(dec.frame);
      assert.ok(svg.includes('<svg'));

      const mirrored = buildMirroredSemanticStrataFrames(cid, 2, c.scene.streamSeq, scene, 'SL');
      const mirrorTotalWireBytes =
        mirrored.primaryFrame.byteLength + mirrored.secondaryMirrorFrame.byteLength;

      rows.push({
        Asset: `${c.name} (${bits}b)`,
        RealJpgB: realJpgBytes,
        SL_PayloadB: enc.payloadBytes.byteLength,
        STRA_SingleB: mirrored.primaryFrame.byteLength,
        STRA_Mirror2xB: mirrorTotalWireBytes,
        RatioVsJpg: `${(realJpgBytes / mirrored.primaryFrame.byteLength).toFixed(1)}x`,
        MeanIoU: iou.meanEntityIou,
        EncodeDecodeMs: `${(enc.encodeMs + dec.decodeMs).toFixed(2)}ms`,
      });
    }
  }

  // Delta T0 -> T1 benchmark against actual drone_highway_t1 JPEG on disk
  const t1JpgBytes = fs.statSync(path.join(IMAGES_DIR, 'drone_highway_t1_1797110399164.jpg')).size;
  const delta: VisualDeltaV2 = {
    streamSeq: 2,
    baseKeyframeSeq: 1,
    quantizationBits: 12,
    unchangedAreaPct: 91.5,
    lightingShiftKelvin: 0,
    cameraPan: [0.02, -0.01],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [0.39, 0.51, 0.12, 0.1],
        headingDeg: 36,
        velocity: [0.16, -0.24],
        primaryColor: '#dc2626',
        secondaryColor: '#f8fafc',
        confidence: 0.96,
        label: '',
      },
    ],
  };
  const sdEnc = encodeDeltaFrame(delta, { envelope: 'raw' });
  const sdStrata = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex: cid,
    streamId: 2,
    globalSeq: 2,
    blockId: 0,
    fecK: 0,
    shardIndex: 0,
    payload: sdEnc.payloadBytes,
  });
  rows.push({
    Asset: 'Drone Highway T1 (SD Delta)',
    RealJpgB: t1JpgBytes,
    SL_PayloadB: sdEnc.payloadBytes.byteLength,
    STRA_SingleB: sdStrata.byteLength,
    STRA_Mirror2xB: sdStrata.byteLength * 2,
    RatioVsJpg: `${(t1JpgBytes / sdStrata.byteLength).toFixed(1)}x`,
    MeanIoU: 1,
    EncodeDecodeMs: `${sdEnc.encodeMs.toFixed(2)}ms`,
  });

  // Audio SA + k=3 FEC recovery overhead benchmark
  const audio: AudioFrameV2 = {
    streamSeq: 5,
    voiceName: 'Kore',
    urgency: 'critical',
    speakingRateWpm: 155,
    noiseSuppressedDb: 28,
    prosodyStyle: 'Clear dispatch voice',
    meaningText: 'Responder Alpha moving to sector 4 north corridor.',
  };
  const saEnc = encodeAudioFrame(audio, { envelope: 'raw' });
  const fecBlock = encodeStrataFecBlock(1, [
    saEnc.payloadBytes,
    sdEnc.payloadBytes,
    sdEnc.payloadBytes,
  ]);
  const receiver = new StrataSemanticStreamReceiver(cid, 256);
  // Seed base keyframe 1 first
  receiver.ingestStrataFrame(
    encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: cid,
      streamId: 2,
      globalSeq: 1,
      blockId: 0,
      fecK: 0,
      shardIndex: 0,
      payload: encodeVisualFrame(CASES[0].scene).payloadBytes,
    })
  );
  // Drop shard 0 (SA frame), send shard 1 + shard 2 + parity
  receiver.ingestStrataFrame(
    encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: cid,
      streamId: 2,
      globalSeq: 101,
      blockId: 1,
      fecK: 3,
      shardIndex: 1,
      payload: fecBlock.dataShards[1].data,
      originalLen: fecBlock.dataShards[1].originalLen,
    })
  );
  receiver.ingestStrataFrame(
    encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.HTTP_FETCH,
      cidHex: cid,
      streamId: 2,
      globalSeq: 102,
      blockId: 1,
      fecK: 3,
      shardIndex: 2,
      payload: fecBlock.dataShards[2].data,
      originalLen: fecBlock.dataShards[2].originalLen,
    })
  );
  const rec = receiver.ingestStrataFrame(
    encodeStrataFrame({
      type: StrataFrameType.FEC_PARITY,
      pathSlot: StrataPathSlot.WS_SECONDARY,
      cidHex: cid,
      streamId: 2,
      globalSeq: 100,
      blockId: 1,
      fecK: 3,
      shardIndex: 3,
      payload: fecBlock.parityShard,
      originalLen: fecBlock.parityShard.byteLength,
    })
  );
  assert.equal(rec.fecRecoveredSeq, 100);
  assert.equal(saEnc.payloadBytes.byteLength + STRATA_HEADER_SIZE < 200, true);

  console.log('\n=== SemantLink v2 <-> Strata Wire Benchmark (Measured Real Assets & Frames) ===');
  console.table(rows);
  console.log(
    `Audio SA frame: ${saEnc.payloadBytes.byteLength}B payload + ${STRATA_HEADER_SIZE}B STRA = ${
      saEnc.payloadBytes.byteLength + STRATA_HEADER_SIZE
    }B wire (FEC k=3 shard #100 recovered cleanly).\n`
  );
}

runBenchmarks();
