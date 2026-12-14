/**
 * Dedicated Optical Decoder Web Worker (OffscreenCanvas + ImageBitmap + local zxing-wasm + Cimbar RS-FEC).
 *
 * Upgraded capabilities:
 * - Simultaneous Dual-QR Decoding: decodes TWO side-by-side QR codes in every single camera frame
 *   via zxing-wasm (`maxNumberOfSymbols: 4`) + overlapping Left/Right split-half rescue pass for jsQR.
 * - Next-Gen Cimbar Decoding: runs 4-corner perspective homography + interleaved GF(256) Reed-Solomon FEC
 *   and reports live RS error-correction byte counts.
 */
import jsQR from 'jsqr';
import {prepareZXingModule, readBarcodes} from 'zxing-wasm/reader';
import {decodeCimbarFromImageData} from '../lib/cimbar';
import {
  base45Decode,
  LubyDecoder,
  type DecoderProgress,
  type OpticalMode,
  parseDroplet,
} from '../lib/fountain';

export type WorkerInboundMessage =
  | {type: 'INIT'}
  | {type: 'RESET'}
  | {type: 'GET_MISSING_BLOCKS'}
  | {
      type: 'DECODE_BITMAP';
      frameId: number;
      mode: OpticalMode;
      qrCount?: 2 | 4;
      bitmap: ImageBitmap;
      targetSize?: number;
    }
  | {
      type: 'DECODE_IMAGEDATA';
      frameId: number;
      mode: OpticalMode;
      qrCount?: 2 | 4;
      width: number;
      height: number;
      buffer: ArrayBuffer;
    };

export type WorkerOutboundMessage =
  | {
      type: 'READY';
      zxingWasmReady: boolean;
      offscreenCanvasSupported: boolean;
      wasmError?: string;
    }
  | {
      type: 'FRAME_RESULT';
      frameId: number;
      decodeMs: number;
      engine: 'zxing-wasm' | 'jsqr' | 'cimbar-rs' | 'none';
      detected: boolean;
      detectedCount: number;
      leftLocked: boolean;
      rightLocked: boolean;
      quadLocked: [boolean, boolean, boolean, boolean];
      acceptedCount: number;
      rsBytesCorrected: number;
      sessionReset: boolean;
      progress: DecoderProgress;
    }
  | {
      type: 'TRANSFER_COMPLETE';
      sessionId: number;
      mode: OpticalMode;
      compressedPayload: ArrayBuffer;
      progress: DecoderProgress;
    }
  | {
      type: 'MISSING_BLOCKS';
      sessionId: number;
      totalBlocks: number;
      missingIndices: number[];
    };

const fountainDecoder = new LubyDecoder();
let zxingReady = false;
let zxingInitAttempted = false;
let wasmInitError: string | undefined;

let offscreen: OffscreenCanvas | null = null;
let offscreenCtx: OffscreenCanvasRenderingContext2D | null = null;

async function initZXingWasm(): Promise<void> {
  if (zxingInitAttempted) return;
  zxingInitAttempted = true;
  try {
    await prepareZXingModule({
      overrides: {
        locateFile: (path: string) => {
          if (path.endsWith('.wasm')) {
            return '/libs/zxing_reader.wasm';
          }
          return `/libs/${path}`;
        },
      },
      fireImmediately: true,
    });
    zxingReady = true;
  } catch (err) {
    zxingReady = false;
    wasmInitError = err instanceof Error ? err.message : 'WASM unavailable';
  }
}

/**
 * Extracts ImageData from a zero-copy transferred ImageBitmap:
 * - In Dual-QR mode ('qr', qrCount=2): preserves widescreen aspect ratio so Left & Right QR codes stay intact.
 * - In Quad-QR mode ('qr', qrCount=4): center-crops the largest square (up to 1440x1440) for sharp 2x2 quadrants.
 * - In Cimbar mode ('cimbar'): center-crops the square optical stage for maximum per-cell sharpness.
 */
function getImageDataFromBitmap(
  bitmap: ImageBitmap,
  mode: OpticalMode,
  qrCount: 2 | 4 = 2,
  targetSize = 1024
): ImageData | null {
  if (typeof OffscreenCanvas === 'undefined') {
    return null;
  }

  let sx = 0;
  let sy = 0;
  let sw = bitmap.width;
  let sh = bitmap.height;
  let dstW: number;
  let dstH: number;

  if (mode === 'qr' && qrCount === 2) {
    // Preserve native 1080p widescreen framing (up to 1920px wide) without blurring downscale
    const maxW = Math.min(bitmap.width, Math.max(1920, targetSize));
    const scale = maxW / bitmap.width;
    dstW = Math.max(320, Math.round(bitmap.width * scale));
    dstH = Math.max(180, Math.round(bitmap.height * scale));
  } else {
    // Center square crop for 2x2 Quad-QR (up to 1600px) or Cimbar matrix (960px)
    const srcMin = Math.min(bitmap.width, bitmap.height);
    sx = Math.floor((bitmap.width - srcMin) / 2);
    sy = Math.floor((bitmap.height - srcMin) / 2);
    sw = srcMin;
    sh = srcMin;
    dstW = Math.min(srcMin, targetSize);
    dstH = dstW;
  }

  if (!offscreen || offscreen.width !== dstW || offscreen.height !== dstH) {
    offscreen = new OffscreenCanvas(dstW, dstH);
    offscreenCtx = offscreen.getContext('2d', {willReadFrequently: true});
  }
  if (!offscreenCtx) return null;

  offscreenCtx.imageSmoothingEnabled = dstW !== sw || dstH !== sh;
  if ('imageSmoothingQuality' in offscreenCtx) {
    offscreenCtx.imageSmoothingQuality = 'high';
  }
  offscreenCtx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dstW, dstH);
  return offscreenCtx.getImageData(0, 0, dstW, dstH);
}

/**
 * Fast 3x3 luminance unsharp-mask filter used only as a rescue pass on missed QR slots
 * to recover finder patterns and module edges from mild focus softness or screen moire.
 */
function sharpenGrayscaleSlice(src: ImageData): ImageData {
  const w = src.width;
  const h = src.height;
  const s = src.data;
  const lum = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = (s[p] * 77 + s[p + 1] * 150 + s[p + 2] * 29) >> 8;
  }

  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    const isEdgeY = y === 0 || y === h - 1;
    for (let x = 0; x < w; x++) {
      const idx = rowOff + x;
      let v: number;
      if (isEdgeY || x === 0 || x === w - 1) {
        v = lum[idx];
      } else {
        // 5*center - (up + down + left + right) boosts crisp dark/light module transitions
        v =
          lum[idx] * 5 -
          lum[idx - 1] -
          lum[idx + 1] -
          lum[idx - w] -
          lum[idx + w];
        if (v < 0) v = 0;
        else if (v > 255) v = 255;
      }
      const p = idx * 4;
      out[p] = v;
      out[p + 1] = v;
      out[p + 2] = v;
      out[p + 3] = 255;
    }
  }
  return new ImageData(out, w, h);
}

/**
 * Crops a 2D rectangular region [xStart, xEnd) x [yStart, yEnd) from ImageData without allocating a canvas.
 */
function sliceImageDataRegion(
  src: ImageData,
  xStart: number,
  yStart: number,
  xEnd: number,
  yEnd: number
): ImageData {
  const sx = Math.max(0, Math.min(src.width - 1, Math.floor(xStart)));
  const ex = Math.max(sx + 1, Math.min(src.width, Math.ceil(xEnd)));
  const sy = Math.max(0, Math.min(src.height - 1, Math.floor(yStart)));
  const ey = Math.max(sy + 1, Math.min(src.height, Math.ceil(yEnd)));
  const cropW = ex - sx;
  const cropH = ey - sy;
  const out = new Uint8ClampedArray(cropW * cropH * 4);
  const srcStride = src.width * 4;
  const dstStride = cropW * 4;

  for (let y = 0; y < cropH; y++) {
    const srcOff = (sy + y) * srcStride + sx * 4;
    out.set(src.data.subarray(srcOff, srcOff + dstStride), y * dstStride);
  }
  return new ImageData(out, cropW, cropH);
}

interface DecodedQRCandidate {
  packet: Uint8Array;
  slot: 0 | 1 | 2 | 3;
}

async function decodeSingleQRSliceWithJsQR(
  slice: ImageData,
  slot: 0 | 1 | 2 | 3
): Promise<DecodedQRCandidate | null> {
  try {
    const code = jsQR(slice.data, slice.width, slice.height, {
      inversionAttempts: 'dontInvert',
    });
    if (code) {
      if (code.data) {
        const decoded = base45Decode(code.data);
        if (decoded) return {packet: decoded, slot};
      }
      if (code.binaryData && code.binaryData.length > 0) {
        return {packet: new Uint8Array(code.binaryData), slot};
      }
    }
  } catch {
    // Not found in slice
  }
  return null;
}

/**
 * Simultaneous Multi-QR Decoder (Dual 2x1 OR Quad 2x2):
 * 1. Runs zxing-wasm multi-symbol scan (`tryHarder: true`, `tryRotate: true`) across the full frame.
 * 2. If any slot (0..1 for Dual, 0..3 for Quad) was missed, slices overlapped regions (0..54% / 46..100%)
 *    and rescues each missing slot with zxing-wasm, sharpened unsharp-mask retry, and jsQR fallback.
 */
async function decodeMultiQRImageData(
  imageData: ImageData,
  qrCount: 2 | 4
): Promise<{
  candidates: DecodedQRCandidate[];
  engine: 'zxing-wasm' | 'jsqr' | 'none';
}> {
  const candidates: DecodedQRCandidate[] = [];
  let engine: 'zxing-wasm' | 'jsqr' | 'none' = 'none';
  const midX = imageData.width * 0.5;
  const midY = imageData.height * 0.5;
  const slotFound: [boolean, boolean, boolean, boolean] = [
    false,
    false,
    false,
    false,
  ];

  const extractPacketFromZXing = (res: {
    text?: string;
    bytes?: Uint8Array;
  }): Uint8Array | null => {
    if (res.text) {
      const decoded = base45Decode(res.text);
      if (decoded) return decoded;
    }
    if (res.bytes && res.bytes.byteLength > 0) {
      return res.bytes;
    }
    return null;
  };

  // Pass 1: Native C++ multi-symbol scan via zxing-wasm with tryHarder + tryRotate
  if (zxingReady) {
    try {
      const results = await readBarcodes(imageData, {
        formats: ['QRCode'],
        tryHarder: true,
        tryRotate: true,
        tryInvert: false,
        maxNumberOfSymbols: qrCount === 4 ? 6 : 4,
        binarizer: 'LocalAverage',
      });
      for (const res of results) {
        const packet = extractPacketFromZXing(res);
        if (!packet) continue;
        let centerX = midX * 0.5;
        let centerY = midY * 0.5;
        if (res.position) {
          centerX =
            (res.position.topLeft.x +
              res.position.topRight.x +
              res.position.bottomLeft.x +
              res.position.bottomRight.x) *
            0.25;
          centerY =
            (res.position.topLeft.y +
              res.position.topRight.y +
              res.position.bottomLeft.y +
              res.position.bottomRight.y) *
            0.25;
        }
        const slot: 0 | 1 | 2 | 3 =
          qrCount === 4
            ? (((centerY >= midY ? 2 : 0) + (centerX >= midX ? 1 : 0)) as
                | 0
                | 1
                | 2
                | 3)
            : centerX < midX
              ? 0
              : 1;
        slotFound[slot] = true;
        candidates.push({packet, slot});
        engine = 'zxing-wasm';
      }
    } catch {
      // Fall through to region rescue pass
    }
  }

  // Pass 2: Overlapped region rescue for any missing slots (including unsharp-mask sharpen fallback)
  const w = imageData.width;
  const h = imageData.height;
  const xEndLeft = Math.floor(w * 0.55);
  const xStartRight = Math.floor(w * 0.45);
  const yEndTop = Math.floor(h * 0.55);
  const yStartBottom = Math.floor(h * 0.45);

  const regions: ReadonlyArray<{
    slot: 0 | 1 | 2 | 3;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  }> =
    qrCount === 4
      ? [
          {slot: 0, x0: 0, y0: 0, x1: xEndLeft, y1: yEndTop},
          {slot: 1, x0: xStartRight, y0: 0, x1: w, y1: yEndTop},
          {slot: 2, x0: 0, y0: yStartBottom, x1: xEndLeft, y1: h},
          {slot: 3, x0: xStartRight, y0: yStartBottom, x1: w, y1: h},
        ]
      : [
          {slot: 0, x0: 0, y0: 0, x1: xEndLeft, y1: h},
          {slot: 1, x0: xStartRight, y0: 0, x1: w, y1: h},
        ];

  for (const reg of regions) {
    if (slotFound[reg.slot]) continue;
    const slice = sliceImageDataRegion(
      imageData,
      reg.x0,
      reg.y0,
      reg.x1,
      reg.y1
    );
    let found: DecodedQRCandidate | null = null;

    if (zxingReady) {
      try {
        const res = await readBarcodes(slice, {
          formats: ['QRCode'],
          tryHarder: true,
          tryRotate: true,
          tryInvert: false,
          maxNumberOfSymbols: 1,
          binarizer: 'LocalAverage',
        });
        if (res.length > 0) {
          const pkt = extractPacketFromZXing(res[0]);
          if (pkt) {
            found = {packet: pkt, slot: reg.slot};
            engine = 'zxing-wasm';
          }
        }
      } catch {
        // ignore
      }
    }

    if (!found) {
      found = await decodeSingleQRSliceWithJsQR(slice, reg.slot);
      if (found && engine === 'none') engine = 'jsqr';
    }

    // Rescue Pass 3: Sharpen mild focus blur / screen moire and retry on missed slot
    if (!found) {
      const sharpSlice = sharpenGrayscaleSlice(slice);
      if (zxingReady) {
        try {
          const res = await readBarcodes(sharpSlice, {
            formats: ['QRCode'],
            tryHarder: true,
            tryRotate: true,
            tryInvert: false,
            maxNumberOfSymbols: 1,
            binarizer: 'LocalAverage',
          });
          if (res.length > 0) {
            const pkt = extractPacketFromZXing(res[0]);
            if (pkt) {
              found = {packet: pkt, slot: reg.slot};
              engine = 'zxing-wasm';
            }
          }
        } catch {
          // ignore
        }
      }
      if (!found) {
        found = await decodeSingleQRSliceWithJsQR(sharpSlice, reg.slot);
        if (found && engine === 'none') engine = 'jsqr';
      }
    }

    if (found) {
      slotFound[reg.slot] = true;
      candidates.push(found);
    }
  }

  return {candidates, engine};
}

async function processFrame(
  frameId: number,
  mode: OpticalMode,
  qrCount: 2 | 4,
  imageData: ImageData
): Promise<void> {
  const t0 = performance.now();
  let engine: 'zxing-wasm' | 'jsqr' | 'cimbar-rs' | 'none' = 'none';
  let detectedCount = 0;
  const quadLocked: [boolean, boolean, boolean, boolean] = [
    false,
    false,
    false,
    false,
  ];
  let acceptedCount = 0;
  let rsBytesCorrected = 0;
  let sessionReset = false;
  let justCompleted = false;

  if (mode === 'qr') {
    const res = await decodeMultiQRImageData(imageData, qrCount);
    engine = res.engine;

    for (const cand of res.candidates) {
      const droplet = parseDroplet(cand.packet);
      if (!droplet) continue;

      detectedCount++;
      quadLocked[cand.slot] = true;

      const wasComplete = fountainDecoder.getProgress().complete;
      const update = fountainDecoder.addDroplet(droplet);
      if (update.sessionReset) sessionReset = true;
      if (update.accepted) acceptedCount++;
      if (!wasComplete && update.progress.complete) {
        justCompleted = true;
      }
    }
  } else {
    const res = decodeCimbarFromImageData(imageData);
    if (res) {
      engine = 'cimbar-rs';
      rsBytesCorrected = res.rsBytesCorrected;
      const droplet = parseDroplet(res.packet);
      if (droplet) {
        detectedCount = 1;
        quadLocked[0] = true;
        quadLocked[1] = true;
        const wasComplete = fountainDecoder.getProgress().complete;
        const update = fountainDecoder.addDroplet(droplet);
        if (update.sessionReset) sessionReset = true;
        if (update.accepted) acceptedCount = 1;
        if (!wasComplete && update.progress.complete) {
          justCompleted = true;
        }
      }
    }
  }

  const progress = fountainDecoder.getProgress();
  const decodeMs = Math.round((performance.now() - t0) * 10) / 10;

  const resultMsg: WorkerOutboundMessage = {
    type: 'FRAME_RESULT',
    frameId,
    decodeMs,
    engine,
    detected: detectedCount > 0,
    detectedCount,
    leftLocked: quadLocked[0],
    rightLocked: quadLocked[1],
    quadLocked,
    acceptedCount,
    rsBytesCorrected,
    sessionReset,
    progress,
  };
  self.postMessage(resultMsg);

  if (justCompleted && progress.complete) {
    const assembled = fountainDecoder.assembleCompressedPayload();
    if (assembled) {
      const completeMsg: WorkerOutboundMessage = {
        type: 'TRANSFER_COMPLETE',
        sessionId: progress.sessionId,
        mode: progress.mode,
        compressedPayload: assembled.buffer as ArrayBuffer,
        progress,
      };
      const workerSelf = self as unknown as {
        postMessage: (message: unknown, transfer: Transferable[]) => void;
      };
      workerSelf.postMessage(completeMsg, [assembled.buffer as ArrayBuffer]);
    }
  }
}

self.onmessage = async (event: MessageEvent<WorkerInboundMessage>) => {
  const msg = event.data;

  if (msg.type === 'INIT') {
    await initZXingWasm();
    const readyMsg: WorkerOutboundMessage = {
      type: 'READY',
      zxingWasmReady: zxingReady,
      offscreenCanvasSupported: typeof OffscreenCanvas !== 'undefined',
      wasmError: wasmInitError,
    };
    self.postMessage(readyMsg);
    return;
  }

  if (msg.type === 'RESET') {
    fountainDecoder.reset();
    return;
  }

  if (msg.type === 'GET_MISSING_BLOCKS') {
    const progress = fountainDecoder.getProgress();
    const missingMsg: WorkerOutboundMessage = {
      type: 'MISSING_BLOCKS',
      sessionId: progress.sessionId,
      totalBlocks: progress.totalBlocks,
      missingIndices: fountainDecoder.getMissingBlockIndices(),
    };
    self.postMessage(missingMsg);
    return;
  }

  if (msg.type === 'DECODE_BITMAP') {
    const qrCount: 2 | 4 = msg.qrCount === 4 ? 4 : 2;
    try {
      const targetSize = msg.targetSize ?? (msg.mode === 'cimbar' ? 960 : 1440);
      const imageData = getImageDataFromBitmap(
        msg.bitmap,
        msg.mode,
        qrCount,
        targetSize
      );
      msg.bitmap.close();
      if (imageData) {
        await processFrame(msg.frameId, msg.mode, qrCount, imageData);
      } else {
        self.postMessage({
          type: 'FRAME_RESULT',
          frameId: msg.frameId,
          decodeMs: 0,
          engine: 'none',
          detected: false,
          detectedCount: 0,
          leftLocked: false,
          rightLocked: false,
          quadLocked: [false, false, false, false],
          acceptedCount: 0,
          rsBytesCorrected: 0,
          sessionReset: false,
          progress: fountainDecoder.getProgress(),
        } satisfies WorkerOutboundMessage);
      }
    } catch {
      try {
        msg.bitmap.close();
      } catch {
        // already closed
      }
      self.postMessage({
        type: 'FRAME_RESULT',
        frameId: msg.frameId,
        decodeMs: 0,
        engine: 'none',
        detected: false,
        detectedCount: 0,
        leftLocked: false,
        rightLocked: false,
        quadLocked: [false, false, false, false],
        acceptedCount: 0,
        rsBytesCorrected: 0,
        sessionReset: false,
        progress: fountainDecoder.getProgress(),
      } satisfies WorkerOutboundMessage);
    }
    return;
  }

  if (msg.type === 'DECODE_IMAGEDATA') {
    const qrCount: 2 | 4 = msg.qrCount === 4 ? 4 : 2;
    const clamped = new Uint8ClampedArray(msg.buffer);
    const imageData = new ImageData(clamped, msg.width, msg.height);
    await processFrame(msg.frameId, msg.mode, qrCount, imageData);
  }
};
