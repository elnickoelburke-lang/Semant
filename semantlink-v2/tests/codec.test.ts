import assert from 'node:assert/strict';
import http from 'node:http';
import {
  MissingBaseKeyframeError,
  SceneStateStore,
  computeImageQualityMetrics,
  computeSceneQuantizationMetrics,
  decodeAudioFrame,
  decodeDeltaFrame,
  decodeSemanticFrame,
  decodeVisualFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  normalizeQuantizationBits,
  renderSceneSvg,
  selectAdaptiveQuantization,
  bytesToHex,
} from '../packages/semantlink-core/index.ts';
import type { AudioFrameV2, SceneState, VisualDeltaV2 } from '../packages/semantlink-core/index.ts';
import { createSemantLinkV2App } from '../server.ts';

function makeSampleScene(quantizationBits: 8 | 12 | 16 = 12): SceneState {
  return {
    streamSeq: 10,
    quantizationBits,
    camera: {
      pitchDeg: -28.5,
      fovDeg: 68,
      horizonY: 0.24,
    },
    palette: {
      skyTop: '#1e3a8a',
      skyBottom: '#bae6fd',
      groundPrimary: '#334155',
      groundSecondary: '#1e293b',
      surfacePrimary: '#475569',
      accent: '#f59e0b',
      lightingKelvin: 5600,
    },
    structures: [
      {
        id: 1,
        kind: 'road',
        color: '#3f3f46',
        strokeWidthPx: 42,
        points: [
          [0.12, 0.95],
          [0.35, 0.62],
          [0.52, 0.34],
          [0.64, 0.24],
        ],
      },
      {
        id: 2,
        kind: 'water',
        color: '#0284c7',
        strokeWidthPx: 20,
        points: [
          [0.7, 0.25],
          [0.98, 0.25],
          [0.98, 0.85],
          [0.76, 0.85],
        ],
      },
    ],
    entities: [
      {
        id: 1,
        label: 'Rescue Truck 04',
        category: 'vehicle',
        priority: 'critical',
        bbox: [0.34, 0.56, 0.14, 0.11],
        headingDeg: 42,
        velocity: [0.18, -0.22],
        primaryColor: '#dc2626',
        secondaryColor: '#f8fafc',
        confidence: 0.96,
      },
      {
        id: 2,
        label: 'Responder Alpha',
        category: 'person',
        priority: 'critical',
        bbox: [0.51, 0.61, 0.04, 0.08],
        headingDeg: 180,
        velocity: [-0.04, 0.02],
        primaryColor: '#facc15',
        secondaryColor: '#0f172a',
        confidence: 0.91,
      },
      {
        id: 3,
        label: 'Barrier Cone',
        category: 'hazard',
        priority: 'high',
        bbox: [0.45, 0.69, 0.03, 0.04],
        headingDeg: 0,
        velocity: [0, 0],
        primaryColor: '#ea580c',
        secondaryColor: '#ffffff',
        confidence: 0.88,
      },
    ],
  };
}

function testQuantizationPackingAndRoundTrip() {
  const s8 = makeSampleScene(8);
  const s12 = makeSampleScene(12);
  const s16 = makeSampleScene(16);

  const e8 = encodeVisualFrame(s8);
  const e12 = encodeVisualFrame(s12);
  const e16 = encodeVisualFrame(s16);

  // Bit packing guarantee: 8-bit < 12-bit < 16-bit strictly!
  assert.ok(
    e8.payloadBytes.byteLength < e12.payloadBytes.byteLength &&
      e12.payloadBytes.byteLength < e16.payloadBytes.byteLength,
    `Expected strict bit-packed size ordering 8 < 12 < 16, got ${e8.payloadBytes.byteLength}, ${e12.payloadBytes.byteLength}, ${e16.payloadBytes.byteLength}`
  );

  // Verify NO out-of-band <svg markup is hidden anywhere on the wire
  const asciiPayload = Buffer.from(e12.payloadBytes).toString('utf8');
  assert.equal(asciiPayload.includes('<svg'), false, 'Wire payload must not embed SVG markup');

  const d12 = decodeVisualFrame(e12.wireBytes);
  assert.equal(d12.frame.streamSeq, 10);
  assert.equal(d12.frame.quantizationBits, 12);
  assert.equal(d12.frame.structures.length, 2);
  assert.equal(d12.frame.entities.length, 3);
  assert.equal(d12.frame.entities[0].label, 'Rescue Truck 04');
  assert.equal(d12.frame.entities[0].category, 'vehicle');
  assert.equal(d12.frame.entities[0].primaryColor, '#dc2626');

  const quantMetrics = computeSceneQuantizationMetrics(s12, d12.frame, 1280, 720);
  assert.equal(quantMetrics.matchedEntities, 3);
  assert.ok(
    quantMetrics.meanEntityIou > 0.98,
    `Expected 12-bit meanEntityIou > 0.98, got ${quantMetrics.meanEntityIou}`
  );

  const svg = renderSceneSvg(d12.frame, { showLabels: true });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('Rescue Truck 04'));
  assert.ok(svg.includes('</svg>'));
}

function testCrcAndCorruptionRejection() {
  const scene = makeSampleScene(12);
  const encoded = encodeVisualFrame(scene, { envelope: 'crc32' });
  assert.equal(encoded.wireBytes.byteLength, encoded.payloadBytes.byteLength + 4);

  const cleanDecoded = decodeSemanticFrame(encoded.wireBytes, 'crc32');
  assert.equal(cleanDecoded.magic, 'SL');
  assert.equal(cleanDecoded.crc32Verified, true);

  // Flip 1 bit in payload
  const corrupted = new Uint8Array(encoded.wireBytes);
  corrupted[12] ^= 0x01;
  assert.throws(() => decodeSemanticFrame(corrupted, 'crc32'), /CRC-32 mismatch/);

  // Truncated frame
  const truncated = encoded.payloadBytes.subarray(0, 20);
  assert.throws(() => decodeVisualFrame(truncated, 'raw'), /EOF|short/i);

  // Bad magic
  const badMagic = new Uint8Array(encoded.payloadBytes);
  badMagic[0] = 0x58;
  assert.throws(() => decodeSemanticFrame(badMagic, 'raw'), /Not a valid SemantLink/);
}

function testStatefulDeltaStore() {
  const receiver = new SceneStateStore(16);
  const keyScene = makeSampleScene(12);
  const keyEncoded = encodeVisualFrame(keyScene);

  const initState = receiver.ingestVisualWire(keyEncoded.wireBytes);
  assert.equal(initState.entities.length, 3);

  const delta: VisualDeltaV2 = {
    streamSeq: 11,
    baseKeyframeSeq: 10,
    quantizationBits: 12,
    unchangedAreaPct: 86.5,
    lightingShiftKelvin: -400,
    cameraPan: [0.04, -0.02],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [0.39, 0.51, 0.14, 0.11],
        headingDeg: 48,
        velocity: [0.22, -0.24],
        primaryColor: '#dc2626',
        secondaryColor: '#f8fafc',
        confidence: 0.97,
        label: '',
      },
      {
        entityId: 3,
        action: 'exited',
        category: 'hazard',
        priority: 'high',
        nextBbox: [0, 0, 0, 0],
        headingDeg: 0,
        velocity: [0, 0],
        primaryColor: '#000000',
        secondaryColor: '#000000',
        confidence: 0,
        label: '',
      },
      {
        entityId: 4,
        action: 'entered',
        category: 'person',
        priority: 'high',
        nextBbox: [0.62, 0.44, 0.04, 0.08],
        headingDeg: 90,
        velocity: [0.1, 0.0],
        primaryColor: '#22c55e',
        secondaryColor: '#ffffff',
        confidence: 0.9,
        label: 'Medic Two',
      },
    ],
  };

  const deltaEncoded = encodeDeltaFrame(delta, { envelope: 'crc32' });
  assert.ok(
    deltaEncoded.payloadBytes.byteLength < keyEncoded.payloadBytes.byteLength * 0.45,
    `Expected SD delta (${deltaEncoded.payloadBytes.byteLength}B) to be <45% of SL keyframe (${keyEncoded.payloadBytes.byteLength}B)`
  );

  const decDelta = decodeDeltaFrame(deltaEncoded.wireBytes, 'crc32');
  assert.equal(decDelta.crc32Verified, true);
  assert.equal(decDelta.frame.baseKeyframeSeq, 10);

  const nextState = receiver.ingestDeltaWire(deltaEncoded.wireBytes, 'crc32');
  assert.equal(nextState.streamSeq, 11);
  assert.equal(nextState.entities.length, 3); // 3 original - 1 exited + 1 entered
  assert.equal(nextState.entities.find((e) => e.id === 3), undefined);
  const medic = nextState.entities.find((e) => e.id === 4);
  assert.equal(medic?.label, 'Medic Two');
  const truck = nextState.entities.find((e) => e.id === 1);
  assert.ok(truck && Math.abs(truck.bbox[0] - 0.39) < 0.002);

  // Orphaned delta referencing missing baseKeyframeSeq throws MissingBaseKeyframeError
  const orphanDelta: VisualDeltaV2 = { ...delta, streamSeq: 12, baseKeyframeSeq: 999 };
  const orphanWire = encodeDeltaFrame(orphanDelta).wireBytes;
  assert.throws(() => receiver.ingestDeltaWire(orphanWire), MissingBaseKeyframeError);
}

function testAudioRoundTrip() {
  const audio: AudioFrameV2 = {
    streamSeq: 77,
    voiceName: 'Fenrir',
    urgency: 'critical',
    speakingRateWpm: 168,
    noiseSuppressedDb: 31,
    prosodyStyle: 'Urgent tactical dispatch',
    meaningText: 'Bridge sector 4 clear — divert convoy north on Route 9.',
  };
  const enc = encodeAudioFrame(audio, { envelope: 'crc32' });
  const dec = decodeAudioFrame(enc.wireBytes, 'crc32');
  assert.equal(dec.crc32Verified, true);
  assert.deepEqual(dec.frame, audio);
}

function testImageQualityAndAdaptiveQuant() {
  const w = 32;
  const h = 32;
  const a = new Uint8Array(w * h * 4);
  const b = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const idx = i * 4;
    a[idx] = (i * 7) & 0xff;
    a[idx + 1] = (i * 13) & 0xff;
    a[idx + 2] = (i * 19) & 0xff;
    a[idx + 3] = 255;

    b[idx] = a[idx];
    b[idx + 1] = Math.min(255, a[idx + 1] + 12);
    b[idx + 2] = a[idx + 2];
    b[idx + 3] = 255;
  }

  const identical = computeImageQualityMetrics(a, a, w, h);
  assert.equal(identical.mse, 0);
  assert.equal(identical.psnrDb, 99);
  assert.equal(identical.ssim, 1);

  const noisy = computeImageQualityMetrics(a, b, w, h);
  assert.ok(noisy.mse > 0);
  assert.ok(noisy.psnrDb > 20 && noisy.psnrDb < 45);
  assert.ok(noisy.ssim > 0.7 && noisy.ssim < 1);

  assert.equal(normalizeQuantizationBits(8), 8);
  assert.equal(normalizeQuantizationBits(10), 12);
  assert.equal(normalizeQuantizationBits(12), 12);
  assert.equal(normalizeQuantizationBits(16), 16);
  assert.equal(selectAdaptiveQuantization(16, { operationalMode: 'degraded' }), 8);
  assert.equal(selectAdaptiveQuantization(16, { operationalMode: 'congested' }), 12);
  assert.equal(selectAdaptiveQuantization(8, { operationalMode: 'congested', preferredQuantizationBits: 12 }), 8);
  assert.equal(selectAdaptiveQuantization(16, { operationalMode: 'normal' }), 16);
  assert.equal(selectAdaptiveQuantization(12, { operationalMode: 'normal' }), 12);
}

async function httpJson(
  port: number,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: data
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
          : undefined,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function testServerHttpRoundTrip() {
  const { app } = createSemantLinkV2App();
  const server = await new Promise<http.Server>((resolve) => {
    const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
  });

  try {
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    const port = addr.port;

    const health = await httpJson(port, 'GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, 'semantlink-v2');

    const caps = await httpJson(port, 'GET', '/api/semant/capabilities');
    assert.equal(caps.status, 200);
    assert.deepEqual(caps.json.wireMagics, ['SL', 'SD', 'SA']);

    // Feed encoded SL keyframe into /api/v2/decode via hex
    const keyEnc = encodeVisualFrame(makeSampleScene(12), { envelope: 'crc32' });
    const decKey = await httpJson(port, 'POST', '/api/v2/decode', {
      binaryHex: bytesToHex(keyEnc.wireBytes),
      envelope: 'crc32',
      resetStore: true,
    });
    assert.equal(decKey.status, 200);
    assert.equal(decKey.json.magic, 'SL');
    assert.equal(decKey.json.crc32Verified, true);
    assert.ok(String(decKey.json.reconstructedSvg).includes('Rescue Truck 04'));

    // Feed SD delta referencing seq 10 into /api/v2/decode
    const deltaEnc = encodeDeltaFrame(
      {
        streamSeq: 11,
        baseKeyframeSeq: 10,
        quantizationBits: 12,
        unchangedAreaPct: 90,
        lightingShiftKelvin: 100,
        cameraPan: [0, 0],
        ops: [
          {
            entityId: 1,
            action: 'moved',
            category: 'vehicle',
            priority: 'critical',
            nextBbox: [0.45, 0.45, 0.14, 0.11],
            headingDeg: 60,
            velocity: [0.2, 0.1],
            primaryColor: '#dc2626',
            secondaryColor: '#f8fafc',
            confidence: 0.95,
            label: '',
          },
        ],
      },
      { envelope: 'crc32' }
    );
    const decDelta = await httpJson(port, 'POST', '/api/v2/decode', {
      binaryBase64: Buffer.from(deltaEnc.wireBytes).toString('base64'),
      envelope: 'crc32',
    });
    assert.equal(decDelta.status, 200);
    assert.equal(decDelta.json.magic, 'SD');
    assert.equal(decDelta.json.crc32Verified, true);

    // Feed orphaned SD delta -> expect HTTP 409
    const orphanEnc = encodeDeltaFrame({
      streamSeq: 12,
      baseKeyframeSeq: 999,
      quantizationBits: 12,
      unchangedAreaPct: 90,
      lightingShiftKelvin: 0,
      cameraPan: [0, 0],
      ops: [],
    });
    const orphanRes = await httpJson(port, 'POST', '/api/v2/decode', {
      binaryBase64: Buffer.from(orphanEnc.wireBytes).toString('base64'),
      envelope: 'raw',
    });
    assert.equal(orphanRes.status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function runAll() {
  testQuantizationPackingAndRoundTrip();
  testCrcAndCorruptionRejection();
  testStatefulDeltaStore();
  testAudioRoundTrip();
  testImageQualityAndAdaptiveQuant();
  await testServerHttpRoundTrip();
  console.log('ALL SEMANTLINK-V2 TESTS PASSED (6 suites)');
}

runAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
