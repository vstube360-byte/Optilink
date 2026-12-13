/**
 * Luby Transform (LT) Rateless Fountain Codec with Robust Soliton Distribution,
 * Belief Propagation Peeling Decoder, CRC-32 Droplet Integrity, Base45 QR encoding,
 * Exclusive Missing-Block Retransmit Mode, and Return-Channel NACK Feedback Packets.
 */
import {crc32} from './cryptoCompression';

export const PACKET_MAGIC_0 = 0x4f; // 'O'
export const PACKET_MAGIC_1 = 0x50; // 'P'
export const PACKET_VERSION = 0x01;
export const PACKET_HEADER_SIZE = 20;
export const PACKET_CRC_SIZE = 4;
export const PACKET_OVERHEAD = PACKET_HEADER_SIZE + PACKET_CRC_SIZE;

// Return-channel NACK feedback packet magic ("ON" = OptiLink NACK)
const NACK_MAGIC_0 = 0x4f; // 'O'
const NACK_MAGIC_1 = 0x4e; // 'N'
const NACK_VERSION = 0x01;

export type OpticalMode = 'qr' | 'cimbar';

export interface FountainDroplet {
  version: number;
  mode: OpticalMode;
  sessionId: number;
  seed: number;
  totalBlocks: number;
  blockSize: number;
  compressedLength: number;
  payload: Uint8Array;
}

export interface MissingFeedbackPacket {
  sessionId: number;
  totalBlocks: number;
  missingIndices: number[];
}

// Fast deterministic PRNG (Mulberry32) shared identically by encoder & decoder
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Computes the Robust Soliton CDF for K source blocks (c = 0.1, delta = 0.05).
 */
function buildRobustSolitonCDF(K: number): Float64Array {
  if (K <= 1) {
    return new Float64Array([1]);
  }
  const c = 0.1;
  const delta = 0.05;
  const R = c * Math.log(K / delta) * Math.sqrt(K);
  const rho = new Float64Array(K + 1);
  const tau = new Float64Array(K + 1);

  rho[1] = 1 / K;
  for (let d = 2; d <= K; d++) {
    rho[d] = 1 / (d * (d - 1));
  }

  const spikeIndex = Math.max(1, Math.min(K, Math.round(K / Math.max(1, R))));
  for (let d = 1; d <= K; d++) {
    if (d < spikeIndex) {
      tau[d] = R / (d * K);
    } else if (d === spikeIndex) {
      tau[d] = (R * Math.log(R / delta)) / K;
    } else {
      tau[d] = 0;
    }
  }

  let Z = 0;
  for (let d = 1; d <= K; d++) Z += rho[d] + tau[d];

  const cdf = new Float64Array(K);
  let acc = 0;
  for (let d = 1; d <= K; d++) {
    acc += (rho[d] + tau[d]) / Z;
    cdf[d - 1] = acc;
  }
  cdf[K - 1] = 1.0;
  return cdf;
}

const cdfCache = new Map<number, Float64Array>();
function getSolitonCDF(K: number): Float64Array {
  let cdf = cdfCache.get(K);
  if (!cdf) {
    if (cdfCache.size > 16) cdfCache.clear();
    cdf = buildRobustSolitonCDF(K);
    cdfCache.set(K, cdf);
  }
  return cdf;
}

/**
 * Deterministically maps (sessionId, seed, K) -> source block indices.
 * - Seeds 0..K-1 are systematic degree-1 source blocks (0% overhead sequential pass,
 *   and also used directly for exclusive missing-block retransmission!).
 * - Seeds >= K use Robust Soliton degree sampling with periodic degree-1 anchors.
 */
export function selectBlockIndices(
  sessionId: number,
  seed: number,
  K: number
): number[] {
  if (K <= 1) return [0];
  if (seed < K) {
    return [seed];
  }

  const rng = mulberry32((sessionId ^ Math.imul(seed + 1, 2654435761)) >>> 0);

  if ((seed - K) % 7 === 0) {
    const idx = Math.floor(rng() * K);
    return [idx];
  }

  const cdf = getSolitonCDF(K);
  const u = rng();
  let lo = 0;
  let hi = K - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cdf[mid] < u) lo = mid + 1;
    else hi = mid;
  }
  const degree = Math.min(K, Math.max(1, lo + 1));

  if (degree === 1) {
    return [Math.floor(rng() * K)];
  }
  const chosen = new Set<number>();
  while (chosen.size < degree) {
    chosen.add(Math.floor(rng() * K));
  }
  return Array.from(chosen);
}

export function serializeDroplet(droplet: FountainDroplet): Uint8Array {
  const totalLen = PACKET_HEADER_SIZE + droplet.blockSize + PACKET_CRC_SIZE;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  out[0] = PACKET_MAGIC_0;
  out[1] = PACKET_MAGIC_1;
  out[2] = droplet.version;
  out[3] = droplet.mode === 'cimbar' ? 1 : 0;
  view.setUint32(4, droplet.sessionId >>> 0, false);
  view.setUint32(8, droplet.seed >>> 0, false);
  view.setUint16(12, droplet.totalBlocks, false);
  view.setUint16(14, droplet.blockSize, false);
  view.setUint32(16, droplet.compressedLength >>> 0, false);
  out.set(droplet.payload.subarray(0, droplet.blockSize), PACKET_HEADER_SIZE);

  const checksum = crc32(out, PACKET_HEADER_SIZE + droplet.blockSize);
  view.setUint32(PACKET_HEADER_SIZE + droplet.blockSize, checksum, false);
  return out;
}

export function parseDroplet(packet: Uint8Array): FountainDroplet | null {
  if (packet.byteLength < PACKET_OVERHEAD + 1) return null;
  if (
    packet[0] !== PACKET_MAGIC_0 ||
    packet[1] !== PACKET_MAGIC_1 ||
    packet[2] !== PACKET_VERSION
  ) {
    return null;
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const mode: OpticalMode = (packet[3] & 1) === 1 ? 'cimbar' : 'qr';
  const sessionId = view.getUint32(4, false);
  const seed = view.getUint32(8, false);
  const totalBlocks = view.getUint16(12, false);
  const blockSize = view.getUint16(14, false);
  const compressedLength = view.getUint32(16, false);

  const expectedLen = PACKET_HEADER_SIZE + blockSize + PACKET_CRC_SIZE;
  if (
    totalBlocks < 1 ||
    blockSize < 1 ||
    compressedLength < 1 ||
    packet.byteLength < expectedLen
  ) {
    return null;
  }

  const receivedCrc = view.getUint32(PACKET_HEADER_SIZE + blockSize, false);
  const computedCrc = crc32(packet, PACKET_HEADER_SIZE + blockSize);
  if (receivedCrc !== computedCrc) {
    return null;
  }

  return {
    version: packet[2],
    mode,
    sessionId,
    seed,
    totalBlocks,
    blockSize,
    compressedLength,
    payload: packet.slice(PACKET_HEADER_SIZE, PACKET_HEADER_SIZE + blockSize),
  };
}

export interface MissingFeedbackQRPage {
  base45Payload: string;
  coveredCount: number;
  firstBlock: number;
  lastBlock: number;
}

const MAX_FEEDBACK_BODY_BYTES = 380; // <= ~591 Base45 chars -> max QR Version 15-16 (crisp & instant camera lock)

interface BlockRange {
  start: number;
  length: number;
}

function buildContiguousRanges(sortedIndices: number[]): BlockRange[] {
  const ranges: BlockRange[] = [];
  if (sortedIndices.length === 0) return ranges;

  let start = sortedIndices[0];
  let prev = start;
  for (let i = 1; i < sortedIndices.length; i++) {
    const cur = sortedIndices[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push({start, length: prev - start + 1});
      start = cur;
      prev = cur;
    }
  }
  ranges.push({start, length: prev - start + 1});
  return ranges;
}

function serializeFeedbackPacket(
  sessionId: number,
  totalBlocks: number,
  encodingType: 0 | 2 | 3,
  body: Uint8Array
): string {
  const headerSize = 10; // magic(2) + ver(1) + encodingType(1) + sessionId(4) + totalBlocks(2)
  const out = new Uint8Array(headerSize + body.byteLength + 4);
  const view = new DataView(out.buffer);

  out[0] = NACK_MAGIC_0;
  out[1] = NACK_MAGIC_1;
  out[2] = NACK_VERSION;
  out[3] = encodingType;
  view.setUint32(4, sessionId >>> 0, false);
  view.setUint16(8, totalBlocks, false);
  out.set(body, headerSize);

  const checksum = crc32(out, headerSize + body.byteLength);
  view.setUint32(headerSize + body.byteLength, checksum, false);
  return base45Encode(out);
}

function encodeBatchCompact(
  sessionId: number,
  totalBlocks: number,
  sortedBatch: number[]
): string {
  const ranges = buildContiguousRanges(sortedBatch);
  const minIdx = sortedBatch[0];
  const maxIdx = sortedBatch[sortedBatch.length - 1];
  const windowLen = maxIdx - minIdx + 1;

  const listBytes = 2 + sortedBatch.length * 2;
  const rangeBytes = 2 + ranges.length * 4;
  const windowMaskBytes = 4 + Math.ceil(windowLen / 8);

  if (listBytes <= rangeBytes && listBytes <= windowMaskBytes) {
    const body = new Uint8Array(listBytes);
    const v = new DataView(body.buffer);
    v.setUint16(0, sortedBatch.length, false);
    for (let i = 0; i < sortedBatch.length; i++) {
      v.setUint16(2 + i * 2, sortedBatch[i], false);
    }
    return serializeFeedbackPacket(sessionId, totalBlocks, 0, body);
  }

  if (rangeBytes <= windowMaskBytes) {
    const body = new Uint8Array(rangeBytes);
    const v = new DataView(body.buffer);
    v.setUint16(0, ranges.length, false);
    for (let i = 0; i < ranges.length; i++) {
      v.setUint16(2 + i * 4, ranges[i].start, false);
      v.setUint16(4 + i * 4, ranges[i].length, false);
    }
    return serializeFeedbackPacket(sessionId, totalBlocks, 2, body);
  }

  const body = new Uint8Array(windowMaskBytes);
  const v = new DataView(body.buffer);
  v.setUint16(0, minIdx, false);
  v.setUint16(2, windowLen, false);
  for (const idx of sortedBatch) {
    const rel = idx - minIdx;
    body[4 + (rel >>> 3)] |= 1 << (rel & 7);
  }
  return serializeFeedbackPacket(sessionId, totalBlocks, 3, body);
}

/**
 * Encodes Return-Channel Missing-Blocks Feedback (NACK) into 1 or more compact, fast-scanning Base45 QR pages.
 * Automatically chooses the smallest encoding among:
 * - Type 0: Explicit uint16 index list (tiny when a few isolated blocks are missed)
 * - Type 2: Contiguous range runs [start, length] (compresses thousands of consecutive missing blocks into bytes)
 * - Type 3: Windowed bitmask [windowStart, windowLength, ...bits] (packs up to ~3,000 scattered blocks in one QR)
 * If a huge transfer has more scattered misses than fit in one crisp QR (~380 body bytes), cleanly splits into pages.
 */
export function encodeMissingFeedbackQRs(
  feedback: MissingFeedbackPacket
): MissingFeedbackQRPage[] {
  const {sessionId, totalBlocks, missingIndices} = feedback;
  const uniqueMissing = Array.from(
    new Set(
      missingIndices.filter(
        (i) => Number.isInteger(i) && i >= 0 && i < totalBlocks
      )
    )
  ).sort((a, b) => a - b);

  if (uniqueMissing.length === 0) return [];

  // Fast path: check if ALL missing blocks fit inside a single crisp QR
  const allRanges = buildContiguousRanges(uniqueMissing);
  const fullWindowLen =
    uniqueMissing[uniqueMissing.length - 1] - uniqueMissing[0] + 1;
  const minAllBytes = Math.min(
    2 + uniqueMissing.length * 2,
    2 + allRanges.length * 4,
    4 + Math.ceil(fullWindowLen / 8)
  );

  if (minAllBytes <= MAX_FEEDBACK_BODY_BYTES) {
    return [
      {
        base45Payload: encodeBatchCompact(sessionId, totalBlocks, uniqueMissing),
        coveredCount: uniqueMissing.length,
        firstBlock: uniqueMissing[0] + 1,
        lastBlock: uniqueMissing[uniqueMissing.length - 1] + 1,
      },
    ];
  }

  // Multi-page compact split: greedily pack the maximum number of missing blocks into each crisp QR page
  const maxRangesPerQR = Math.floor((MAX_FEEDBACK_BODY_BYTES - 2) / 4); // 94 runs
  const maxWindowBlocksPerQR = (MAX_FEEDBACK_BODY_BYTES - 4) * 8; // 3,008 blocks span
  const pages: MissingFeedbackQRPage[] = [];

  let cursor = 0;
  while (cursor < uniqueMissing.length) {
    // Candidate A: how many missing indices fit in maxWindowBlocksPerQR span?
    const winStart = uniqueMissing[cursor];
    let winEndCursor = cursor;
    while (
      winEndCursor < uniqueMissing.length &&
      uniqueMissing[winEndCursor] - winStart < maxWindowBlocksPerQR
    ) {
      winEndCursor++;
    }

    // Candidate B: how many missing indices fit in maxRangesPerQR contiguous runs?
    let rangeEndCursor = cursor;
    let runsUsed = 0;
    while (rangeEndCursor < uniqueMissing.length && runsUsed < maxRangesPerQR) {
      runsUsed++;
      let prev = uniqueMissing[rangeEndCursor++];
      while (
        rangeEndCursor < uniqueMissing.length &&
        uniqueMissing[rangeEndCursor] === prev + 1
      ) {
        prev = uniqueMissing[rangeEndCursor++];
      }
    }

    const chosenEnd = Math.max(winEndCursor, rangeEndCursor, cursor + 1);
    const batch = uniqueMissing.slice(cursor, chosenEnd);
    pages.push({
      base45Payload: encodeBatchCompact(sessionId, totalBlocks, batch),
      coveredCount: batch.length,
      firstBlock: batch[0] + 1,
      lastBlock: batch[batch.length - 1] + 1,
    });
    cursor = chosenEnd;
  }

  return pages;
}

/**
 * Single-string convenience wrapper (returns first compact QR page).
 */
export function encodeMissingFeedbackQR(
  feedback: MissingFeedbackPacket
): string {
  const pages = encodeMissingFeedbackQRs(feedback);
  return pages[0]?.base45Payload ?? '';
}

/**
 * Parses and CRC-32 validates a Return-Channel Missing-Blocks QR string (Types 0, 1, 2, and 3).
 */
export function parseMissingFeedbackQR(
  base45Text: string
): MissingFeedbackPacket | null {
  const bytes = base45Decode(base45Text.trim());
  if (!bytes || bytes.byteLength < 14) return null;
  if (
    bytes[0] !== NACK_MAGIC_0 ||
    bytes[1] !== NACK_MAGIC_1 ||
    bytes[2] !== NACK_VERSION
  ) {
    return null;
  }

  const headerSize = 10;
  const bodySize = bytes.byteLength - headerSize - 4;
  if (bodySize < 1) return null;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const receivedCrc = view.getUint32(headerSize + bodySize, false);
  const computedCrc = crc32(bytes, headerSize + bodySize);
  if (receivedCrc !== computedCrc) return null;

  const encodingType = bytes[3];
  const sessionId = view.getUint32(4, false);
  const totalBlocks = view.getUint16(8, false);
  if (totalBlocks < 1) return null;

  const missingIndices: number[] = [];

  if (encodingType === 0) {
    // Explicit uint16 index list
    if (bodySize < 2) return null;
    const count = view.getUint16(headerSize, false);
    if (bodySize < 2 + count * 2) return null;
    for (let i = 0; i < count; i++) {
      const idx = view.getUint16(headerSize + 2 + i * 2, false);
      if (idx < totalBlocks) {
        missingIndices.push(idx);
      }
    }
  } else if (encodingType === 1) {
    // Legacy full bitmask
    const expectedMaskLen = Math.ceil(totalBlocks / 8);
    if (bodySize < expectedMaskLen) return null;
    for (let idx = 0; idx < totalBlocks; idx++) {
      if ((bytes[headerSize + (idx >>> 3)] >>> (idx & 7)) & 1) {
        missingIndices.push(idx);
      }
    }
  } else if (encodingType === 2) {
    // Contiguous run-length ranges: [rangeCount: u16, (start: u16, length: u16)...]
    if (bodySize < 2) return null;
    const rangeCount = view.getUint16(headerSize, false);
    if (bodySize < 2 + rangeCount * 4) return null;
    for (let r = 0; r < rangeCount; r++) {
      const start = view.getUint16(headerSize + 2 + r * 4, false);
      const length = view.getUint16(headerSize + 4 + r * 4, false);
      const end = Math.min(totalBlocks, start + length);
      for (let idx = start; idx < end; idx++) {
        missingIndices.push(idx);
      }
    }
  } else if (encodingType === 3) {
    // Windowed bitmask: [windowStart: u16, windowLength: u16, ...maskBytes]
    if (bodySize < 4) return null;
    const windowStart = view.getUint16(headerSize, false);
    const windowLength = view.getUint16(headerSize + 2, false);
    const expectedMaskBytes = Math.ceil(windowLength / 8);
    if (bodySize < 4 + expectedMaskBytes) return null;
    const limit = Math.min(windowLength, Math.max(0, totalBlocks - windowStart));
    for (let rel = 0; rel < limit; rel++) {
      if ((bytes[headerSize + 4 + (rel >>> 3)] >>> (rel & 7)) & 1) {
        missingIndices.push(windowStart + rel);
      }
    }
  } else {
    return null;
  }

  return {sessionId, totalBlocks, missingIndices};
}

/**
 * Rateless Fountain Encoder with Exclusive Missing-Block Retransmit Queue support.
 */
export class LubyEncoder {
  public readonly sessionId: number;
  public readonly totalBlocks: number;
  public readonly blockSize: number;
  public readonly compressedLength: number;
  public readonly mode: OpticalMode;
  private readonly sourceBlocks: Uint8Array[];
  private nextSeed = 0;
  private retransmitQueue: number[] | null = null;
  private retransmitCursor = 0;

  constructor(
    compressedData: Uint8Array,
    blockSize: number,
    mode: OpticalMode,
    sessionId?: number
  ) {
    this.mode = mode;
    this.compressedLength = compressedData.byteLength;
    this.blockSize = Math.max(16, Math.min(blockSize, 65000));
    this.totalBlocks = Math.max(1, Math.ceil(compressedData.byteLength / this.blockSize));
    this.sessionId =
      sessionId ??
      (((Math.floor(Math.random() * 0xffffffff) ^ Date.now()) >>> 0) || 1);

    this.sourceBlocks = new Array<Uint8Array>(this.totalBlocks);
    for (let i = 0; i < this.totalBlocks; i++) {
      const block = new Uint8Array(this.blockSize);
      const start = i * this.blockSize;
      const end = Math.min(start + this.blockSize, compressedData.byteLength);
      block.set(compressedData.subarray(start, end), 0);
      this.sourceBlocks[i] = block;
    }
  }

  public reset(): void {
    this.nextSeed = 0;
    this.retransmitCursor = 0;
  }

  /**
   * Switches encoder into Exclusive Missing-Block Retransmit Mode:
   * ONLY the specified missing source block indices are emitted in a tight loop.
   */
  public setRetransmitBlocks(missingIndices: number[]): void {
    const valid = Array.from(
      new Set(
        missingIndices.filter(
          (i) => Number.isInteger(i) && i >= 0 && i < this.totalBlocks
        )
      )
    ).sort((a, b) => a - b);
    this.retransmitQueue = valid.length > 0 ? valid : null;
    this.retransmitCursor = 0;
  }

  public clearRetransmitBlocks(): void {
    this.retransmitQueue = null;
    this.retransmitCursor = 0;
  }

  public getRetransmitBlocks(): number[] | null {
    return this.retransmitQueue;
  }

  public getCurrentSeed(): number {
    return this.nextSeed;
  }

  /**
   * Deterministically generates a droplet + serialized packet for a specific seed without mutating cursor state.
   * Seeds 0..totalBlocks-1 map to systematic degree-1 source blocks; seeds >= totalBlocks produce XOR repair droplets.
   */
  public getDropletForSeed(seed: number): {
    droplet: FountainDroplet;
    packet: Uint8Array;
    indices: number[];
  } {
    const normalizedSeed = Math.max(0, Math.floor(seed)) >>> 0;
    const indices = selectBlockIndices(
      this.sessionId,
      normalizedSeed,
      this.totalBlocks
    );
    const payload = new Uint8Array(this.blockSize);

    for (let k = 0; k < indices.length; k++) {
      const src = this.sourceBlocks[indices[k]];
      for (let i = 0; i < this.blockSize; i++) {
        payload[i] ^= src[i];
      }
    }

    const droplet: FountainDroplet = {
      version: PACKET_VERSION,
      mode: this.mode,
      sessionId: this.sessionId,
      seed: normalizedSeed,
      totalBlocks: this.totalBlocks,
      blockSize: this.blockSize,
      compressedLength: this.compressedLength,
      payload,
    };

    return {
      droplet,
      packet: serializeDroplet(droplet),
      indices,
    };
  }

  public nextDroplet(): {
    droplet: FountainDroplet;
    packet: Uint8Array;
    indices: number[];
    isRetransmit: boolean;
  } {
    // Exclusive Missing-Block Mode: emit ONLY systematic degree-1 blocks for the missed indices
    if (this.retransmitQueue && this.retransmitQueue.length > 0) {
      const targetBlockIdx =
        this.retransmitQueue[this.retransmitCursor % this.retransmitQueue.length];
      this.retransmitCursor++;

      const payload = new Uint8Array(this.sourceBlocks[targetBlockIdx]);
      const droplet: FountainDroplet = {
        version: PACKET_VERSION,
        mode: this.mode,
        sessionId: this.sessionId,
        // Seed === targetBlockIdx (< K) maps deterministically to [targetBlockIdx]!
        seed: targetBlockIdx,
        totalBlocks: this.totalBlocks,
        blockSize: this.blockSize,
        compressedLength: this.compressedLength,
        payload,
      };
      return {
        droplet,
        packet: serializeDroplet(droplet),
        indices: [targetBlockIdx],
        isRetransmit: true,
      };
    }

    const seed = this.nextSeed++;
    const indices = selectBlockIndices(this.sessionId, seed, this.totalBlocks);
    const payload = new Uint8Array(this.blockSize);

    for (let k = 0; k < indices.length; k++) {
      const src = this.sourceBlocks[indices[k]];
      for (let i = 0; i < this.blockSize; i++) {
        payload[i] ^= src[i];
      }
    }

    const droplet: FountainDroplet = {
      version: PACKET_VERSION,
      mode: this.mode,
      sessionId: this.sessionId,
      seed,
      totalBlocks: this.totalBlocks,
      blockSize: this.blockSize,
      compressedLength: this.compressedLength,
      payload,
    };

    return {
      droplet,
      packet: serializeDroplet(droplet),
      indices,
      isRetransmit: false,
    };
  }
}

interface PendingDroplet {
  indices: Set<number>;
  data: Uint8Array;
}

export interface DecoderProgress {
  sessionId: number;
  mode: OpticalMode;
  recoveredBlocks: number;
  totalBlocks: number;
  missingCount: number;
  blockSize: number;
  compressedLength: number;
  framesAccepted: number;
  duplicateFrames: number;
  pendingEquations: number;
  complete: boolean;
  progress: number;
}

/**
 * Rateless Fountain Belief-Propagation Peeling Decoder.
 * Supports querying exact missing block indices for Return-Channel NACK QR generation.
 */
export class LubyDecoder {
  private sessionId: number | null = null;
  private mode: OpticalMode = 'qr';
  private totalBlocks = 0;
  private blockSize = 0;
  private compressedLength = 0;
  private solved: (Uint8Array | null)[] = [];
  private recoveredCount = 0;
  private pending: PendingDroplet[] = [];
  private seenSeeds = new Set<number>();
  private framesAccepted = 0;
  private duplicateFrames = 0;

  public reset(): void {
    this.sessionId = null;
    this.totalBlocks = 0;
    this.blockSize = 0;
    this.compressedLength = 0;
    this.solved = [];
    this.recoveredCount = 0;
    this.pending = [];
    this.seenSeeds.clear();
    this.framesAccepted = 0;
    this.duplicateFrames = 0;
  }

  public getMissingBlockIndices(): number[] {
    const missing: number[] = [];
    for (let i = 0; i < this.totalBlocks; i++) {
      if (!this.solved[i]) missing.push(i);
    }
    return missing;
  }

  public getProgress(): DecoderProgress {
    const progress =
      this.totalBlocks > 0 ? this.recoveredCount / this.totalBlocks : 0;
    return {
      sessionId: this.sessionId ?? 0,
      mode: this.mode,
      recoveredBlocks: this.recoveredCount,
      totalBlocks: this.totalBlocks,
      missingCount: Math.max(0, this.totalBlocks - this.recoveredCount),
      blockSize: this.blockSize,
      compressedLength: this.compressedLength,
      framesAccepted: this.framesAccepted,
      duplicateFrames: this.duplicateFrames,
      pendingEquations: this.pending.length,
      complete: this.totalBlocks > 0 && this.recoveredCount === this.totalBlocks,
      progress,
    };
  }

  public addDroplet(droplet: FountainDroplet): {
    accepted: boolean;
    sessionReset: boolean;
    progress: DecoderProgress;
  } {
    let sessionReset = false;
    if (this.sessionId === null || this.sessionId !== droplet.sessionId) {
      this.reset();
      this.sessionId = droplet.sessionId;
      this.mode = droplet.mode;
      this.totalBlocks = droplet.totalBlocks;
      this.blockSize = droplet.blockSize;
      this.compressedLength = droplet.compressedLength;
      this.solved = new Array<Uint8Array | null>(droplet.totalBlocks).fill(null);
      sessionReset = true;
    }

    if (this.recoveredCount === this.totalBlocks && this.totalBlocks > 0) {
      return {accepted: false, sessionReset, progress: this.getProgress()};
    }

    // Allow re-receiving a degree-1 systematic seed if that block is still unsolved (e.g. from retransmit mode)
    const isDirectSystematicUnsolved =
      droplet.seed < this.totalBlocks && !this.solved[droplet.seed];

    if (this.seenSeeds.has(droplet.seed) && !isDirectSystematicUnsolved) {
      this.duplicateFrames++;
      return {accepted: false, sessionReset, progress: this.getProgress()};
    }
    this.seenSeeds.add(droplet.seed);
    this.framesAccepted++;

    const indices = new Set(
      selectBlockIndices(droplet.sessionId, droplet.seed, droplet.totalBlocks)
    );
    const data = new Uint8Array(droplet.payload);

    for (const idx of Array.from(indices)) {
      const known = this.solved[idx];
      if (known) {
        for (let i = 0; i < this.blockSize; i++) {
          data[i] ^= known[i];
        }
        indices.delete(idx);
      }
    }

    if (indices.size === 0) {
      return {accepted: true, sessionReset, progress: this.getProgress()};
    }

    if (indices.size === 1) {
      const [onlyIdx] = indices;
      this.markSolved(onlyIdx, data);
    } else {
      this.pending.push({indices, data});
    }

    return {accepted: true, sessionReset, progress: this.getProgress()};
  }

  private markSolved(blockIdx: number, blockData: Uint8Array): void {
    const queue: Array<{idx: number; data: Uint8Array}> = [
      {idx: blockIdx, data: blockData},
    ];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (this.solved[current.idx]) continue;

      this.solved[current.idx] = current.data;
      this.recoveredCount++;

      for (let p = this.pending.length - 1; p >= 0; p--) {
        const eq = this.pending[p];
        if (!eq.indices.has(current.idx)) continue;

        for (let i = 0; i < this.blockSize; i++) {
          eq.data[i] ^= current.data[i];
        }
        eq.indices.delete(current.idx);

        if (eq.indices.size === 0) {
          this.pending.splice(p, 1);
        } else if (eq.indices.size === 1) {
          const [nextIdx] = eq.indices;
          this.pending.splice(p, 1);
          queue.push({idx: nextIdx, data: eq.data});
        }
      }
    }
  }

  public assembleCompressedPayload(): Uint8Array | null {
    if (this.totalBlocks === 0 || this.recoveredCount < this.totalBlocks) {
      return null;
    }
    const result = new Uint8Array(this.compressedLength);
    let offset = 0;
    for (let i = 0; i < this.totalBlocks; i++) {
      const block = this.solved[i];
      if (!block) return null;
      const copyLen = Math.min(this.blockSize, this.compressedLength - offset);
      result.set(block.subarray(0, copyLen), offset);
      offset += copyLen;
    }
    return result;
  }
}

// ============================================================================
// RFC 9285 Base45 Encoder / Decoder for QR Alphanumeric Mode (96.9% binary eff.)
// ============================================================================
const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const BASE45_LOOKUP = (() => {
  const arr = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE45_ALPHABET.length; i++) {
    arr[BASE45_ALPHABET.charCodeAt(i)] = i;
  }
  return arr;
})();

export function base45Encode(bytes: Uint8Array): string {
  const out: string[] = [];
  let i = 0;
  for (; i + 1 < bytes.length; i += 2) {
    const x = (bytes[i] << 8) | bytes[i + 1];
    const e = Math.floor(x / 2025);
    const rem = x % 2025;
    const d = Math.floor(rem / 45);
    const c = rem % 45;
    out.push(BASE45_ALPHABET[c], BASE45_ALPHABET[d], BASE45_ALPHABET[e]);
  }
  if (i < bytes.length) {
    const x = bytes[i];
    const d = Math.floor(x / 45);
    const c = x % 45;
    out.push(BASE45_ALPHABET[c], BASE45_ALPHABET[d]);
  }
  return out.join('');
}

export function base45Decode(str: string): Uint8Array | null {
  const len = str.length;
  if (len === 0 || len % 3 === 1) return null;
  const outLen = Math.floor(len / 3) * 2 + (len % 3 === 2 ? 1 : 0);
  const out = new Uint8Array(outLen);
  let oi = 0;

  for (let i = 0; i < len; i += 3) {
    const cCode = str.charCodeAt(i);
    const dCode = str.charCodeAt(i + 1);
    if (cCode > 127 || dCode > 127) return null;
    const c = BASE45_LOOKUP[cCode];
    const d = BASE45_LOOKUP[dCode];
    if (c < 0 || d < 0) return null;

    if (i + 2 < len) {
      const eCode = str.charCodeAt(i + 2);
      if (eCode > 127) return null;
      const e = BASE45_LOOKUP[eCode];
      if (e < 0) return null;
      const val = c + d * 45 + e * 2025;
      if (val > 0xffff) return null;
      out[oi++] = (val >>> 8) & 0xff;
      out[oi++] = val & 0xff;
    } else {
      const val = c + d * 45;
      if (val > 0xff) return null;
      out[oi++] = val;
    }
  }
  return out;
}
