import crypto from 'crypto';

/**
 * Authenticated AES-256-GCM wire envelope ("SE" v1) for SemantLink <-> Strata.
 *
 * Layout:
 *   0..1   Magic: "SE" (0x53 0x45)
 *   2      Version: 1
 *   3      CipherSuite: 1 = AES-256-GCM
 *   4..15  12-byte cryptographically random IV (unique per frame)
 *  16..31  16-byte GCM authentication tag (tamper-proof MAC)
 *  32..N   Encrypted SemantLink binary payload (SL / SD / SA)
 *
 * Overhead: 32 bytes fixed. Key derived via scrypt from session passphrase + CID salt.
 */

export const ENCRYPTED_MAGIC_0 = 0x53; // 'S'
export const ENCRYPTED_MAGIC_1 = 0x45; // 'E'
export const ENCRYPTED_HEADER_BYTES = 32;

const keyCache = new Map<string, Buffer>();

export function deriveSessionKey(passphrase: string, cidHex: string): Buffer {
  const cacheKey = `${cidHex}:${passphrase}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  const salt = Buffer.from(`semantlink-strata-v1:${cidHex}`, 'utf8');
  const key = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 });
  if (keyCache.size > 32) {
    const first = keyCache.keys().next().value;
    if (first) keyCache.delete(first);
  }
  keyCache.set(cacheKey, key);
  return key;
}

export function getKeyFingerprint(passphrase: string, cidHex: string): string {
  const key = deriveSessionKey(passphrase, cidHex);
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 12).toUpperCase();
}

export function isEncryptedWirePayload(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= ENCRYPTED_HEADER_BYTES &&
    bytes[0] === ENCRYPTED_MAGIC_0 &&
    bytes[1] === ENCRYPTED_MAGIC_1 &&
    bytes[2] === 1 &&
    bytes[3] === 1
  );
}

export function encryptWirePayload(
  plaintext: Uint8Array,
  passphrase: string,
  cidHex: string
): Uint8Array {
  if (!passphrase || passphrase.trim().length < 4) {
    throw new Error('Encryption passphrase must be at least 4 characters.');
  }
  const key = deriveSessionKey(passphrase, cidHex);
  const iv = crypto.randomBytes(12);
  const headerPrefix = Buffer.from([ENCRYPTED_MAGIC_0, ENCRYPTED_MAGIC_1, 1, 1]);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.concat([headerPrefix, Buffer.from(cidHex, 'utf8')]));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const out = new Uint8Array(ENCRYPTED_HEADER_BYTES + ciphertext.byteLength);
  out.set(headerPrefix, 0);
  out.set(iv, 4);
  out.set(authTag, 16);
  out.set(ciphertext, 32);
  return out;
}

export function decryptWirePayload(
  wireBytes: Uint8Array,
  passphrase: string,
  cidHex: string
): Uint8Array {
  if (!isEncryptedWirePayload(wireBytes)) {
    throw new Error('Payload is not a valid SE v1 AES-256-GCM encrypted frame.');
  }
  const key = deriveSessionKey(passphrase, cidHex);
  const headerPrefix = Buffer.from(wireBytes.subarray(0, 4));
  const iv = Buffer.from(wireBytes.subarray(4, 16));
  const authTag = Buffer.from(wireBytes.subarray(16, 32));
  const ciphertext = Buffer.from(wireBytes.subarray(32));

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.concat([headerPrefix, Buffer.from(cidHex, 'utf8')]));
  decipher.setAuthTag(authTag);

  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return new Uint8Array(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength);
  } catch {
    throw new Error('AES-256-GCM authentication failed: wrong key or tampered ciphertext.');
  }
}
