/**
 * True MSB-First Bitstream Writer/Reader & IEEE 802.3 CRC-32.
 *
 * Fixes the SemantLink v1 bug where 12-bit coordinates consumed 2 full bytes (16 bits).
 * With BitWriter/BitReader, 12-bit values pack tightly (two 12-bit coords = 3 bytes).
 * Matches Strata's IEEE 802.3 CRC-32 polynomial (0xedb88320) bit-for-bit.
 */

import type { QuantizationBits } from './types.ts';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function encodeUtf8(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function hexColorToRgb(hex: string): [number, number, number] {
  const clean = (hex || '#64748b').replace('#', '').trim();
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return [100, 116, 139];
}

export function rgbToHexColor(r: number, g: number, b: number): string {
  const toHex = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

export class BitWriter {
  private bytes: number[] = [];
  private currentByte = 0;
  private bitPos = 0; // 0..7 bits filled in currentByte (MSB first)

  get bitLength(): number {
    return this.bytes.length * 8 + this.bitPos;
  }

  get byteAlignedLength(): number {
    return this.bytes.length + (this.bitPos > 0 ? 1 : 0);
  }

  writeBits(value: number, bitCount: number): void {
    if (bitCount < 0 || bitCount > 32) {
      throw new RangeError(`BitWriter.writeBits: invalid bitCount ${bitCount}`);
    }
    if (bitCount === 0) return;

    const unsigned = value >>> 0;
    for (let i = bitCount - 1; i >= 0; i--) {
      const bit = (unsigned >>> i) & 1;
      this.currentByte = (this.currentByte << 1) | bit;
      this.bitPos++;
      if (this.bitPos === 8) {
        this.bytes.push(this.currentByte & 0xff);
        this.currentByte = 0;
        this.bitPos = 0;
      }
    }
  }

  writeByte(value: number): void {
    if (this.bitPos === 0) {
      this.bytes.push(value & 0xff);
    } else {
      this.writeBits(value & 0xff, 8);
    }
  }

  writeBytes(data: Uint8Array): void {
    this.alignToByte();
    for (let i = 0; i < data.byteLength; i++) {
      this.bytes.push(data[i]);
    }
  }

  writeUint16(value: number): void {
    this.writeByte((value >>> 8) & 0xff);
    this.writeByte(value & 0xff);
  }

  writeUint32(value: number): void {
    this.writeByte((value >>> 24) & 0xff);
    this.writeByte((value >>> 16) & 0xff);
    this.writeByte((value >>> 8) & 0xff);
    this.writeByte(value & 0xff);
  }

  writeRgb(hex: string): void {
    const [r, g, b] = hexColorToRgb(hex);
    this.writeByte(r);
    this.writeByte(g);
    this.writeByte(b);
  }

  writeNorm(val: number, bits: QuantizationBits, min = 0, max = 1): void {
    const norm = max === min ? 0 : clamp((val - min) / (max - min), 0, 1);
    const maxInt = (1 << bits) - 1;
    const quantized = Math.round(norm * maxInt);
    this.writeBits(quantized, bits);
  }

  writeFixed8(val: number, min: number, max: number): void {
    const norm = max === min ? 0 : clamp((val - min) / (max - min), 0, 1);
    this.writeByte(Math.round(norm * 255));
  }

  writeShortUtf8(str: string, maxBytes = 31): void {
    this.alignToByte();
    const raw = encodeUtf8(str);
    const clipped = raw.subarray(0, Math.min(raw.byteLength, maxBytes, 255));
    this.writeByte(clipped.byteLength);
    this.writeBytes(clipped);
  }

  writeLongUtf8(str: string, maxBytes = 1024): void {
    this.alignToByte();
    const raw = encodeUtf8(str);
    const clipped = raw.subarray(0, Math.min(raw.byteLength, maxBytes, 65535));
    this.writeUint16(clipped.byteLength);
    this.writeBytes(clipped);
  }

  alignToByte(): void {
    if (this.bitPos > 0) {
      this.currentByte <<= 8 - this.bitPos;
      this.bytes.push(this.currentByte & 0xff);
      this.currentByte = 0;
      this.bitPos = 0;
    }
  }

  toUint8Array(): Uint8Array {
    this.alignToByte();
    return Uint8Array.from(this.bytes);
  }
}

export class BitReader {
  private byteIndex = 0;
  private bitPos = 0; // 0..7 bits consumed in bytes[byteIndex]

  constructor(private readonly data: Uint8Array) {}

  get byteOffset(): number {
    return this.byteIndex + (this.bitPos > 0 ? 1 : 0);
  }

  get remainingBits(): number {
    return (this.data.byteLength - this.byteIndex) * 8 - this.bitPos;
  }

  readBits(bitCount: number): number {
    if (bitCount < 0 || bitCount > 32) {
      throw new RangeError(`BitReader.readBits: invalid bitCount ${bitCount}`);
    }
    if (bitCount === 0) return 0;
    if (this.remainingBits < bitCount) {
      throw new Error(
        `BitReader: unexpected EOF (need ${bitCount} bits, have ${this.remainingBits})`
      );
    }

    let result = 0;
    for (let i = 0; i < bitCount; i++) {
      const byte = this.data[this.byteIndex];
      const bit = (byte >>> (7 - this.bitPos)) & 1;
      result = ((result << 1) | bit) >>> 0;
      this.bitPos++;
      if (this.bitPos === 8) {
        this.bitPos = 0;
        this.byteIndex++;
      }
    }
    return result;
  }

  readByte(): number {
    return this.readBits(8);
  }

  readBytes(len: number): Uint8Array {
    this.alignToByte();
    if (len < 0 || this.byteIndex + len > this.data.byteLength) {
      throw new Error(
        `BitReader: unexpected EOF reading ${len} bytes at offset ${this.byteIndex}/${this.data.byteLength}`
      );
    }
    const slice = this.data.subarray(this.byteIndex, this.byteIndex + len);
    this.byteIndex += len;
    return slice;
  }

  readUint16(): number {
    const hi = this.readByte();
    const lo = this.readByte();
    return ((hi << 8) | lo) >>> 0;
  }

  readUint32(): number {
    const b0 = this.readByte();
    const b1 = this.readByte();
    const b2 = this.readByte();
    const b3 = this.readByte();
    return (((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0);
  }

  readRgb(): string {
    const r = this.readByte();
    const g = this.readByte();
    const b = this.readByte();
    return rgbToHexColor(r, g, b);
  }

  readNorm(bits: QuantizationBits, min = 0, max = 1): number {
    const maxInt = (1 << bits) - 1;
    const raw = this.readBits(bits);
    const norm = raw / maxInt;
    return Number((min + norm * (max - min)).toFixed(5));
  }

  readFixed8(min: number, max: number): number {
    const raw = this.readByte();
    return Number((min + (raw / 255) * (max - min)).toFixed(4));
  }

  readShortUtf8(): string {
    this.alignToByte();
    const len = this.readByte();
    const bytes = this.readBytes(len);
    return decodeUtf8(bytes);
  }

  readLongUtf8(): string {
    this.alignToByte();
    const len = this.readUint16();
    const bytes = this.readBytes(len);
    return decodeUtf8(bytes);
  }

  alignToByte(): void {
    if (this.bitPos > 0) {
      this.bitPos = 0;
      this.byteIndex++;
    }
  }
}

// IEEE 802.3 CRC-32 (matches Strata wire.ts)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function bytesToHex(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i++) {
    parts.push(bytes[i].toString(16).padStart(2, '0').toUpperCase());
  }
  return parts.join(' ');
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2 !== 0) {
    throw new Error('Invalid hex string length');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.byteLength; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
