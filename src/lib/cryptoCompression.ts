/**
 * Native GZIP Compression (CompressionStream / DecompressionStream)
 * and SHA-256 integrity verification (crypto.subtle.digest with pure-JS fallback).
 */

const ENVELOPE_MAGIC = new Uint8Array([0x4f, 0x4c, 0x4e, 0x4b]); // "OLNK"

// Precomputed IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array, length = data.length): number {
  let c = 0xffffffff;
  for (let i = 0; i < length; i++) {
    c = (c >>> 8) ^ CRC32_TABLE[(c ^ data[i]) & 0xff];
  }
  return (c ^ 0xffffffff) >>> 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

// Pure-JS SHA-256 fallback only used if crypto.subtle is unavailable (e.g. non-HTTPS LAN dev)
function sha256Fallback(data: Uint8Array): string {
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  const H = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const W = new Uint32Array(64);
  const rotr = (n: number, x: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      W[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(7, W[i - 15]) ^ rotr(18, W[i - 15]) ^ (W[i - 15] >>> 3);
      const s1 = rotr(17, W[i - 2]) ^ rotr(19, W[i - 2]) ^ (W[i - 2] >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + W[i]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  const digest = new Uint8Array(32);
  const dv = new DataView(digest.buffer);
  for (let i = 0; i < 8; i++) dv.setUint32(i * 4, H[i], false);
  return bytesToHex(digest);
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const bufferCopy = new Uint8Array(data.byteLength);
    bufferCopy.set(data);
    const hashBuffer = await crypto.subtle.digest('SHA-256', bufferCopy.buffer);
    return bytesToHex(new Uint8Array(hashBuffer));
  }
  return sha256Fallback(data);
}

async function readStreamToUint8Array(
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLen = 0;
  while (true) {
    const {done, value} = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      totalLen += value.byteLength;
    }
  }
  const merged = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function gzipCompress(data: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('Native CompressionStream (GZIP) is not supported in this browser.');
  }
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  writer.write(copy).catch(() => {});
  writer.close().catch(() => {});
  return readStreamToUint8Array(cs.readable);
}

export async function gzipDecompress(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Native DecompressionStream (GZIP) is not supported in this browser.');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  writer.write(copy).catch(() => {});
  writer.close().catch(() => {});
  return readStreamToUint8Array(ds.readable);
}

export interface PackedFileResult {
  compressedPayload: Uint8Array;
  sha256: string;
  originalSize: number;
  compressedSize: number;
}

export interface UnpackedFileResult {
  name: string;
  mimeType: string;
  originalSize: number;
  expectedSha256: string;
  actualSha256: string;
  verified: boolean;
  bytes: Uint8Array;
}

export async function packFileEnvelope(
  name: string,
  mimeType: string,
  rawBytes: Uint8Array
): Promise<PackedFileResult> {
  const sha256 = await sha256Hex(rawBytes);
  const headerObj = {
    name,
    mimeType: mimeType || 'application/octet-stream',
    originalSize: rawBytes.byteLength,
    sha256,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(headerObj));
  const envelope = new Uint8Array(4 + 2 + headerBytes.byteLength + rawBytes.byteLength);
  envelope.set(ENVELOPE_MAGIC, 0);
  const view = new DataView(envelope.buffer);
  view.setUint16(4, headerBytes.byteLength, false);
  envelope.set(headerBytes, 6);
  envelope.set(rawBytes, 6 + headerBytes.byteLength);

  const compressedPayload = await gzipCompress(envelope);
  return {
    compressedPayload,
    sha256,
    originalSize: rawBytes.byteLength,
    compressedSize: compressedPayload.byteLength,
  };
}

export async function unpackFileEnvelope(
  compressedPayload: Uint8Array
): Promise<UnpackedFileResult> {
  const envelope = await gzipDecompress(compressedPayload);
  if (
    envelope.byteLength < 6 ||
    envelope[0] !== ENVELOPE_MAGIC[0] ||
    envelope[1] !== ENVELOPE_MAGIC[1] ||
    envelope[2] !== ENVELOPE_MAGIC[2] ||
    envelope[3] !== ENVELOPE_MAGIC[3]
  ) {
    throw new Error('Invalid OptiLink transfer envelope header after decompression.');
  }
  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const headerLen = view.getUint16(4, false);
  if (6 + headerLen > envelope.byteLength) {
    throw new Error('Corrupted envelope metadata length.');
  }
  const headerJson = new TextDecoder().decode(envelope.subarray(6, 6 + headerLen));
  const meta = JSON.parse(headerJson) as {
    name: string;
    mimeType: string;
    originalSize: number;
    sha256: string;
  };
  const rawBytes = envelope.slice(6 + headerLen, 6 + headerLen + meta.originalSize);
  const actualSha256 = await sha256Hex(rawBytes);

  return {
    name: meta.name || 'recovered-file.bin',
    mimeType: meta.mimeType || 'application/octet-stream',
    originalSize: meta.originalSize,
    expectedSha256: meta.sha256,
    actualSha256,
    verified: actualSha256 === meta.sha256,
    bytes: rawBytes,
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
