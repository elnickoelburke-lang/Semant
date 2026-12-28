import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { WebSocket as WsSocket } from 'ws';
import {
  encodeAudioFrame,
  encodeDeltaFrame,
  encodeVisualFrame,
  hexToBytes,
} from '../packages/semantlink-core/index.ts';
import type { AudioFrameV2, SceneState, VisualDeltaV2 } from '../packages/semantlink-core/index.ts';
import {
  INTEGRATION_CONTRACT_VERSION,
  PLI_MIN_INTERVAL_MS,
  SEMANTIC_STREAM_DEFAULT_ID,
  isValidSemanticStreamId,
} from '../strata-integration/StrataSemanticAdapter.ts';
import type { GoldenFixturesBundle } from '../strata-integration/golden-fixtures.ts';
import { encryptWirePayload } from '../../src/lib/wireCrypto.ts';
import {
  decryptSeV1PayloadBrowser,
  encryptSeV1PayloadBrowser,
  getSeV1KeyFingerprintBrowser,
} from '../../src/lib/browserWireCrypto.ts';
import {
  StrataDirectReceiver,
} from '../../src/lib/strataDirectReceiver.ts';
import type { DirectDecodedFrameEvent } from '../../src/lib/strataDirectReceiver.ts';
import { validateStrataConcentratorUrl } from '../../src/lib/strataDirectTransport.ts';

interface StoredFrame {
  streamId: number;
  seq: number;
  magic: 'SL' | 'SD' | 'SA' | 'SE';
  pathSlot: number;
  fecRecovered: boolean;
  receivedAtMs: number;
  payloadBase64: string;
  isKeyframe?: boolean;
}

interface MockStrataSession {
  cid: string;
  token: string;
  pinnedKeyframe: StoredFrame | null;
  frames: StoredFrame[];
  receivers: Set<{ ws: WsSocket; streams: Set<number> }>;
  senders: Set<WsSocket>;
  lastPliByStream: Map<number, number>;
  pliHistory: Array<{ streamId: number; missingBaseSeq: number; reason: string }>;
}

/**
 * Local in-process Contract v1.1.0 Strata Concentrator test harness
 * (real HTTP server + real /ws/strata WebSocketServer on ephemeral localhost port).
 * Note: Automated integration harness — NOT a substitute for physical multi-device radio testing.
 */
class MockStrataPhase3aServer {
  public readonly sessions = new Map<string, MockStrataSession>();
  private server: http.Server;
  private wss: WebSocketServer;
  public baseUrl = '';

  constructor() {
    this.server = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/ws/strata') {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleWs(ws);
      });
    });
  }

  public registerSession(cid: string, token: string): MockStrataSession {
    const cleanCid = cid.toLowerCase();
    const session: MockStrataSession = {
      cid: cleanCid,
      token,
      pinnedKeyframe: null,
      frames: [],
      receivers: new Set(),
      senders: new Set(),
      lastPliByStream: new Map(),
      pliHistory: [],
    };
    this.sessions.set(cleanCid, session);
    return session;
  }

  public async start(): Promise<string> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind MockStrataPhase3aServer.');
    }
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  public async stop(): Promise<void> {
    for (const sess of this.sessions.values()) {
      for (const r of sess.receivers) {
        try {
          r.ws.terminate();
        } catch {
          // ignore
        }
      }
      for (const s of sess.senders) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
    }
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  public publishSemanticFrame(
    cid: string,
    frame: StoredFrame,
    options?: { broadcastToReceivers?: boolean }
  ): void {
    const session = this.sessions.get(cid.toLowerCase());
    if (!session) throw new Error(`Unknown session ${cid}`);
    session.frames.push(frame);
    if (session.frames.length > 256) {
      session.frames.shift();
    }
    if (frame.magic === 'SL' || frame.isKeyframe) {
      session.pinnedKeyframe = frame;
    }

    if (options?.broadcastToReceivers !== false) {
      const wireMsg = JSON.stringify({
        type: 'semantic-frame',
        contractVersion: INTEGRATION_CONTRACT_VERSION,
        cid: session.cid,
        streamId: frame.streamId,
        chunkIdx: frame.seq,
        totalBytes: Buffer.from(frame.payloadBase64, 'base64').byteLength,
        magic: frame.magic,
        payloadBase64: frame.payloadBase64,
        fecRecovered: frame.fecRecovered,
        pathSlot: frame.pathSlot,
        receivedAtMs: frame.receivedAtMs,
      });
      for (const rx of session.receivers) {
        if (rx.streams.has(frame.streamId) && rx.ws.readyState === 1) {
          rx.ws.send(wireMsg);
        }
      }
    }
  }

  public pushTelemetry(
    cid: string,
    telemetry: {
      mode: string;
      activePaths: number;
      estimatedLossPct: number;
      rttMs: number;
      recommendedQuantizationBits: 8 | 12 | 16;
    }
  ): void {
    const session = this.sessions.get(cid.toLowerCase());
    if (!session) return;
    const msg = JSON.stringify({
      type: 'telemetry',
      contractVersion: INTEGRATION_CONTRACT_VERSION,
      ...telemetry,
      timestampMs: Date.now(),
    });
    for (const rx of session.receivers) {
      if (rx.ws.readyState === 1) rx.ws.send(msg);
    }
  }

  public dropAllReceivers(cid: string): void {
    const session = this.sessions.get(cid.toLowerCase());
    if (!session) return;
    for (const rx of session.receivers) {
      rx.ws.close(1011, 'Simulated radio handoff drop');
    }
  }

  public disconnectSenders(cid: string): void {
    const session = this.sessions.get(cid.toLowerCase());
    if (!session) return;
    for (const s of session.senders) {
      s.close(1000, 'Device 1 offline');
    }
    session.senders.clear();
  }

  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const match = url.pathname.match(/^\/api\/strata\/stream\/(\d+)\/frames$/);
    if (req.method === 'GET' && match) {
      const streamId = Number(match[1]);
      const cidHeader = String(req.headers['x-strata-cid'] || '').trim().toLowerCase();
      const authHeader = String(req.headers.authorization || '').trim();
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

      if (!cidHeader || !token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing x-strata-cid or Bearer token.' }));
        return;
      }
      const session = this.sessions.get(cidHeader);
      if (!session) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unknown CID session.' }));
        return;
      }
      const a = Buffer.from(token, 'utf8');
      const b = Buffer.from(session.token, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid Bearer token for session CID.' }));
        return;
      }
      if (!isValidSemanticStreamId(streamId)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Stream ID must be in reserved range 2..9.' }));
        return;
      }

      const afterSeq = Math.max(0, Number(url.searchParams.get('afterSeq') || '0'));
      const frames = session.frames
        .filter((f) => f.streamId === streamId && f.seq > afterSeq)
        .map((f) => ({
          type: 'semantic-frame',
          contractVersion: INTEGRATION_CONTRACT_VERSION,
          streamId: f.streamId,
          chunkIdx: f.seq,
          magic: f.magic,
          pathSlot: f.pathSlot,
          fecRecovered: f.fecRecovered,
          receivedAtMs: f.receivedAtMs,
          payloadBase64: f.payloadBase64,
        }));

      const pinned =
        afterSeq === 0 && session.pinnedKeyframe && session.pinnedKeyframe.streamId === streamId
          ? {
              type: 'semantic-frame',
              contractVersion: INTEGRATION_CONTRACT_VERSION,
              streamId: session.pinnedKeyframe.streamId,
              chunkIdx: session.pinnedKeyframe.seq,
              magic: session.pinnedKeyframe.magic,
              pathSlot: session.pinnedKeyframe.pathSlot,
              fecRecovered: session.pinnedKeyframe.fecRecovered,
              receivedAtMs: session.pinnedKeyframe.receivedAtMs,
              payloadBase64: session.pinnedKeyframe.payloadBase64,
            }
          : null;

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ cid: session.cid, streamId, pinnedKeyframe: pinned, frames }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }

  private handleWs(ws: WsSocket): void {
    let authedSession: MockStrataSession | null = null;
    let role: 'sender' | 'receiver' = 'receiver';
    let rxEntry: { ws: WsSocket; streams: Set<number> } | null = null;

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
      } catch {
        return;
      }

      if (!authedSession) {
        const cid = typeof msg.cid === 'string' ? msg.cid.trim().toLowerCase() : '';
        const token = typeof msg.token === 'string' ? msg.token.trim() : '';
        const session = this.sessions.get(cid);
        if (!session) {
          ws.send(JSON.stringify({ type: 'error', status: 401, error: 'Unknown session CID.' }));
          ws.close(4001, 'Unauthorized');
          return;
        }
        const a = Buffer.from(token, 'utf8');
        const b = Buffer.from(session.token, 'utf8');
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
          ws.send(JSON.stringify({ type: 'error', status: 401, error: 'Invalid session token.' }));
          ws.close(4001, 'Unauthorized');
          return;
        }

        authedSession = session;
        role = msg.role === 'sender' ? 'sender' : 'receiver';
        if (role === 'sender') {
          session.senders.add(ws);
        } else {
          const subs = Array.isArray(msg.subscribeStreams)
            ? msg.subscribeStreams.filter((n): n is number => typeof n === 'number' && isValidSemanticStreamId(n))
            : [SEMANTIC_STREAM_DEFAULT_ID];
          rxEntry = { ws, streams: new Set(subs.length > 0 ? subs : [SEMANTIC_STREAM_DEFAULT_ID]) };
          session.receivers.add(rxEntry);
        }

        ws.send(
          JSON.stringify({
            type: 'connected',
            contractVersion: INTEGRATION_CONTRACT_VERSION,
            cid: session.cid,
            role,
          })
        );

        // 0-RTT pinned keyframe bootstrap for subscribing receivers
        if (role === 'receiver' && rxEntry && session.pinnedKeyframe && rxEntry.streams.has(session.pinnedKeyframe.streamId)) {
          const kf = session.pinnedKeyframe;
          ws.send(
            JSON.stringify({
              type: 'semantic-frame',
              contractVersion: INTEGRATION_CONTRACT_VERSION,
              cid: session.cid,
              streamId: kf.streamId,
              chunkIdx: kf.seq,
              magic: kf.magic,
              payloadBase64: kf.payloadBase64,
              fecRecovered: kf.fecRecovered,
              pathSlot: kf.pathSlot,
              receivedAtMs: kf.receivedAtMs,
            })
          );
        }
        return;
      }

      // Post-auth PLI handling with stream validation & 500ms server-side rate limiting
      const disc = msg.type ?? msg.kind;
      if (disc === 'pli') {
        const streamId = Number(msg.streamId);
        if (!isValidSemanticStreamId(streamId)) {
          ws.send(JSON.stringify({ type: 'error', status: 400, error: 'Invalid PLI streamId.' }));
          return;
        }
        const now = Date.now();
        const prev = authedSession.lastPliByStream.get(streamId) ?? 0;
        if (now - prev < PLI_MIN_INTERVAL_MS) {
          ws.send(JSON.stringify({ type: 'error', status: 429, error: 'PLI rate limit exceeded.' }));
          return;
        }
        authedSession.lastPliByStream.set(streamId, now);
        const pliRecord = {
          streamId,
          missingBaseSeq: Number(msg.missingBaseSeq) || 0,
          reason: typeof msg.reason === 'string' ? msg.reason : 'missing-keyframe',
        };
        authedSession.pliHistory.push(pliRecord);
        const fwd = JSON.stringify({
          type: 'pli',
          contractVersion: INTEGRATION_CONTRACT_VERSION,
          ...pliRecord,
          requestedAtMs: now,
        });
        for (const senderWs of authedSession.senders) {
          if (senderWs.readyState === 1) senderWs.send(fwd);
        }
      }
    });

    ws.on('close', () => {
      if (authedSession && rxEntry) {
        authedSession.receivers.delete(rxEntry);
      }
      if (authedSession && role === 'sender') {
        authedSession.senders.delete(ws);
      }
    });
  }
}

function sampleScene(seq: number, entityX = 0.34): SceneState {
  return {
    streamSeq: seq,
    quantizationBits: 12,
    camera: { pitchDeg: -26, fovDeg: 66, horizonY: 0.25 },
    palette: {
      skyTop: '#0f172a',
      skyBottom: '#334155',
      groundPrimary: '#1e293b',
      groundSecondary: '#475569',
      surfacePrimary: '#64748b',
      accent: '#0284c7',
      lightingKelvin: 5600,
    },
    structures: [
      {
        id: 1,
        kind: 'road',
        color: '#475569',
        strokeWidthPx: 40,
        points: [
          [0.12, 0.95],
          [0.5, 0.28],
          [0.88, 0.95],
        ],
      },
    ],
    entities: [
      {
        id: 1,
        label: 'Convoy Alpha',
        category: 'vehicle',
        priority: 'critical',
        bbox: [entityX, 0.54, 0.14, 0.1],
        headingDeg: 18,
        velocity: [0.06, -0.04],
        primaryColor: '#0284c7',
        secondaryColor: '#f8fafc',
        confidence: 0.97,
      },
    ],
  };
}

function sampleDelta(seq: number, baseSeq: number, nextX: number): VisualDeltaV2 {
  return {
    streamSeq: seq,
    baseKeyframeSeq: baseSeq,
    quantizationBits: 12,
    unchangedAreaPct: 91,
    lightingShiftKelvin: 0,
    cameraPan: [0.01, 0],
    ops: [
      {
        entityId: 1,
        action: 'moved',
        category: 'vehicle',
        priority: 'critical',
        nextBbox: [nextX, 0.5, 0.14, 0.1],
        headingDeg: 24,
        velocity: [0.07, -0.05],
        primaryColor: '#0284c7',
        secondaryColor: '#f8fafc',
        confidence: 0.98,
        label: 'Convoy Alpha',
      },
    ],
  };
}

function sampleAudio(seq: number, text: string): AudioFrameV2 {
  return {
    streamSeq: seq,
    voiceName: 'Kore',
    urgency: 'critical',
    speakingRateWpm: 150,
    noiseSuppressedDb: 28,
    prosodyStyle: 'Clear tactical dispatch',
    meaningText: text,
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${label} after ${timeoutMs}ms.`));
        return;
      }
      setTimeout(tick, 15);
    };
    tick();
  });
}

function sha256Hex(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function testSuite1BrowserSeV1CryptoAndGoldenVectors() {
  const fixturePath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../strata-integration/golden-fixtures.json'
  );
  const bundle = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as GoldenFixturesBundle;
  const vec2 = bundle.vectors.find((v) => v.id === 'sl-keyframe-12bit')!;
  const vec6 = bundle.vectors.find((v) => v.id === 'se-v1-encrypted-sl-12bit')!;

  // Decrypt Node-encrypted Golden Vector 6 using browser WebCrypto + @noble/hashes scrypt
  const seBytes = hexToBytes(vec6.payloadHex);
  const decrypted = await decryptSeV1PayloadBrowser(
    seBytes,
    vec6.expected.passphrase!,
    bundle.testCidHex
  );
  assert.equal(sha256Hex(decrypted), vec2.payloadSha256);

  // Re-encrypt with deterministic IV via WebCrypto and confirm bit-for-bit match with Golden Vector 6!
  const deterministicIv = hexToBytes('0102030405060708090a0b0c');
  const reEncrypted = await encryptSeV1PayloadBrowser(
    decrypted,
    vec6.expected.passphrase!,
    bundle.testCidHex,
    deterministicIv
  );
  assert.equal(sha256Hex(reEncrypted), vec6.payloadSha256);

  const fp = await getSeV1KeyFingerprintBrowser(vec6.expected.passphrase!, bundle.testCidHex);
  assert.equal(fp.length, 12);

  // Reject 1-bit ciphertext tamper
  const tamperedCt = new Uint8Array(seBytes);
  tamperedCt[tamperedCt.byteLength - 1] ^= 0x01;
  await assert.rejects(() =>
    decryptSeV1PayloadBrowser(tamperedCt, vec6.expected.passphrase!, bundle.testCidHex)
  );

  // Reject 1-bit auth tag tamper
  const tamperedTag = new Uint8Array(seBytes);
  tamperedTag[20] ^= 0x80;
  await assert.rejects(() =>
    decryptSeV1PayloadBrowser(tamperedTag, vec6.expected.passphrase!, bundle.testCidHex)
  );

  // Reject wrong passphrase & wrong CID
  await assert.rejects(() =>
    decryptSeV1PayloadBrowser(seBytes, 'wrong-passphrase-123', bundle.testCidHex)
  );
  await assert.rejects(() =>
    decryptSeV1PayloadBrowser(seBytes, vec6.expected.passphrase!, 'ffffffffffffffff')
  );

  // Reject unsafe URL schemes
  assert.throws(() => validateStrataConcentratorUrl('javascript:alert(1)'));
  assert.throws(() => validateStrataConcentratorUrl('ftp://example.com'));
  assert.throws(() => validateStrataConcentratorUrl('https://user:pass@example.com'));
}

async function testSuite2DirectWsAuthEncryptedSlSdSaAndTelemetry(server: MockStrataPhase3aServer) {
  const cid = 'a1b2c3d4e5f60718';
  const token = 'tok-device2-phase4-alpha';
  const passphrase = 'tactical-passphrase-v4';
  server.registerSession(cid, token);

  // 2a. Unauthorized receiver rejected with AUTH_REJECTED / AUTH_401
  const badErrors: string[] = [];
  const badReceiver = new StrataDirectReceiver(
    {
      strataUrl: server.baseUrl,
      cid,
      token: 'forged-bearer-token',
      streamId: 2,
      passphrase,
      autoReconnect: false,
    },
    {
      onWarningOrError: (err) => badErrors.push(err.code),
    }
  );
  badReceiver.connect();
  await waitFor(() => badErrors.includes('AUTH_401') || badErrors.includes('AUTH_REJECTED'), 2500, 'unauthorized close');
  badReceiver.disconnect();

  // Out-of-range streamId rejected immediately
  assert.throws(
    () =>
      new StrataDirectReceiver({
        strataUrl: server.baseUrl,
        cid,
        token,
        streamId: 10,
      })
  );

  // 2b. Authorized Device 2 connects directly to /ws/strata and receives SE-encrypted SL + SD + SA + telemetry
  const decodedEvents: DirectDecodedFrameEvent[] = [];
  let telemetrySeen = false;
  let connected = false;

  const device2 = new StrataDirectReceiver(
    {
      strataUrl: server.baseUrl,
      cid,
      token,
      streamId: 2,
      passphrase,
      autoReconnect: false,
    },
    {
      onStateChange: (s) => {
        if (s === 'connected') connected = true;
      },
      onDecodedFrame: (ev) => decodedEvents.push(ev),
      onTelemetry: (tel) => {
        if (tel.operationalMode === 'congested' && tel.recommendedQuantizationBits === 12) {
          telemetrySeen = true;
        }
      },
    }
  );
  device2.connect();
  await waitFor(() => connected, 2500, 'device2 auth connected');

  // Device 1 encrypts SL, SD, SA with Node wireCrypto (SE v1) and pushes opaquely through Strata
  const slRaw = encodeVisualFrame(sampleScene(1, 0.34)).payloadBytes;
  const slEnc = encryptWirePayload(slRaw, passphrase, cid);
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 1,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(slEnc).toString('base64'),
    isKeyframe: true,
  });

  const sdRaw = encodeDeltaFrame(sampleDelta(2, 1, 0.48)).payloadBytes;
  const sdEnc = encryptWirePayload(sdRaw, passphrase, cid);
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 2,
    magic: 'SE',
    pathSlot: 1,
    fecRecovered: true,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(sdEnc).toString('base64'),
  });

  const saRaw = encodeAudioFrame(sampleAudio(3, 'Device 2 independent audio verified.')).payloadBytes;
  const saEnc = encryptWirePayload(saRaw, passphrase, cid);
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 3,
    magic: 'SE',
    pathSlot: 2,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(saEnc).toString('base64'),
  });

  server.pushTelemetry(cid, {
    mode: 'satcom-handoff',
    activePaths: 2,
    estimatedLossPct: 4.2,
    rttMs: 185,
    recommendedQuantizationBits: 12,
  });

  await waitFor(() => decodedEvents.length === 3 && telemetrySeen, 3500, 'SL+SD+SA+telemetry');
  await device2.flushQueue();

  assert.equal(decodedEvents[0].broadcast.magic, 'SL');
  assert.ok(decodedEvents[0].broadcast.reconstructedSvg?.startsWith('<svg'));
  assert.equal(decodedEvents[0].encrypted, true);

  assert.equal(decodedEvents[1].broadcast.magic, 'SD');
  assert.equal(decodedEvents[1].broadcast.entry.fecRecovered, true);
  assert.ok(decodedEvents[1].sceneState && Math.abs(decodedEvents[1].sceneState.entities[0].bbox[0] - 0.48) < 0.01);

  assert.equal(decodedEvents[2].broadcast.magic, 'SA');
  assert.equal(decodedEvents[2].audioFrame?.meaningText, 'Device 2 independent audio verified.');

  const stats = device2.getStats();
  assert.equal(stats.framesDecrypted, 3);
  assert.equal(stats.visualKeyframesDecoded, 1);
  assert.equal(stats.visualDeltasDecoded, 1);
  assert.equal(stats.audioFramesDecoded, 1);

  device2.disconnect();
}

async function testSuite3MissingKeyframePliRecoveryAndRateLimiting(server: MockStrataPhase3aServer) {
  const cid = '1122334455667788';
  const token = 'tok-pli-recovery-beta';
  const passphrase = 'pli-secret-passphrase';
  const session = server.registerSession(cid, token);

  let connected = false;
  const decodedEvents: DirectDecodedFrameEvent[] = [];
  const warnings: string[] = [];

  const device2 = new StrataDirectReceiver(
    {
      strataUrl: server.baseUrl,
      cid,
      token,
      streamId: 2,
      passphrase,
      autoReconnect: false,
    },
    {
      onStateChange: (s) => {
        if (s === 'connected') connected = true;
      },
      onDecodedFrame: (ev) => decodedEvents.push(ev),
      onWarningOrError: (w) => warnings.push(w.code),
    }
  );
  device2.connect();
  await waitFor(() => connected, 2500, 'device2 pli test connected');

  // Drop initial SL keyframe #10; deliver orphan SD delta #11 referencing baseKeyframeSeq=10
  const orphanSd = encryptWirePayload(
    encodeDeltaFrame(sampleDelta(11, 10, 0.55)).payloadBytes,
    passphrase,
    cid
  );
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 11,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(orphanSd).toString('base64'),
  });

  await waitFor(() => session.pliHistory.length === 1 && warnings.includes('MISSING_BASE_KEYFRAME'), 2500, 'auto PLI sent');
  assert.equal(session.pliHistory[0].streamId, 2);
  assert.equal(session.pliHistory[0].missingBaseSeq, 10);

  // Immediate rapid manual PLI must be rate-limited client-side (< 500ms)
  const rapidPli = device2.requestPli('missing-keyframe', 10);
  assert.equal(rapidPli.sent, false);
  assert.equal(rapidPli.rateLimited, true);

  // Device 1 responds to PLI by sending a fresh SE-encrypted SL keyframe #12, followed by SD delta #13
  const freshSl = encryptWirePayload(
    encodeVisualFrame(sampleScene(12, 0.4)).payloadBytes,
    passphrase,
    cid
  );
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 12,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(freshSl).toString('base64'),
    isKeyframe: true,
  });

  const nextSd = encryptWirePayload(
    encodeDeltaFrame(sampleDelta(13, 12, 0.62)).payloadBytes,
    passphrase,
    cid
  );
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 13,
    magic: 'SE',
    pathSlot: 1,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(nextSd).toString('base64'),
  });

  await waitFor(() => decodedEvents.length === 2, 2500, 'PLI recovery SL + SD');
  assert.equal(decodedEvents[0].broadcast.magic, 'SL');
  assert.equal(decodedEvents[1].broadcast.magic, 'SD');
  assert.ok(decodedEvents[1].sceneState && Math.abs(decodedEvents[1].sceneState.entities[0].bbox[0] - 0.62) < 0.01);

  device2.disconnect();
}

async function testSuite4Device1DisconnectReconnectAndCursorRecovery(server: MockStrataPhase3aServer) {
  const cid = '9988776655443322';
  const token = 'tok-reconnect-gamma';
  const passphrase = 'reconnect-passphrase-v4';
  server.registerSession(cid, token);

  let connectCount = 0;
  const decodedEvents: DirectDecodedFrameEvent[] = [];

  const device2 = new StrataDirectReceiver(
    {
      strataUrl: server.baseUrl,
      cid,
      token,
      streamId: 2,
      passphrase,
      autoReconnect: true,
      reconnectBaseMs: 120,
      reconnectMaxMs: 400,
    },
    {
      onStateChange: (s) => {
        if (s === 'connected') connectCount += 1;
      },
      onDecodedFrame: (ev) => decodedEvents.push(ev),
    }
  );
  device2.connect();
  await waitFor(() => connectCount === 1, 2500, 'initial connect');

  // Deliver SL keyframe #1 while Device 1 is online
  const kf1 = encryptWirePayload(encodeVisualFrame(sampleScene(1, 0.25)).payloadBytes, passphrase, cid);
  server.publishSemanticFrame(cid, {
    streamId: 2,
    seq: 1,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(kf1).toString('base64'),
    isKeyframe: true,
  });
  await waitFor(() => decodedEvents.length === 1, 2500, 'initial keyframe');

  // Device 1 disconnects completely -> Device 2 MUST remain connected & operational
  server.disconnectSenders(cid);
  assert.equal(device2.getStats().transportState, 'connected');
  assert.ok(device2.getLatestScene());

  // Now simulate network drop on Device 2 while frames #2 and #3 arrive on Strata
  server.dropAllReceivers(cid);
  const sd2 = encryptWirePayload(encodeDeltaFrame(sampleDelta(2, 1, 0.39)).payloadBytes, passphrase, cid);
  const sa3 = encryptWirePayload(
    encodeAudioFrame(sampleAudio(3, 'Recovered via cursor after outage.')).payloadBytes,
    passphrase,
    cid
  );
  server.publishSemanticFrame(
    cid,
    {
      streamId: 2,
      seq: 2,
      magic: 'SE',
      pathSlot: 0,
      fecRecovered: false,
      receivedAtMs: Date.now(),
      payloadBase64: Buffer.from(sd2).toString('base64'),
    },
    { broadcastToReceivers: false }
  );
  server.publishSemanticFrame(
    cid,
    {
      streamId: 2,
      seq: 3,
      magic: 'SE',
      pathSlot: 1,
      fecRecovered: false,
      receivedAtMs: Date.now(),
      payloadBase64: Buffer.from(sa3).toString('base64'),
    },
    { broadcastToReceivers: false }
  );

  // Device 2 auto-reconnects AND automatically pulls missed frames #2 and #3 via HTTP cursor fallback!
  await waitFor(() => connectCount >= 2 && decodedEvents.length === 3, 4000, 'auto-reconnect + cursor catch-up');
  await device2.flushQueue();

  assert.equal(decodedEvents[1].source, 'cursor');
  assert.equal(decodedEvents[1].broadcast.magic, 'SD');
  assert.equal(decodedEvents[2].source, 'cursor');
  assert.equal(decodedEvents[2].audioFrame?.meaningText, 'Recovered via cursor after outage.');
  assert.equal(device2.getStats().cursorFramesRecovered, 2);

  // Second cursor sync from seq=0 must deduplicate already-processed frames cleanly
  const dupSync = await device2.syncMissedFrames(0);
  assert.equal(dupSync.ok, true);
  assert.equal(decodedEvents.length, 3);
  assert.ok(device2.getStats().duplicatesRejected >= 2);

  device2.disconnect();
}

async function testSuite5MultiSessionCidIsolationAndMalformedRejection(server: MockStrataPhase3aServer) {
  const cidA = 'aaaaaaaaaaaaaaaa';
  const tokA = 'tok-isolation-alpha';
  const passA = 'passphrase-alpha-1';

  const cidB = 'bbbbbbbbbbbbbbbb';
  const tokB = 'tok-isolation-beta';
  const passB = 'passphrase-beta-2';

  server.registerSession(cidA, tokA);
  server.registerSession(cidB, tokB);

  let connA = false;
  let connB = false;
  const rxAEvents: DirectDecodedFrameEvent[] = [];
  const rxBEvents: DirectDecodedFrameEvent[] = [];
  const rxAErrors: string[] = [];

  const rxA = new StrataDirectReceiver(
    { strataUrl: server.baseUrl, cid: cidA, token: tokA, streamId: 2, passphrase: passA, autoReconnect: false },
    {
      onStateChange: (s) => {
        if (s === 'connected') connA = true;
      },
      onDecodedFrame: (e) => rxAEvents.push(e),
      onWarningOrError: (w) => rxAErrors.push(w.code),
    }
  );
  const rxB = new StrataDirectReceiver(
    { strataUrl: server.baseUrl, cid: cidB, token: tokB, streamId: 2, passphrase: passB, autoReconnect: false },
    {
      onStateChange: (s) => {
        if (s === 'connected') connB = true;
      },
      onDecodedFrame: (e) => rxBEvents.push(e),
    }
  );
  rxA.connect();
  rxB.connect();
  await waitFor(() => connA && connB, 2500, 'both receivers connected');

  // Cross-session cursor auth check: CID B token querying CID A must fail with 403
  const crossRes = await fetch(`${server.baseUrl}/api/strata/stream/2/frames?afterSeq=0`, {
    headers: { 'x-strata-cid': cidA, Authorization: `Bearer ${tokB}` },
  });
  assert.equal(crossRes.status, 403);

  // Unauthenticated cursor check must fail with 401
  const noAuthRes = await fetch(`${server.baseUrl}/api/strata/stream/2/frames?afterSeq=0`);
  assert.equal(noAuthRes.status, 401);

  // Send genuine encrypted SL keyframe ONLY to CID A
  const slA = encryptWirePayload(encodeVisualFrame(sampleScene(1, 0.3)).payloadBytes, passA, cidA);
  const slABase64 = Buffer.from(slA).toString('base64');
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 1,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: slABase64,
    isKeyframe: true,
  });

  await waitFor(() => rxAEvents.length === 1, 2500, 'rxA receives CID A frame');
  // CID B MUST receive zero frames from CID A
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(rxBEvents.length, 0);

  // Test malformed, tampered, and replayed frame rejection on rxA
  // 1) Exact replay of seq=1 -> rejected as duplicate
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 1,
    magic: 'SE',
    pathSlot: 1,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: slABase64,
  });

  // 2) Invalid base64 payload -> quarantined as malformed
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 2,
    magic: 'SL',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: '!!!not-valid-base64!!!',
  });

  // 3) Tampered SE v1 ciphertext -> quarantined as decrypt failure
  const badSe = new Uint8Array(slA);
  badSe[badSe.byteLength - 1] ^= 0xff;
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 3,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(badSe).toString('base64'),
  });

  // 4) Unknown semantic magic bytes -> quarantined as malformed
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 4,
    magic: 'SL',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02]).toString('base64'),
  });

  // 5) Valid SA frame #5 after all malformed attacks proves receiver stayed healthy!
  const validSa = encryptWirePayload(
    encodeAudioFrame(sampleAudio(5, 'Receiver healthy after malformed bursts.')).payloadBytes,
    passA,
    cidA
  );
  server.publishSemanticFrame(cidA, {
    streamId: 2,
    seq: 5,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(validSa).toString('base64'),
  });

  await waitFor(() => rxAEvents.length === 2, 2500, 'rxA survives malformed bursts');
  await rxA.flushQueue();

  const statsA = rxA.getStats();
  assert.equal(statsA.duplicatesRejected, 1);
  assert.equal(statsA.malformedRejected, 2);
  assert.equal(statsA.decryptFailures, 1);
  assert.ok(rxAErrors.includes('MALFORMED_BASE64'));
  assert.ok(rxAErrors.includes('SE_DECRYPT_FAILED'));
  assert.ok(rxAErrors.includes('UNKNOWN_SEMANTIC_MAGIC'));
  assert.equal(rxAEvents[1].audioFrame?.meaningText, 'Receiver healthy after malformed bursts.');
  assert.equal(rxBEvents.length, 0);

  rxA.disconnect();
  rxB.disconnect();
}


async function testSuite6EncryptedFrameCanRetryAfterPassphraseIsSupplied(server: MockStrataPhase3aServer) {
  const cid = 'ccddeeff00112233';
  const token = 'tok-passphrase-retry-delta';
  const passphrase = 'late-device2-passphrase-v1';
  server.registerSession(cid, token);

  let connected = false;
  const decodedEvents: DirectDecodedFrameEvent[] = [];
  const warnings: string[] = [];
  const device2 = new StrataDirectReceiver(
    {
      strataUrl: server.baseUrl,
      cid,
      token,
      streamId: 2,
      autoReconnect: false,
    },
    {
      onStateChange: (state) => {
        if (state === 'connected') connected = true;
      },
      onDecodedFrame: (event) => decodedEvents.push(event),
      onWarningOrError: (warning) => warnings.push(warning.code),
    }
  );

  device2.connect();
  await waitFor(() => connected, 2500, 'receiver connected before passphrase entry');

  const encryptedSl = encryptWirePayload(
    encodeVisualFrame(sampleScene(21, 0.41)).payloadBytes,
    passphrase,
    cid
  );
  const frame: StoredFrame = {
    streamId: 2,
    seq: 21,
    magic: 'SE',
    pathSlot: 0,
    fecRecovered: false,
    receivedAtMs: Date.now(),
    payloadBase64: Buffer.from(encryptedSl).toString('base64'),
    isKeyframe: true,
  };

  server.publishSemanticFrame(cid, frame);
  await waitFor(() => warnings.includes('MISSING_PASSPHRASE'), 2500, 'missing passphrase warning');
  assert.equal(decodedEvents.length, 0);
  assert.equal(device2.getStats().decryptFailures, 1);

  device2.setPassphrase(passphrase);
  server.publishSemanticFrame(cid, frame);
  await waitFor(() => decodedEvents.length === 1, 2500, 'same encrypted frame retried after passphrase');
  await device2.flushQueue();

  assert.equal(decodedEvents[0].broadcast.magic, 'SL');
  assert.equal(decodedEvents[0].encrypted, true);
  assert.equal(decodedEvents[0].sceneState?.streamSeq, 21);
  assert.equal(device2.getStats().framesDecrypted, 1);
  assert.equal(device2.getStats().duplicatesRejected, 0);

  server.publishSemanticFrame(cid, frame);
  await waitFor(() => device2.getStats().duplicatesRejected === 1, 2500, 'accepted frame replay rejected');
  assert.equal(decodedEvents.length, 1);
  device2.disconnect();
}

async function runPhase4VerificationSuite() {
  const server = new MockStrataPhase3aServer();
  await server.start();
  try {
    await testSuite1BrowserSeV1CryptoAndGoldenVectors();
    await testSuite2DirectWsAuthEncryptedSlSdSaAndTelemetry(server);
    await testSuite3MissingKeyframePliRecoveryAndRateLimiting(server);
    await testSuite4Device1DisconnectReconnectAndCursorRecovery(server);
    await testSuite5MultiSessionCidIsolationAndMalformedRejection(server);
    await testSuite6EncryptedFrameCanRetryAfterPassphraseIsSupplied(server);
    console.log('ALL PHASE 4 INDEPENDENT DEVICE 2 RECEIVER TESTS PASSED (6 suites, including passphrase retry recovery)');
  } finally {
    await server.stop();
  }
}

runPhase4VerificationSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
