import crypto from 'crypto';

/**
 * SemantLink Encrypted Wire Envelope ("SE" v1) using AES-256-GCM.
 *
 * Layout (35 bytes fixed overhead + N ciphertext bytes):
 *   0..1   Magic: "SE" (0x53 0x45)
 *   2      Version: 1
 *   3..6   KeyID: first 4 bytes of SHA-256(key) for key-rotation validation
 *   7..18  IV / Nonce: 12 random bytes (96-bit NIST-recommended GCM nonce)
 *  19..34  GCM Auth Tag: 16 bytes (128-bit integrity & authenticity tag)
 *  35..N   AES-256-GCM ciphertext (with AAD = bytes 0..6)
 */

export const SE_MAGIC_0 = 0x53; // 'S'
export const SE_MAGIC_1 = 0x45; // 'E'
export const SE_VERSION = 1;
export const SE_OVERHEAD_BYTES = 35;

export interface SessionCryptoKey {
  keyBytes: Buffer;
  keyIdHex: string; // 8 hex chars (4 bytes) fingerprint
  createdAtIso: string;
}

export function generateSessionKey(): SessionCryptoKey {
  const keyBytes = crypto.randomBytes(32); // 256-bit AES key
  const keyIdHex = crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 8);
  return {
    keyBytes,
    keyIdHex,
    createdAtIso: new Date().toISOString(),
  };
}

export function isEncryptedEnvelope(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= SE_OVERHEAD_BYTES + 1 &&
    bytes[0] === SE_MAGIC_0 &&
    bytes[1] === SE_MAGIC_1 &&
    bytes[2] === SE_VERSION
  );
}

export function encryptSemanticPayload(
  plaintext: Uint8Array,
  sessionKey: SessionCryptoKey
): Uint8Array {
  const iv = crypto.randomBytes(12);
  const keyIdBuf = Buffer.from(sessionKey.keyIdHex, 'hex');
  const headerAad = Buffer.alloc(7);
  headerAad[0] = SE_MAGIC_0;
  headerAad[1] = SE_MAGIC_1;
  headerAad[2] = SE_VERSION;
  keyIdBuf.copy(headerAad, 3, 0, 4);

  const cipher = crypto.createCipheriv('aes-256-gcm', sessionKey.keyBytes, iv);
  cipher.setAAD(headerAad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  const out = new Uint8Array(SE_OVERHEAD_BYTES + ciphertext.byteLength);
  out.set(headerAad, 0);
  out.set(iv, 7);
  out.set(authTag, 19);
  out.set(ciphertext, 35);
  return out;
}

export function decryptSemanticPayload(
  wireBytes: Uint8Array,
  sessionKey: SessionCryptoKey
): { plaintext: Uint8Array; keyIdHex: string } {
  if (!isEncryptedEnvelope(wireBytes)) {
    throw new Error('Invalid SE v1 encrypted envelope header.');
  }

  const headerAad = Buffer.from(wireBytes.subarray(0, 7));
  const keyIdHex = headerAad.subarray(3, 7).toString('hex');
  if (keyIdHex !== sessionKey.keyIdHex) {
    throw new Error(`Encryption key mismatch (frame keyId=${keyIdHex}, active=${sessionKey.keyIdHex}).`);
  }

  const iv = Buffer.from(wireBytes.subarray(7, 19));
  const authTag = Buffer.from(wireBytes.subarray(19, 35));
  const ciphertext = Buffer.from(wireBytes.subarray(35));

  const decipher = crypto.createDecipheriv('aes-256-gcm', sessionKey.keyBytes, iv);
  decipher.setAAD(headerAad);
  decipher.setAuthTag(authTag);

  try {
    const plaintextBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { plaintext: new Uint8Array(plaintextBuf), keyIdHex };
  } catch {
    throw new Error('AES-256-GCM authentication tag verification failed (tampered or corrupted wire frame).');
  }
}
