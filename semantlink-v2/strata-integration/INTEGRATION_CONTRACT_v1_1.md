# Strata ↔ SemantLink v2 Canonical Integration Contract

**Contract Version:** `1.1.0`  
**Status:** Phase 3A (Strata) & Phase 3B (SemantLink v2) Canonical Specification  
**Golden Test Vectors:** `semantlink-v2/strata-integration/golden-fixtures.json` (`contractVersion: "1.1.0"`)

---

## 1. Architectural Ownership

| Subsystem | Role | Owns | Explicitly Does NOT Own |
|---|---|---|---|
| **CAB** (Central Application Brain) | System coordination | Session intent, operational mode classification, security posture, concurrency admission (`CONCURRENCY_MATRIX`) | Per-path packet scheduling, binary codec internals |
| **URAL** (Unified Resource & Adaptation Layer) | Shared resource arbitration | Hardware port arbitration (`camera-io`, `mic-io`, radio adapters), cross-subsystem bitrate/FPS/quantization budgets, priority class mapping | Per-path cwnd/RTT/FEC transport scheduling |
| **Strata** | Transport infrastructure | Multipath scheduling, AIMD cwnd, XOR-FEC / RS-FEC, `STRA v1` wire framing, radio paths, relay delivery | Semantic extraction, `SL`/`SD`/`SA` decoding, `SE v1` E2E decryption |
| **SemantLink v2** | Semantic data layer | `SL`/`SD`/`SA` binary codec, `SE v1` E2E encryption, `SceneStateStore`, SVG/audio reconstruction, adaptive re-encoding | Per-path radio transport or congestion windows |

---

## 2. Binary Frame Format & `SE v1` Header Layout

### 2.1 Outer Transport Frame (`STRA v1` — Owned by Strata)
- Fixed **36-byte** big-endian header (`STRATA_MAGIC = 0x53545241`), IEEE 802.3 CRC-32 over bytes `0..31 + payload` stored at bytes `32..35`.
- `MAX_SHARD_PAYLOAD = 65535` (WS/HTTP); single-shard UDP target `<= 1,100 B`.

### 2.2 Inner Semantic Payload (Owned by SemantLink v2)
- Raw `semantlink-core` v2 binary frames (opaque bytes to Strata — never UTF-8 decoded, never truncated):
  - `SL` (`0x53 0x4C`) — Visual Keyframe (`SceneState`)
  - `SD` (`0x53 0x44`) — Stateful Visual Delta (`VisualDeltaV2`)
  - `SA` (`0x53 0x41`) — Survival Semantic Audio (`AudioFrameV2`)

### 2.3 End-to-End Encryption Envelope (`SE v1` — Exact 32-Byte Header)
Defined in `src/lib/wireCrypto.ts`:

| Byte Offset | Size | Field | Value / Specification |
|---|---:|---|---|
| `0..1` | 2 B | Magic | ASCII `"SE"` (`0x53 0x45`) |
| `2` | 1 B | Version | `0x01` (`1`) |
| `3` | 1 B | CipherSuite | `0x01` (`AES-256-GCM`) |
| `4..15` | 12 B | IV / Nonce | Cryptographically random 96-bit IV (unique per frame) |
| `16..31` | 16 B | Auth Tag | 128-bit AES-256-GCM authentication tag (MAC) |
| **Total Header** | **32 B** | — | `2 + 1 + 1 + 12 + 16 = 32 bytes` exact |
| `32..N` | var | Ciphertext | Encrypted raw `SL` / `SD` / `SA` payload |

- **AAD:** `[0x53, 0x45, 0x01, 0x01] || UTF-8(cidHex)`
- **KDF:** `scrypt(passphrase, "semantlink-strata-v1:" + cidHex, N=16384, r=8, p=1, dkLen=32)`
- **Zero-Knowledge Relay Rule:** Strata `server.ts` MUST NOT decrypt `semantic-stream` payloads (server AEAD remains strictly scoped to `TWO_WAY_TUN_STREAM_ID = 8800`).
- **Priority Mirroring Rule (TypeScript, Rust, Android):** Trigger priority mirroring on **`SL`, `SD`, `SA`, or `SE` magic bytes OR any frame belonging to a reserved `semantic-stream` ID (`2..9`)**. Because `SE v1` encrypts above Strata, Strata MUST keep XOR-FEC enabled on `semantic-stream`.

---

## 3. Reserved Stream IDs & Isolation

| Stream ID Range | Kind | Owner / Purpose | Cap & Eviction Policy |
|---|---|---|---|
| `0` | Control | `PROBE` / health | N/A |
| `1` | `datagram` | Legacy UTF-8 datagrams | Preserved untouched (`1,200` cap, UTF-8) |
| **`2..9`** | **`semantic-stream`** | **Reserved exclusively for persistent SemantLink v2 streams** (`2` = default primary visual+audio; `3..9` = auxiliary channels) | **Protected from 16-stream FIFO eviction**; bypasses `MAX_CHUNKS_PER_STREAM = 1200`; uses keyframe-pinned sliding window |
| `10..8799` | `file` / `audio` | Bulk file uploads & voice recordings | Existing `/init`, `/finalize`, `/download` untouched |
| `8800` | TUN | Two-way UDP Layer-3 IPv4 tunnel | Preserved untouched |
| `8801+` | `file` / custom | Bulk / legacy fallback streams | Existing rules untouched |

- `POST /api/strata/stream/init` accepts `kind: 'semantic-stream'` with `streamId` in `2..9` and `expectedChunks: 0, expectedBytes: 0` (rejects `kind: 'semantic-stream'` outside `2..9` and rejects `kind: 'file' | 'audio'` inside `2..9` unless legacy compat fallback is explicitly used when remote server does not advertise `semantic-stream`).
- Rust `SendFile` moves off `stream_id = 1` to `stream_id >= 10`.

---

## 4. Mirroring, Sliding Window & FEC

- **Priority Hierarchy:** `SA > SL > SD > file`.
- **Failover Objective:** `MIRROR_DUP` across independent paths targets **zero-FEC-buffering-delay failover** (design objective; actual switchover latency is bounded by secondary path RTT and jitter).
- **Sliding Window Envelope (Per `semantic-stream`):**
  - `maxFrames = 256` AND `maxStreamBytes = 4 * 1024 * 1024` (4 MB).
  - **Pinned Base Keyframe (`latestKeyframe`):** Most recent `SL` keyframe (or `SE` keyframe marked by sender/stream state) is pinned separately outside FIFO eviction and is never dropped until superseded by a newer `SL` keyframe.
  - **`fecBlocks` Co-Eviction:** Cap at `64` active blocks and evict any block whose `baseSeq + k` falls behind the active sliding window.
  - **Early-Arrival `FEC_PARITY` Rule:** Anchor `baseSeq = dataShard.globalSeq - dataShard.shardIndex` once any data shard arrives; never assume `parityFrame.globalSeq === baseSeq`.
  - **Anti-Replay Cap:** `seenKeys` bounded at `12,000` FIFO entries (`${streamId}:${globalSeq}:${type}:${pathSlot}`).

---

## 5. Receiver Delivery, Backchannel (`PLI`) & Security

### 5.1 Authorization & Session Isolation
- **Strata Side:** All `/ws/strata` subscriptions, `GET /api/strata/stream/:streamId/frames`, and `pli` messages require an authenticated session (`cid` + Bearer token / WS in-band auth). Frames and PLIs are strictly scoped to the authenticated `cid`; cross-session access is rejected (`401`/`403`).
- **SemantLink Side:** `POST /api/strata-bridge/receiver-auth` verifies the `cid` and compares the AES-256-GCM passphrase in constant time (`crypto.timingSafeEqual`) before issuing a 24-byte random `ticket` (1-hour TTL, bound to `cid`). All `/api/strata-bridge/events` and `POST /api/strata-bridge/pli` calls validate the ticket and enforce CID match.

### 5.2 Semantic Frame Push (`/ws/strata` JSON)
```json
{
  "kind": "semantic-frame",
  "contractVersion": "1.1.0",
  "streamId": 2,
  "seq": 42,
  "pathSlot": 0,
  "magic": "SL",
  "recoveredByFec": false,
  "receivedAt": 1766000000000,
  "payloadBase64": "<raw SL/SD/SA or SE v1 bytes>"
}
```
- On receiver subscription, Strata immediately pushes the pinned `latestKeyframe` (if present) before subsequent frames.
- Cursor pull fallback: `GET /api/strata/stream/:streamId/frames?afterSeq=<n>` (authenticated via `x-strata-cid` + `Authorization: Bearer`).

### 5.3 Receiver → Sender `PLI` Backchannel (Validated & Rate-Limited)
```json
{
  "kind": "pli",
  "contractVersion": "1.1.0",
  "streamId": 2,
  "missingBaseSeq": 40,
  "lastGoodSeq": 39,
  "reason": "missing-keyframe"
}
```
- Allowed `reason` values: `'missing-keyframe' | 'decode-error' | 'late-join'`.
- Validation: `streamId` MUST be in `2..9`; `missingBaseSeq` and `lastGoodSeq` MUST be non-negative finite integers; caller MUST hold valid session auth / receiver ticket for the active `cid`.
- **Rate Limit:** Maximum **1 PLI per 500 ms per `(cid, streamId)`** (`HTTP 429` / dropped excess WS PLI) to prevent keyframe-storm DoS.

---

## 6. Adaptive Quantization & Live Telemetry

### 6.1 Canonical Bit-Depth Scale (`16 | 12 | 8` — No `10-bit`)
| Strata `CentralBrain` Mode | SemantLink `StrataLinkHint` Mode | Quantization Ceiling |
|---|---|---|
| `'nominal'` | `'normal'` | `16` (preserves user's `8 / 12 / 16`) |
| `'degraded-multi-path'` | `'congested'` | `12` (caps `16 -> 12`, preserves `8 / 12`) |
| `'single-path-constrained'` | `'degraded'` | `8` |
| `'offline-buffering'` | `'survival'` | `8` + `SA`-only priority |

- SemantLink `normalizeQuantizationBits` defensively maps any legacy `10-bit` hint to `12-bit` during rollout.
- **Actual Re-Encoding Requirement:** When live Strata telemetry changes the effective quantization ceiling (`16 <-> 12 <-> 8`), SemantLink MUST trigger an actual codec re-encode (emitting fresh `SL`/`SD` wire bytes packed at the new bit depth), not merely update a display counter.

### 6.2 Live Telemetry Schema (`/ws/strata` push + `/api/strata/introspect`)
```json
{
  "kind": "telemetry",
  "contractVersion": "1.1.0",
  "operationalMode": "nominal",
  "recommendedQuantizationBits": 16,
  "activePathCount": 3,
  "estimatedLossPct": 0.4,
  "avgRttMs": 28,
  "fecRecoveredTotal": 2,
  "timestampMs": 1766000000000
}
```

---

## 7. Backwards Compatibility & Wire Aliasing (Phase 3A ↔ 3B Cross-Check)
- `streamId === 1` UTF-8 datagrams, `file`/`audio` transfers (`streamId >= 10`), `TWO_WAY_TUN_STREAM_ID = 8800`, UDP :3001 HMAC auth, `LiveTunnelView.tsx`, FIDO2/device keys, and Stripe billing remain untouched.
- SemantLink `StrataBridgeController` probes `kind: 'semantic-stream'` on remote connect and automatically falls back to `kind: 'file'` if connected to an unpatched Strata concentrator.
- **WS Envelope Dual-Compatibility:** SemantLink normalizes both `type` (Strata Phase 3A: `mode`, `activePaths`, `rttMs`, `chunkIdx`, `fecRecovered`, `receivedAtMs`, `requestedAtMs`) and `kind` (`operationalMode`, `activePathCount`, `avgRttMs`, `seq`, `recoveredByFec`, `receivedAt`) on `/ws/strata` and emits both `type: 'pli'` and `kind: 'pli'` on outbound PLI control messages.

