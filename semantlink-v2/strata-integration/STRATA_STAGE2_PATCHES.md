# Strata v2 <-> SemantLink v2 Stage 2 Integration Patches (Verified Against `StrataClient.ts`)

## Findings from `StrataClient.ts` Audit
1. **`FEC_PARITY.globalSeq` is already correct in `StrataClient.ts`:**
   In `executeBondedTransferCore`, `FEC_PARITY` already passes `globalSeq: i` (the block base sequence). Keeping defensive `baseSeqConfirmedFromData` tracking in `server.ts` protects against non-`StrataClient` senders too.
2. **UTF-8 Datagram Corruption & `1200` Chunk Ceiling:**
   `StrataClient.sendBondedDatagram()` encodes UTF-8 text on `streamId: 1`, and Strata `server.ts` hard-codes `streamId === 1 -> 'datagram'` with `.toString('utf8')`, while `streamId >= 2` is capped at `MAX_CHUNKS_PER_STREAM = 1200`. Binary SemantLink `SL`/`SD`/`SA` frames MUST NOT use `sendBondedDatagram()`.
3. **Brain Admission Alignment:**
   `StrataClient` already exposes `claimVoiceRecordingPort()` / `releaseVoiceRecordingPort()` wired into `src/brain/CentralBrain.ts`. Adding `'semantic-stream'` + `camera-io` + `semantic-codec` integrates SemantLink seamlessly under the same arbitration matrix.

---

## Exact Patches to Apply in Strata Repo

### 1. `src/protocol/introspection.ts`
- Add `cameraCapture: boolean;` and `webAudioApi: boolean;` to `BrowserCapabilityAudit`.
- Add optional `registeredSubsystems?: Array<{ id: string; url: string; healthy: boolean; wireMagics: string[] }>;` to `ServerIntrospection`.

### 2. `src/brain/CentralBrain.ts`
- Expand `OperationKind`:
  `export type OperationKind = 'file-transfer' | 'voice-record' | 'datagram-burst' | 'validation-suite' | 'semantic-stream';`
- Register two new ports in `CentralApplicationBrain`:
  - `camera-io` (`kind: 'hardware-io'`)
  - `semantic-codec` (`kind: 'server-slot'`)
- Add `CONCURRENCY_MATRIX` rules:
  - `semantic-stream + file-transfer` -> `'concurrent'` (different `StreamID`, no head-of-line blocking)
  - `semantic-stream + voice-record` -> `'concurrent'` (unless `mic-io` is locked, in which case visual-only `SL`/`SD` adapts without audio)

### 3. `server.ts` (Strata Edge Bonding Concentrator)
- Expand `StreamAssembler.kind`: `'file' | 'audio' | 'datagram' | 'semantic-stream'`.
- In `POST /api/strata/stream/init`: accept `req.body?.kind === 'semantic-stream'` (allow `expectedChunks = 0, expectedBytes = 0` for open-ended continuous semantic streams).
- In `ingestBinaryFrame`:
  - When `stream.kind === 'semantic-stream'`:
    - Maintain a 256-frame sliding window in `stream.chunks` (evict oldest key when `stream.chunks.size >= 256` instead of returning `'Stream chunk limit exceeded'`).
    - Broadcast raw binary payload as base64 without UTF-8 conversion:
      `broadcastJsonToSessionSockets(session, { kind: 'semantic-frame', streamId: frame.streamId, seq: frame.globalSeq, pathSlot, recoveredByFec: false, payloadBase64: Buffer.from(exactBytes).toString('base64') });`
  - Add `baseSeqConfirmedFromData: boolean` on `FecBlockState` so out-of-order `FEC_PARITY` shards always anchor `baseSeq` once any `DATA` shard arrives.
- In `GET /api/strata/introspect`: probe `process.env.SEMANTLINK_URL || 'http://127.0.0.1:3001'` `/api/semant/capabilities` (500 ms timeout) and populate `registeredSubsystems`.

### 4. `src/transport/StrataClient.ts`
- Add `claimCameraPort()`, `releaseCameraPort()`, `getSemantLinkHint()` (using `buildStrataLinkHint` in `StrataSemanticAdapter.ts`), and `sendSemanticPacket(payload: Uint8Array, options?)` using `streamId = 2` (`kind: 'semantic-stream'`) with `FrameType.MIRROR_DUP` across 2 paths when available and a binary outbox fallback when `0/3` paths are reachable.
- Handle `msg.kind === 'semantic-frame'` inside `openWebSocketPath` -> `ws.onmessage` to forward decoded binary bytes to receiver listeners.
