/**
 * Deterministic Golden Test Fixtures Generator (Contract v1.1.0).
 *
 * Produces authentic `semantlink-core` v2 binary frames (`SL` at 8/12/16-bit,
 * `SD` delta bound to the 12-bit `SL`, `SA` survival audio, `SE v1` encrypted
 * `SL`, and 36-byte `STRA v1` wire frames) with SHA-256 digests and expected
 * decoded verification checksums for cross-repo validation in Strata
 * (TypeScript, Rust, and Android).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  SceneStateStore,
  bytesToHex,
  decodeSemanticFrame,
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  renderSceneSvg,
} from '../packages/semantlink-core/index.ts';
import type {
  AudioFrameV2,
  QuantizationBits,
  SceneState,
  VisualDeltaV2,
} from '../packages/semantlink-core/index.ts';
import {
  StrataFrameType,
  StrataPathSlot,
  encodeStrataFrame,
} from './strataWireCompat.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  SEMANTIC_STREAM_DEFAULT_ID,
} from './StrataSemanticAdapter.ts';
import { deriveSessionKey } from '../../src/lib/wireCrypto.ts';

export const GOLDEN_TEST_CID = 'a1b2c3d4e5f60718';
export const GOLDEN_TEST_PASSPHRASE = 'strata-golden-vector-v1';
export const GOLDEN_TEST_STREAM_ID = SEMANTIC_STREAM_DEFAULT_ID;
// Deterministic 12-byte IV strictly for static reproducible test vector generation
const GOLDEN_TEST_IV_HEX = '0102030405060708090a0b0c';

export interface GoldenFixtureVector {
  id: string;
  magic: 'SL' | 'SD' | 'SA' | 'SE';
  quantizationBits?: QuantizationBits;
  streamId: number;
  streamSeq: number;
  payloadBytes: number;
  payloadHex: string;
  payloadBase64: string;
  payloadSha256: string;
  strataFrameBytes: number;
  strataFrameHex: string;
  strataFrameSha256: string;
  expected: {
    entityCount?: number;
    firstEntityLabel?: string;
    firstEntityBbox?: [number, number, number, number];
    svgSha256?: string;
    meaningText?: string;
    urgency?: string;
    innerMagic?: 'SL';
    innerPayloadSha256?: string;
    passphrase?: string;
  };
}

export interface GoldenFixturesBundle {
  contractVersion: string;
  testCidHex: string;
  streamId: number;
  seV1HeaderSpec: {
    totalHeaderBytes: number;
    magicHex: string;
    version: number;
    cipherSuite: number;
    ivBytes: number;
    tagBytes: number;
    kdf: string;
    aadFormat: string;
  };
  vectors: GoldenFixtureVector[];
}

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encryptDeterministicGoldenSeV1(
  plaintext: Uint8Array,
  passphrase: string,
  cidHex: string
): Uint8Array {
  const key = deriveSessionKey(passphrase, cidHex);
  const iv = Buffer.from(GOLDEN_TEST_IV_HEX, 'hex');
  const headerPrefix = Buffer.from([0x53, 0x45, 0x01, 0x01]);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.concat([headerPrefix, Buffer.from(cidHex, 'utf8')]));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const out = new Uint8Array(32 + ciphertext.byteLength);
  out.set(headerPrefix, 0);
  out.set(iv, 4);
  out.set(authTag, 16);
  out.set(ciphertext, 32);
  return out;
}

export function buildGoldenScene(quantizationBits: QuantizationBits, streamSeq = 1): SceneState {
  return {
    streamSeq,
    quantizationBits,
    camera: { pitchDeg: -28, fovDeg: 65, horizonY: 0.24 },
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
          [0.14, 0.94],
          [0.48, 0.46],
          [0.64, 0.24],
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
        velocity: [0.12, -0.18],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.96,
      },
      {
        id: 2,
        label: 'Escort Drone',
        category: 'equipment',
        priority: 'high',
        bbox: [0.62, 0.28, 0.08, 0.06],
        headingDeg: 210,
        velocity: [-0.05, 0.04],
        primaryColor: '#0284c7',
        secondaryColor: '#e0f2fe',
        confidence: 0.92,
      },
    ],
  };
}

export function buildGoldenDelta(baseKeyframeSeq = 1, streamSeq = 2): VisualDeltaV2 {
  return {
    streamSeq,
    baseKeyframeSeq,
    quantizationBits: 12,
    unchangedAreaPct: 92.5,
    lightingShiftKelvin: 0,
    cameraPan: [0.01, -0.01],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [0.36, 0.5, 0.14, 0.1],
        headingDeg: 48,
        velocity: [0.14, -0.16],
        primaryColor: '#ef4444',
        secondaryColor: '#f8fafc',
        confidence: 0.97,
        label: 'Convoy Lead',
      },
    ],
  };
}

export function buildGoldenAudio(streamSeq = 3): AudioFrameV2 {
  return {
    streamSeq,
    voiceName: 'Kore',
    urgency: 'critical',
    speakingRateWpm: 155,
    noiseSuppressedDb: 28,
    prosodyStyle: 'Clear command dispatch',
    meaningText: 'Strata semantic stream locked; convoy clear through sector two.',
  };
}

export function generateGoldenFixturesBundle(): GoldenFixturesBundle {
  const vectors: GoldenFixtureVector[] = [];
  const store12 = new SceneStateStore(32);

  // 1. SL keyframes at 8-bit, 12-bit, and 16-bit
  for (const [idx, bits] of ([8, 12, 16] as QuantizationBits[]).entries()) {
    const seq = idx === 1 ? 1 : 10 + idx;
    const scene = buildGoldenScene(bits, seq);
    const enc = encodeVisualFrame(scene, { envelope: 'raw' });
    const dec = decodeSemanticFrame(enc.payloadBytes, 'raw');
    if (dec.magic !== 'SL') throw new Error('Expected SL golden decode');
    const localStore = bits === 12 ? store12 : new SceneStateStore(8);
    const applied = localStore.applyDecodedKeyframe(dec.frame);
    const svg = renderSceneSvg(applied, { showLabels: false, showMotionVectors: true });
    const stra = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: GOLDEN_TEST_CID,
      streamId: GOLDEN_TEST_STREAM_ID,
      globalSeq: seq,
      blockId: 0,
      fecK: 1,
      shardIndex: 0,
      payload: enc.payloadBytes,
    });

    vectors.push({
      id: `sl-keyframe-${bits}bit`,
      magic: 'SL',
      quantizationBits: bits,
      streamId: GOLDEN_TEST_STREAM_ID,
      streamSeq: seq,
      payloadBytes: enc.payloadBytes.byteLength,
      payloadHex: bytesToHex(enc.payloadBytes),
      payloadBase64: Buffer.from(enc.payloadBytes).toString('base64'),
      payloadSha256: sha256Hex(enc.payloadBytes),
      strataFrameBytes: stra.byteLength,
      strataFrameHex: bytesToHex(stra),
      strataFrameSha256: sha256Hex(stra),
      expected: {
        entityCount: applied.entities.length,
        firstEntityLabel: applied.entities[0]?.label,
        firstEntityBbox: applied.entities[0]?.bbox,
        svgSha256: sha256Hex(svg),
      },
    });
  }

  // 2. SD temporal delta bound to sl-keyframe-12bit (seq=1 -> seq=2)
  {
    const delta = buildGoldenDelta(1, 2);
    const enc = encodeDeltaFrame(delta, { envelope: 'raw' });
    const dec = decodeSemanticFrame(enc.payloadBytes, 'raw');
    if (dec.magic !== 'SD') throw new Error('Expected SD golden decode');
    const applied = store12.applyDecodedDelta(dec.frame);
    const svg = renderSceneSvg(applied, { showLabels: false, showMotionVectors: true });
    const stra = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: GOLDEN_TEST_CID,
      streamId: GOLDEN_TEST_STREAM_ID,
      globalSeq: 2,
      blockId: 0,
      fecK: 1,
      shardIndex: 0,
      payload: enc.payloadBytes,
    });

    vectors.push({
      id: 'sd-delta-12bit',
      magic: 'SD',
      quantizationBits: 12,
      streamId: GOLDEN_TEST_STREAM_ID,
      streamSeq: 2,
      payloadBytes: enc.payloadBytes.byteLength,
      payloadHex: bytesToHex(enc.payloadBytes),
      payloadBase64: Buffer.from(enc.payloadBytes).toString('base64'),
      payloadSha256: sha256Hex(enc.payloadBytes),
      strataFrameBytes: stra.byteLength,
      strataFrameHex: bytesToHex(stra),
      strataFrameSha256: sha256Hex(stra),
      expected: {
        entityCount: applied.entities.length,
        firstEntityLabel: applied.entities[0]?.label,
        firstEntityBbox: applied.entities[0]?.bbox,
        svgSha256: sha256Hex(svg),
      },
    });
  }

  // 3. SA survival semantic audio frame
  {
    const audio = buildGoldenAudio(3);
    const enc = encodeAudioFrame(audio, { envelope: 'raw' });
    const dec = decodeSemanticFrame(enc.payloadBytes, 'raw');
    if (dec.magic !== 'SA') throw new Error('Expected SA golden decode');
    const stra = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: GOLDEN_TEST_CID,
      streamId: GOLDEN_TEST_STREAM_ID,
      globalSeq: 3,
      blockId: 0,
      fecK: 1,
      shardIndex: 0,
      payload: enc.payloadBytes,
    });

    vectors.push({
      id: 'sa-survival-audio',
      magic: 'SA',
      streamId: GOLDEN_TEST_STREAM_ID,
      streamSeq: 3,
      payloadBytes: enc.payloadBytes.byteLength,
      payloadHex: bytesToHex(enc.payloadBytes),
      payloadBase64: Buffer.from(enc.payloadBytes).toString('base64'),
      payloadSha256: sha256Hex(enc.payloadBytes),
      strataFrameBytes: stra.byteLength,
      strataFrameHex: bytesToHex(stra),
      strataFrameSha256: sha256Hex(stra),
      expected: {
        meaningText: dec.frame.meaningText,
        urgency: dec.frame.urgency,
      },
    });
  }

  // 4. SE v1 encrypted SL keyframe (deterministic IV for cross-repo test verification)
  {
    const sl12 = encodeVisualFrame(buildGoldenScene(12, 1), { envelope: 'raw' }).payloadBytes;
    const sePayload = encryptDeterministicGoldenSeV1(sl12, GOLDEN_TEST_PASSPHRASE, GOLDEN_TEST_CID);
    const stra = encodeStrataFrame({
      type: StrataFrameType.DATA,
      pathSlot: StrataPathSlot.WS_PRIMARY,
      cidHex: GOLDEN_TEST_CID,
      streamId: GOLDEN_TEST_STREAM_ID,
      globalSeq: 4,
      blockId: 0,
      fecK: 1,
      shardIndex: 0,
      payload: sePayload,
    });

    vectors.push({
      id: 'se-v1-encrypted-sl-12bit',
      magic: 'SE',
      quantizationBits: 12,
      streamId: GOLDEN_TEST_STREAM_ID,
      streamSeq: 4,
      payloadBytes: sePayload.byteLength,
      payloadHex: bytesToHex(sePayload),
      payloadBase64: Buffer.from(sePayload).toString('base64'),
      payloadSha256: sha256Hex(sePayload),
      strataFrameBytes: stra.byteLength,
      strataFrameHex: bytesToHex(stra),
      strataFrameSha256: sha256Hex(stra),
      expected: {
        innerMagic: 'SL',
        innerPayloadSha256: sha256Hex(sl12),
        passphrase: GOLDEN_TEST_PASSPHRASE,
      },
    });
  }

  return {
    contractVersion: INTEGRATION_CONTRACT_VERSION,
    testCidHex: GOLDEN_TEST_CID,
    streamId: GOLDEN_TEST_STREAM_ID,
    seV1HeaderSpec: {
      totalHeaderBytes: 32,
      magicHex: '5345',
      version: 1,
      cipherSuite: 1,
      ivBytes: 12,
      tagBytes: 16,
      kdf: 'scrypt(passphrase, "semantlink-strata-v1:" + cidHex, N=16384, r=8, p=1, dkLen=32)',
      aadFormat: '[0x53, 0x45, 0x01, 0x01] || UTF-8(cidHex)',
    },
    vectors,
  };
}

// Allow direct CLI regeneration: `npx tsx semantlink-v2/strata-integration/golden-fixtures.ts`
const invokedDirectly =
  typeof process !== 'undefined' &&
  process.argv[1] &&
  path.basename(process.argv[1]).startsWith('golden-fixtures');

if (invokedDirectly) {
  const bundle = generateGoldenFixturesBundle();
  const outPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    'golden-fixtures.json'
  );
  fs.writeFileSync(outPath, `${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  console.log(`Wrote ${bundle.vectors.length} golden fixtures -> ${outPath}`);
}
