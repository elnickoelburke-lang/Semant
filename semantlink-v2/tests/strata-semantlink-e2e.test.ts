import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SceneStateStore,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  hexToBytes,
  renderSceneSvg,
  selectAdaptiveQuantization,
} from '../packages/semantlink-core/index.ts';
import type { AudioFrameV2, SceneState, VisualDeltaV2 } from '../packages/semantlink-core/index.ts';
import {
  STRATA_HEADER_SIZE,
  StrataFrameType,
  StrataPathSlot,
  StrataSemanticStreamReceiver,
  buildMirroredSemanticStrataFrames,
  detectSemanticMagic,
  encodeStrataFecBlock,
  encodeStrataFrame,
} from '../strata-integration/strataWireCompat.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  SEMANTIC_FEC_MAX_BLOCKS,
  SEMANTIC_STREAM_DEFAULT_ID,
  buildStrataLinkHint,
  isValidSemanticStreamId,
  normalizeStrataPliMessage,
  normalizeStrataSemanticFrameMessage,
  normalizeStrataTelemetryMessage,
} from '../strata-integration/StrataSemanticAdapter.ts';
import type { GoldenFixturesBundle } from '../strata-integration/golden-fixtures.ts';
import { decryptWirePayload } from '../../src/lib/wireCrypto.ts';
import { StrataBridgeController } from '../../src/lib/strataBridgeServer.ts';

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

function testPinnedKeyframeSurvives300DeltasAndReconnection() {
  const receiver = new StrataSemanticStreamReceiver(TEST_CID, 256);

  // Deliver SL keyframe seq=1
  const key = sampleKeyScene();
  const keyBytes = encodeVisualFrame(key).payloadBytes;
  const keyFrame = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex: TEST_CID,
    streamId: SEMANTIC_STREAM_DEFAULT_ID,
    globalSeq: 1,
    blockId: 0,
    fecK: 1,
    shardIndex: 0,
    payload: keyBytes,
  });
  assert.equal(receiver.ingestStrataFrame(keyFrame).ok, true);

  // Send 300 consecutive SD deltas (> 256-frame sliding window) with FEC blocks
  for (let i = 1; i <= 300; i++) {
    const seq = i + 1;
    const delta: VisualDeltaV2 = {
      streamSeq: seq,
      baseKeyframeSeq: 1,
      quantizationBits: 12,
      unchangedAreaPct: 93,
      lightingShiftKelvin: 0,
      cameraPan: [0, 0],
      ops: [
        {
          entityId: 1,
          action: 'moved',
          category: 'vehicle',
          priority: 'critical',
          nextBbox: [0.32 + (i % 20) * 0.01, 0.54, 0.14, 0.1],
          headingDeg: (45 + i) % 360,
          velocity: [0.1, -0.1],
          primaryColor: '#ef4444',
          secondaryColor: '#f8fafc',
          confidence: 0.96,
          label: '',
        },
      ],
    };
    const sdBytes = encodeDeltaFrame(delta).payloadBytes;
    const frame = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: (i % 3) as 0 | 1 | 2,
      cidHex: TEST_CID,
      streamId: SEMANTIC_STREAM_DEFAULT_ID,
      globalSeq: seq,
      blockId: 100 + Math.floor(i / 2),
      fecK: 2,
      shardIndex: i % 2,
      payload: sdBytes,
    });
    const res = receiver.ingestStrataFrame(frame);
    assert.equal(res.ok, true, `Delta #${i} (seq=${seq}) failed: ${res.error}`);
  }

  const stats = receiver.getWindowStats();
  assert.equal(stats.framesInWindow, 256, 'Sliding window must remain capped at 256 frames');
  assert.ok(
    stats.activeFecBlocks <= SEMANTIC_FEC_MAX_BLOCKS,
    `fecBlocks must remain bounded <= ${SEMANTIC_FEC_MAX_BLOCKS}, got ${stats.activeFecBlocks}`
  );
  assert.equal(stats.pinnedKeyframeSeq, 1, 'Base SL keyframe must stay pinned after 300 deltas');

  // Simulate late-joining / reconnecting Device 2 bootstrapping from the pinned SL keyframe
  const reconnectedStore = new SceneStateStore(32);
  const bootstrapped = receiver.bootstrapStoreFromPinnedKeyframe(reconnectedStore);
  assert.ok(bootstrapped, 'Reconnected receiver must bootstrap from pinned SL keyframe');
  const latestDelta = encodeDeltaFrame({
    streamSeq: 302,
    baseKeyframeSeq: 1,
    quantizationBits: 12,
    unchangedAreaPct: 95,
    lightingShiftKelvin: 0,
    cameraPan: [0, 0],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [0.45, 0.5, 0.14, 0.1],
        headingDeg: 60,
        velocity: [0.12, -0.1],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.98,
        label: '',
      },
    ],
  }).payloadBytes;
  const decodedLatest = decodeSemanticFrame(latestDelta, 'raw');
  assert.equal(decodedLatest.magic, 'SD');
  if (decodedLatest.magic === 'SD') {
    const recoveredState = reconnectedStore.applyDecodedDelta(decodedLatest.frame);
    assert.ok(renderSceneSvg(recoveredState).includes('<svg'));
  }
}

async function testKeyframeLossPliRecoveryAndSecurity() {
  const receiver = new StrataSemanticStreamReceiver(TEST_CID, 256);

  // Drop SL keyframe completely; deliver SD delta directly -> must trigger PLI signal
  const orphanDelta: VisualDeltaV2 = {
    streamSeq: 50,
    baseKeyframeSeq: 49,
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
        nextBbox: [0.4, 0.5, 0.14, 0.1],
        headingDeg: 45,
        velocity: [0.1, -0.1],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.95,
        label: 'Convoy Lead',
      },
    ],
  };
  const sdFrame = encodeStrataFrame({
    type: StrataFrameType.DATA,
    pathSlot: StrataPathSlot.WS_PRIMARY,
    cidHex: TEST_CID,
    streamId: SEMANTIC_STREAM_DEFAULT_ID,
    globalSeq: 50,
    blockId: 0,
    fecK: 1,
    shardIndex: 0,
    payload: encodeDeltaFrame(orphanDelta).payloadBytes,
  });
  const orphanRes = receiver.ingestStrataFrame(sdFrame);
  assert.equal(orphanRes.ok, false);
  assert.equal(orphanRes.needsPli?.missingBaseSeq, 49);
  assert.equal(orphanRes.needsPli?.reason, 'missing-keyframe');

  // Now test StrataBridgeController PLI authorization, stream-ID range enforcement, and 500ms rate limit
  const bridge = new StrataBridgeController();
  const status = bridge.getStatus();
  assert.equal(status.contractVersion, INTEGRATION_CONTRACT_VERSION);
  assert.ok(status.cid);

  // Seed a real SL keyframe so PLI can retransmit it
  const slBytes = encodeVisualFrame({ ...sampleKeyScene(), streamSeq: 49 }).payloadBytes;
  await bridge.transmitSemanticPayload({
    rawOrEnvelopedBytes: slBytes,
    envelope: 'raw',
    policy: 'mirror',
    streamSeq: 49,
  });

  // Unauthorized PLI rejected (401)
  const unauthPli = await bridge.handleReceiverPli('forged-ticket', {
    streamId: 2,
    missingBaseSeq: 49,
    lastGoodSeq: 48,
    reason: 'missing-keyframe',
  });
  assert.equal(unauthPli.ok, false);
  assert.equal(unauthPli.status, 401);

  const issued = bridge.issueReceiverTicket(status.cid!);

  // Out-of-range streamId rejected (400) — enforces reserved 2..9 range
  assert.equal(isValidSemanticStreamId(1), false);
  assert.equal(isValidSemanticStreamId(10), false);
  assert.equal(isValidSemanticStreamId(2), true);
  assert.equal(isValidSemanticStreamId(9), true);
  const badStreamPli = await bridge.handleReceiverPli(issued.ticket, {
    streamId: 10,
    missingBaseSeq: 49,
    lastGoodSeq: 48,
    reason: 'missing-keyframe',
  });
  assert.equal(badStreamPli.ok, false);
  assert.equal(badStreamPli.status, 400);

  // Valid authorized PLI succeeds & retransmits pinned keyframe seq=49
  const goodPli = await bridge.handleReceiverPli(issued.ticket, {
    streamId: 2,
    missingBaseSeq: 49,
    lastGoodSeq: 48,
    reason: 'missing-keyframe',
  });
  assert.equal(goodPli.ok, true);
  assert.equal(goodPli.status, 200);
  assert.equal(goodPli.retransmittedKeyframeSeq, 49);

  // Immediate flood within 500ms is rate-limited (429)
  const floodPli = await bridge.handleReceiverPli(issued.ticket, {
    streamId: 2,
    missingBaseSeq: 49,
    lastGoodSeq: 48,
    reason: 'missing-keyframe',
  });
  assert.equal(floodPli.ok, false);
  assert.equal(floodPli.status, 429);
}

function testGoldenFixturesAndAdaptiveReencode() {
  const fixturePath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../strata-integration/golden-fixtures.json'
  );
  const bundle = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as GoldenFixturesBundle;
  assert.equal(bundle.contractVersion, INTEGRATION_CONTRACT_VERSION);
  assert.equal(bundle.seV1HeaderSpec.totalHeaderBytes, 32);
  assert.equal(bundle.vectors.length, 6);

  const sha256 = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');

  for (const vec of bundle.vectors) {
    const raw = hexToBytes(vec.payloadHex);
    assert.equal(raw.byteLength, vec.payloadBytes);
    assert.equal(sha256(raw), vec.payloadSha256);
    assert.equal(detectSemanticMagic(raw), vec.magic);

    if (vec.magic === 'SE') {
      assert.equal(raw[0], 0x53);
      assert.equal(raw[1], 0x45);
      assert.equal(raw[2], 1);
      assert.equal(raw[3], 1);
      const decrypted = decryptWirePayload(raw, vec.expected.passphrase!, bundle.testCidHex);
      assert.equal(detectSemanticMagic(decrypted), 'SL');
      assert.equal(sha256(decrypted), vec.expected.innerPayloadSha256);
    }
  }

  // Verify genuine adaptive re-encoding changes actual binary wire size & header bits: 16 -> 12 -> 8
  const qNormal = selectAdaptiveQuantization(16, buildStrataLinkHint('normal', 3));
  const qCongested = selectAdaptiveQuantization(16, buildStrataLinkHint('congested', 2));
  const qDegraded = selectAdaptiveQuantization(16, buildStrataLinkHint('degraded', 1));
  assert.equal(qNormal, 16);
  assert.equal(qCongested, 12);
  assert.equal(qDegraded, 8);

  const enc16 = encodeVisualFrame({ ...sampleKeyScene(), quantizationBits: qNormal });
  const enc12 = encodeVisualFrame({ ...sampleKeyScene(), quantizationBits: qCongested });
  const enc8 = encodeVisualFrame({ ...sampleKeyScene(), quantizationBits: qDegraded });
  assert.ok(enc8.payloadBytes.byteLength < enc12.payloadBytes.byteLength);
  assert.ok(enc12.payloadBytes.byteLength < enc16.payloadBytes.byteLength);

  const dec8 = decodeSemanticFrame(enc8.payloadBytes, 'raw');
  const dec12 = decodeSemanticFrame(enc12.payloadBytes, 'raw');
  const dec16 = decodeSemanticFrame(enc16.payloadBytes, 'raw');
  assert.equal(dec8.magic === 'SL' && dec8.frame.quantizationBits, 8);
  assert.equal(dec12.magic === 'SL' && dec12.frame.quantizationBits, 12);
  assert.equal(dec16.magic === 'SL' && dec16.frame.quantizationBits, 16);
}

function testPhase3aWireEnvelopeInteroperability() {
  // 1. Strata Phase 3A `type` telemetry format + mode aliases
  const strata3aTel = normalizeStrataTelemetryMessage({
    type: 'telemetry',
    contractVersion: '1.1.0',
    mode: 'satcom-handoff',
    estimatedLossPct: 4.5,
    rttMs: 210,
    throughputKbps: 380,
    activePaths: 2,
    recommendedQuantizationBits: 12,
    timestampMs: 1766000001000,
  });
  assert.ok(strata3aTel);
  assert.equal(strata3aTel.operationalMode, 'congested');
  assert.equal(strata3aTel.activePathCount, 2);
  assert.equal(strata3aTel.avgRttMs, 210);
  assert.equal(strata3aTel.recommendedQuantizationBits, 12);

  const dualActiveTel = normalizeStrataTelemetryMessage({
    type: 'telemetry',
    mode: 'dual-active',
    activePaths: 3,
    recommendedQuantizationBits: 16,
  });
  assert.equal(dualActiveTel?.operationalMode, 'normal');

  const emergencyTel = normalizeStrataTelemetryMessage({
    type: 'telemetry',
    mode: 'emergency',
    activePaths: 0,
    recommendedQuantizationBits: 8,
  });
  assert.equal(emergencyTel?.operationalMode, 'survival');

  // 2. Contract v1.1 `kind` telemetry format
  const contractTel = normalizeStrataTelemetryMessage({
    kind: 'telemetry',
    contractVersion: '1.1.0',
    operationalMode: 'nominal',
    activePathCount: 3,
    avgRttMs: 24,
    recommendedQuantizationBits: 16,
  });
  assert.ok(contractTel);
  assert.equal(contractTel.operationalMode, 'normal');
  assert.equal(contractTel.activePathCount, 3);
  assert.equal(contractTel.avgRttMs, 24);

  // 3. Strata Phase 3A `type: 'semantic-frame'` format
  const strata3aFrame = normalizeStrataSemanticFrameMessage({
    type: 'semantic-frame',
    contractVersion: '1.1.0',
    streamId: 2,
    chunkIdx: 77,
    totalBytes: 143,
    magic: 'SE',
    payloadBase64: 'U0UBAQ==',
    fecRecovered: true,
    pathSlot: 1,
    receivedAtMs: 1766000002000,
  });
  assert.ok(strata3aFrame);
  assert.equal(strata3aFrame.streamId, 2);
  assert.equal(strata3aFrame.seq, 77);
  assert.equal(strata3aFrame.magic, 'SE');
  assert.equal(strata3aFrame.recoveredByFec, true);
  assert.equal(strata3aFrame.receivedAtMs, 1766000002000);

  // 4. Strata Phase 3A `type: 'pli'` format
  const strata3aPli = normalizeStrataPliMessage({
    type: 'pli',
    contractVersion: '1.1.0',
    streamId: 2,
    reason: 'missing-keyframe',
    requestedAtMs: 1766000003000,
  });
  assert.ok(strata3aPli);
  assert.equal(strata3aPli.streamId, 2);
  assert.equal(strata3aPli.reason, 'missing-keyframe');
  assert.equal(strata3aPli.requestedAtMs, 1766000003000);
}

async function runAllE2eSuites() {
  testMirrorDupRecoveryZeroLossLatency();
  testXorFecOutOfOrderRecoveryOnDeltaBurst();
  testSlidingWindowContinuousStream();
  testPinnedKeyframeSurvives300DeltasAndReconnection();
  await testKeyframeLossPliRecoveryAndSecurity();
  testGoldenFixturesAndAdaptiveReencode();
  testPhase3aWireEnvelopeInteroperability();
  console.log('ALL STRATA <-> SEMANTLINK-V2 E2E INTEGRATION TESTS PASSED (7 suites)');
}

runAllE2eSuites().catch((err) => {
  console.error(err);
  process.exit(1);
});
