import assert from 'node:assert/strict';
import {
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  renderSceneSvg,
} from '../packages/semantlink-core/index.ts';
import type { AudioFrameV2, SceneState, VisualDeltaV2 } from '../packages/semantlink-core/index.ts';
import {
  STRATA_HEADER_SIZE,
  StrataFrameType,
  StrataPathSlot,
  StrataSemanticStreamReceiver,
  buildMirroredSemanticStrataFrames,
  encodeStrataFecBlock,
  encodeStrataFrame,
} from '../strata-integration/strataWireCompat.ts';

const TEST_CID = 'a1b2c3d4e5f60718';

function sampleKeyScene(): SceneState {
  return {
    streamSeq: 1,
    quantizationBits: 12,
    camera: { pitchDeg: -30, fovDeg: 65, horizonY: 0.25 },
    palette: {
      skyTop: '#0f172a',
      skyBottom: '#38bdf8',
      groundPrimary: '#475569',
      groundSecondary: '#1e293b',
      surfacePrimary: '#334155',
      accent: '#f59e0b',
      lightingKelvin: 5600,
    },
    structures: [
      {
        id: 1,
        kind: 'road',
        color: '#27272a',
        strokeWidthPx: 38,
        points: [
          [0.15, 0.95],
          [0.48, 0.45],
          [0.62, 0.25],
        ],
      },
    ],
    entities: [
      {
        id: 1,
        label: 'Convoy Lead',
        category: 'vehicle',
        priority: 'critical',
        bbox: [0.32, 0.54, 0.14, 0.1],
        headingDeg: 45,
        velocity: [0.15, -0.2],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.95,
      },
    ],
  };
}

function testMirrorDupRecoveryZeroLossLatency() {
  const receiver = new StrataSemanticStreamReceiver(TEST_CID, 256);

  // 1. Keyframe SL sent via MIRROR_DUP across WS_PRIMARY + WS_SECONDARY; drop primary packet!
  const keyScene = sampleKeyScene();
  const mirroredKey = buildMirroredSemanticStrataFrames(TEST_CID, 3, 1, keyScene, 'SL');

  assert.equal(
    mirroredKey.primaryFrame.byteLength,
    mirroredKey.semanticBytes + STRATA_HEADER_SIZE
  );

  // Drop primaryFrame completely; deliver only secondaryMirrorFrame
  const r1 = receiver.ingestStrataFrame(mirroredKey.secondaryMirrorFrame);
  assert.equal(r1.ok, true);
  assert.equal(r1.duplicate, false);

  // If primary arrives late on Path 0 -> deduplicated cleanly without corrupting state
  const r1Late = receiver.ingestStrataFrame(mirroredKey.primaryFrame);
  assert.equal(r1Late.ok, true);
  assert.equal(r1Late.duplicate, true);
  assert.equal(receiver.duplicatesDeduped, 1);

  // Replaying identical (streamId, seq, type, pathSlot) rejected as anti-replay
  const r1Replay = receiver.ingestStrataFrame(mirroredKey.primaryFrame);
  assert.equal(r1Replay.ok, false);
  assert.equal(r1Replay.replayed, true);
  assert.equal(receiver.replaysRejected, 1);

  // 2. Audio SA burst via MIRROR_DUP (drop Path 2, keep Path 0)
  const audio: AudioFrameV2 = {
    streamSeq: 2,
    voiceName: 'Kore',
    urgency: 'critical',
    speakingRateWpm: 160,
    noiseSuppressedDb: 28,
    prosodyStyle: 'Clear command dispatch',
    meaningText: 'Convoy crossing sector 2 clear.',
  };
  const mirroredAudio = buildMirroredSemanticStrataFrames(TEST_CID, 3, 2, audio, 'SA');
  const r2 = receiver.ingestStrataFrame(mirroredAudio.primaryFrame);
  assert.equal(r2.ok, true);

  assert.equal(receiver.decodedFrames.length, 2);
  assert.equal(receiver.decodedFrames[1].magic, 'SA');
  if (receiver.decodedFrames[1].magic === 'SA') {
    assert.equal(receiver.decodedFrames[1].frame.meaningText, audio.meaningText);
  }
}

function testXorFecOutOfOrderRecoveryOnDeltaBurst() {
  const receiver = new StrataSemanticStreamReceiver(TEST_CID, 256);

  // First deliver SL keyframe seq=10
  const baseScene: SceneState = { ...sampleKeyScene(), streamSeq: 10 };
  const slPayload = encodeVisualFrame(baseScene).payloadBytes;
  const slStrata = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex: TEST_CID,
    streamId: 3,
    globalSeq: 10,
    blockId: 0,
    fecK: 1,
    shardIndex: 0,
    payload: slPayload,
  });
  assert.equal(receiver.ingestStrataFrame(slStrata).ok, true);

  // Burst of 3 SD deltas (seq 11, 12, 13) protected by k=3 XOR-FEC (blockId=7)
  const deltas: VisualDeltaV2[] = [11, 12, 13].map((seq, i) => ({
    streamSeq: seq,
    baseKeyframeSeq: 10,
    quantizationBits: 12,
    unchangedAreaPct: 90,
    lightingShiftKelvin: 0,
    cameraPan: [0, 0],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [0.32 + (i + 1) * 0.05, 0.54 - (i + 1) * 0.04, 0.14, 0.1],
        headingDeg: 45,
        velocity: [0.15, -0.2],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.96,
        label: '',
      },
    ],
  }));

  const sdPayloads = deltas.map((d) => encodeDeltaFrame(d).payloadBytes);
  const fecBlock = encodeStrataFecBlock(7, sdPayloads);

  const shard0Frame = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex: TEST_CID,
    streamId: 3,
    globalSeq: 11,
    blockId: 7,
    fecK: 3,
    shardIndex: 0,
    payload: fecBlock.dataShards[0].data,
    originalLen: fecBlock.dataShards[0].originalLen,
  });

  // Note: shard1 (seq 12) will be DROPPED on the simulated lossy path!
  const shard2Frame = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_SECONDARY,
    cidHex: TEST_CID,
    streamId: 3,
    globalSeq: 13,
    blockId: 7,
    fecK: 3,
    shardIndex: 2,
    payload: fecBlock.dataShards[2].data,
    originalLen: fecBlock.dataShards[2].originalLen,
  });

  // Intentionally set FEC_PARITY globalSeq = 14 (NOT baseSeq=11!) AND deliver it FIRST
  // to test our fix for Strata's early-arrival FEC_PARITY baseSeq race!
  const parityFrame = encodeStrataFrame({
    type: StrataFrameType.FEC_PARITY,
    pathSlot: StrataPathSlot.HTTP_FETCH,
    cidHex: TEST_CID,
    streamId: 3,
    globalSeq: 14,
    blockId: 7,
    fecK: 3,
    shardIndex: 3,
    payload: fecBlock.parityShard,
    originalLen: fecBlock.parityShard.byteLength,
  });

  // Deliver out of order: parity (seq 14) -> shard0 (seq 11) -> shard2 (seq 13); shard1 (seq 12) lost!
  const pRes = receiver.ingestStrataFrame(parityFrame);
  assert.equal(pRes.ok, true);
  assert.equal(pRes.fecRecoveredSeq, null);

  const s0Res = receiver.ingestStrataFrame(shard0Frame);
  assert.equal(s0Res.ok, true);
  assert.equal(s0Res.fecRecoveredSeq, null);

  const s2Res = receiver.ingestStrataFrame(shard2Frame);
  assert.equal(s2Res.ok, true);
  // Missing shard1 (seq 12) MUST be recovered mathematically right here!
  assert.equal(s2Res.fecRecoveredSeq, 12);
  assert.equal(receiver.fecRecoveredShards, 1);

  const stateAt12 = receiver.sceneStore.getState(12);
  assert.ok(stateAt12, 'Recovered delta seq=12 should be applied to SceneStateStore');
  assert.ok(Math.abs(stateAt12.entities[0].bbox[0] - 0.42) < 0.002);

  const svg = renderSceneSvg(stateAt12, { showLabels: true });
  assert.ok(svg.includes('Convoy Lead'));
}

function testSlidingWindowContinuousStream() {
  const receiver = new StrataSemanticStreamReceiver(TEST_CID, 256);
  const key = sampleKeyScene();
  const keyBytes = encodeVisualFrame(key).payloadBytes;

  // Send 1,500 continuous frames (> Strata's old 1,200 MAX_CHUNKS_PER_STREAM cap)
  for (let seq = 1; seq <= 1500; seq++) {
    const frame = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: (seq % 3) as 0 | 1 | 2,
      cidHex: TEST_CID,
      streamId: 3,
      globalSeq: seq,
      blockId: 0,
      fecK: 1,
      shardIndex: 0,
      payload: keyBytes,
    });
    const res = receiver.ingestStrataFrame(frame);
    assert.equal(res.ok, true, `Frame ${seq} failed: ${res.error}`);
  }
  assert.equal(receiver.totalFramesIn, 1500);
}

testMirrorDupRecoveryZeroLossLatency();
testXorFecOutOfOrderRecoveryOnDeltaBurst();
testSlidingWindowContinuousStream();
console.log('ALL STRATA <-> SEMANTLINK-V2 E2E INTEGRATION TESTS PASSED (3 suites)');
