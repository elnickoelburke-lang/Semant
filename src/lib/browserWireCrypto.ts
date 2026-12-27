import { scryptAsync } from '@noble/hashes/scrypt.js';

/**
 * Browser- and Node-compatible SE v1 authenticated AES-256-GCM cryptography.
 *
 * Byte-for-byte compatible with server-side `src/lib/wireCrypto.ts` and
 * Canonical Integration Contract v1.1.0:
 *   0..1   Magic: "SE" (0x53 0x45)
 *   2      Version: 1 (0x01)
 *   3      CipherSuite: 1 (0x01 = AES-256-GCM)
 *   4..15  12-byte random IV (96-bit)
 *  16..31  16-byte GCM authentication tag (128-bit)
 *  32..N   Encrypted raw SemantLink binary payload (SL / SD / SA)
 *
 * KDF: scrypt(UTF-8(passphrase), UTF-8("semantlink-strata-v1:" + cidHex), N=16384, r=8, p=1, dkLen=32)
 * AAD: [0x53, 0x45, 0x01, 0x01] || UTF-8(cidHex)
 */

export const SE_V1_MAGIC_0 = 0x53; // 'S'
export const SE_V1_MAGIC_1 = 0x45; // 'E'
export const SE_V1_VERSION = 0x01;
export const SE_V1_CIPHER_SUITE_AES256GCM = 0x01;
export const SE_V1_HEADER_BYTES = 32;
export const SE_V1_IV_BYTES = 12;
export const SE_V1_TAG_BYTES = 16;

const textEncoder = new TextEncoder();

/** In-memory only (never written to localStorage/sessionStorage). */
const derivedKeyCache = new Map<string, { cryptoKey: CryptoKey; rawKey: Uint8Array }>();

function getSubtleCrypto(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is unavailable in this runtime.');
  }
  return subtle;
}

function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

export function isSeV1EncryptedPayload(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= SE_V1_HEADER_BYTES &&
    bytes[0] === SE_V1_MAGIC_0 &&
    bytes[1] === SE_V1_MAGIC_1 &&
    bytes[2] === SE_V1_VERSION &&
    bytes[3] === SE_V1_CIPHER_SUITE_AES256GCM
  );
}

export function clearDerivedKeyCache(): void {
  derivedKeyCache.clear();
}

export async function deriveSeV1KeyBrowser(
  passphrase: string,
  cidHex: string
): Promise<{ cryptoKey: CryptoKey; rawKey: Uint8Array }> {
  const cleanCid = cidHex.trim().toLowerCase();
  if (!cleanCid) {
    throw new Error('Session CID is required for SE v1 key derivation.');
  }
  if (!passphrase || passphrase.trim().length < 4) {
    throw new Error('SE v1 decryption passphrase must be at least 4 characters.');
  }

  const cacheKey = `${cleanCid}:${passphrase}`;
  const cached = derivedKeyCache.get(cacheKey);
  if (cached) return cached;

  const passwordBytes = textEncoder.encode(passphrase);
  const saltBytes = textEncoder.encode(`semantlink-strata-v1:${cleanCid}`);
  const rawKey = await scryptAsync(passwordBytes, saltBytes, {
    N: 16384,
    r: 8,
    p: 1,
    dkLen: 32,
  });

  const subtle = getSubtleCrypto();
  const cryptoKey = await subtle.importKey(
    'raw',
    toArrayBuffer(rawKey),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  if (derivedKeyCache.size >= 32) {
    const oldest = derivedKeyCache.keys().next().value;
    if (oldest) derivedKeyCache.delete(oldest);
  }
  const entry = { cryptoKey, rawKey };
  derivedKeyCache.set(cacheKey, entry);
  return entry;
}

export async function getSeV1KeyFingerprintBrowser(
  passphrase: string,
  cidHex: string
): Promise<string> {
  const { rawKey } = await deriveSeV1KeyBrowser(passphrase, cidHex);
  const subtle = getSubtleCrypto();
  const digest = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(rawKey)));
  return Array.from(digest.subarray(0, 6))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}

function buildSeV1Aad(headerPrefix: Uint8Array, cidHex: string): Uint8Array {
  const cidBytes = textEncoder.encode(cidHex.trim().toLowerCase());
  const aad = new Uint8Array(headerPrefix.byteLength + cidBytes.byteLength);
  aad.set(headerPrefix, 0);
  aad.set(cidBytes, headerPrefix.byteLength);
  return aad;
}

/**
 * Decrypts a Contract v1.1.0 SE v1 AES-256-GCM wire payload locally in the browser
 * (or Node.js) with zero server involvement.
 */
export async function decryptSeV1PayloadBrowser(
  wireBytes: Uint8Array,
  passphrase: string,
  cidHex: string
): Promise<Uint8Array> {
  if (!isSeV1EncryptedPayload(wireBytes)) {
    throw new Error('Payload is not a valid SE v1 AES-256-GCM frame.');
  }
  if (wireBytes.byteLength <= SE_V1_HEADER_BYTES) {
    throw new Error('SE v1 frame has empty ciphertext payload.');
  }

  const { cryptoKey } = await deriveSeV1KeyBrowser(passphrase, cidHex);
  const headerPrefix = wireBytes.subarray(0, 4);
  const iv = wireBytes.subarray(4, 16);
  const authTag = wireBytes.subarray(16, 32);
  const ciphertext = wireBytes.subarray(32);

  // Web Crypto AES-GCM requires ciphertext || authTag concatenated
  const combined = new Uint8Array(ciphertext.byteLength + authTag.byteLength);
  combined.set(ciphertext, 0);
  combined.set(authTag, ciphertext.byteLength);

  const aad = buildSeV1Aad(headerPrefix, cidHex);
  const subtle = getSubtleCrypto();

  try {
    const plaintextBuf = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toArrayBuffer(iv),
        additionalData: toArrayBuffer(aad),
        tagLength: SE_V1_TAG_BYTES * 8,
      },
      cryptoKey,
      toArrayBuffer(combined)
    );
    return new Uint8Array(plaintextBuf);
  } catch {
    throw new Error('SE v1 AES-256-GCM authentication failed: wrong passphrase, CID mismatch, or tampered frame.');
  }
}

/**
 * Encrypts a raw SL/SD/SA payload into Contract v1.1.0 SE v1 format using Web Crypto.
 */
export async function encryptSeV1PayloadBrowser(
  plaintext: Uint8Array,
  passphrase: string,
  cidHex: string,
  ivOverride?: Uint8Array
): Promise<Uint8Array> {
  if (plaintext.byteLength === 0) {
    throw new Error('Cannot encrypt an empty semantic payload.');
  }
  const { cryptoKey } = await deriveSeV1KeyBrowser(passphrase, cidHex);
  const headerPrefix = new Uint8Array([
    SE_V1_MAGIC_0,
    SE_V1_MAGIC_1,
    SE_V1_VERSION,
    SE_V1_CIPHER_SUITE_AES256GCM,
  ]);

  let iv: Uint8Array<ArrayBuffer>;
  if (ivOverride) {
    if (ivOverride.byteLength !== SE_V1_IV_BYTES) {
      throw new Error('SE v1 IV must be exactly 12 bytes.');
    }
    iv = new Uint8Array(new ArrayBuffer(SE_V1_IV_BYTES));
    iv.set(ivOverride);
  } else {
    iv = new Uint8Array(new ArrayBuffer(SE_V1_IV_BYTES));
    globalThis.crypto.getRandomValues(iv);
  }

  const aad = buildSeV1Aad(headerPrefix, cidHex);
  const subtle = getSubtleCrypto();
  const encryptedBuf = await subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
      tagLength: SE_V1_TAG_BYTES * 8,
    },
    cryptoKey,
    toArrayBuffer(plaintext)
  );
  const encryptedBytes = new Uint8Array(encryptedBuf);
  const ctLen = encryptedBytes.byteLength - SE_V1_TAG_BYTES;
  const ciphertext = encryptedBytes.subarray(0, ctLen);
  const authTag = encryptedBytes.subarray(ctLen);

  const out = new Uint8Array(SE_V1_HEADER_BYTES + ctLen);
  out.set(headerPrefix, 0);
  out.set(iv, 4);
  out.set(authTag, 16);
  out.set(ciphertext, 32);
  return out;
}

export function decodeBase64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.trim();
  if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error('Malformed base64 semantic frame payload.');
  }
  if (typeof globalThis.atob === 'function') {
    const bin = globalThis.atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  }
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(cleaned, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  throw new Error('No base64 decoder available in this runtime.');
}
