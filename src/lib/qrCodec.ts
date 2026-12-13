/**
 * Simultaneous Dual-QR Code Matrix Encoder & High-Contrast Widescreen Canvas Renderer.
 * Renders TWO independent fountain-coded ISO/IEC 18004 QR codes side-by-side per frame
 * (2x optical throughput), each with full quiet zones and Base45 Alphanumeric encoding.
 */
import QRCode from 'qrcode';
import {base45Encode, PACKET_OVERHEAD} from './fountain';

export type QRErrorCorrection = 'L' | 'M';

/**
 * Exact ISO/IEC 18004 Alphanumeric character capacities for QR Versions 10..40.
 */
const QR_ALNUM_CAPACITY_L: Record<number, number> = {
  10: 395, 11: 468, 12: 535, 13: 619, 14: 667, 15: 758, 16: 854, 17: 938,
  18: 1046, 19: 1153, 20: 1249, 21: 1352, 22: 1460, 23: 1588, 24: 1704,
  25: 1853, 26: 1990, 27: 2132, 28: 2223, 29: 2369, 30: 2520, 31: 2677,
  32: 2840, 33: 3009, 34: 3183, 35: 3351, 36: 3537, 37: 3729, 38: 3927,
  39: 4087, 40: 4296,
};

const QR_ALNUM_CAPACITY_M: Record<number, number> = {
  10: 311, 11: 366, 12: 419, 13: 483, 14: 528, 15: 600, 16: 656, 17: 734,
  18: 816, 19: 909, 20: 970, 21: 1035, 22: 1134, 23: 1248, 24: 1326,
  25: 1451, 26: 1542, 27: 1637, 28: 1732, 29: 1839, 30: 1994, 31: 2113,
  32: 2238, 33: 2369, 34: 2506, 35: 2632, 36: 2780, 37: 2894, 38: 3054,
  39: 3220, 40: 3391,
};

export function getQRBlockPayloadBytes(
  version: number,
  ecLevel: QRErrorCorrection
): number {
  const clamped = Math.max(10, Math.min(40, Math.round(version)));
  const alnumChars =
    ecLevel === 'M'
      ? QR_ALNUM_CAPACITY_M[clamped]
      : QR_ALNUM_CAPACITY_L[clamped];
  const maxRawPacketBytes = Math.floor(((alnumChars - 6) / 3) * 2);
  return Math.max(32, maxRawPacketBytes - PACKET_OVERHEAD);
}

export function getQRModuleCount(version: number): number {
  const clamped = Math.max(10, Math.min(40, Math.round(version)));
  return 17 + clamped * 4;
}

export interface QRRenderOptions {
  version: number;
  ecLevel: QRErrorCorrection;
  canvasBg: 'light' | 'dark';
  progressFraction: number;
}

export interface QRCanvasOptions {
  canvasBg: 'light' | 'dark';
  progressFraction: number;
}

export interface PrebuiltQRMatrix {
  size: number;
  data: Uint8Array;
}

/**
 * Builds and validates a QR module matrix from a fountain packet.
 * Returns null if the matrix fails to encode or validate so the sender can safely defer & retry it later.
 */
export function buildQRMatrix(
  packet: Uint8Array,
  version: number,
  ecLevel: QRErrorCorrection
): PrebuiltQRMatrix | null {
  try {
    const encoded = base45Encode(packet);
    if (!encoded) return null;
    const clampedVersion = Math.max(10, Math.min(40, Math.round(version)));

    let qr;
    try {
      qr = QRCode.create([{data: encoded, mode: 'alphanumeric'}], {
        version: clampedVersion,
        errorCorrectionLevel: ecLevel,
      });
    } catch {
      // Fallback: auto-select minimum fitting version if clampedVersion was tight
      qr = QRCode.create([{data: encoded, mode: 'alphanumeric'}], {
        errorCorrectionLevel: ecLevel,
      });
    }

    const size = qr?.modules?.size ?? 0;
    const rawData = qr?.modules?.data;
    if (size < 21 || !rawData || rawData.length !== size * size) {
      return null;
    }

    return {
      size,
      data: new Uint8Array(rawData),
    };
  } catch {
    return null;
  }
}

function drawPrebuiltQRIntoBox(
  ctx: CanvasRenderingContext2D,
  matrix: PrebuiltQRMatrix,
  boxX: number,
  boxY: number,
  boxSize: number
): void {
  const moduleCount = matrix.size;
  const data = matrix.data;

  const quietZoneModules = 4;
  const totalModules = moduleCount + quietZoneModules * 2;
  const modulePx = Math.max(1, Math.floor(boxSize / totalModules));
  const qrTotalPx = modulePx * totalModules;
  const offsetX = boxX + Math.floor((boxSize - qrTotalPx) / 2);
  const offsetY = boxY + Math.floor((boxSize - qrTotalPx) / 2);

  // Pure white quiet-zone card around this QR matrix
  const cardPad = Math.max(4, Math.floor(modulePx * 0.6));
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(
    offsetX - cardPad,
    offsetY - cardPad,
    qrTotalPx + cardPad * 2,
    qrTotalPx + cardPad * 2
  );

  // Crisp pixel-aligned black modules
  ctx.fillStyle = '#000000';
  const modStartX = offsetX + quietZoneModules * modulePx;
  const modStartY = offsetY + quietZoneModules * modulePx;

  for (let row = 0; row < moduleCount; row++) {
    const rowOffset = row * moduleCount;
    const y = modStartY + row * modulePx;
    for (let col = 0; col < moduleCount; col++) {
      if (data[rowOffset + col]) {
        ctx.fillRect(modStartX + col * modulePx, y, modulePx, modulePx);
      }
    }
  }
}

function drawQRIntoBox(
  ctx: CanvasRenderingContext2D,
  packet: Uint8Array,
  boxX: number,
  boxY: number,
  boxSize: number,
  version: number,
  ecLevel: QRErrorCorrection
): void {
  const matrix = buildQRMatrix(packet, version, ecLevel);
  if (!matrix) return;
  drawPrebuiltQRIntoBox(ctx, matrix, boxX, boxY, boxSize);
}

/**
 * Renders TWO preloaded, verified QR matrices side-by-side onto a widescreen canvas.
 */
export function renderDualQRMatricesToCanvas(
  canvas: HTMLCanvasElement,
  matrices: readonly [PrebuiltQRMatrix, PrebuiltQRMatrix],
  options: QRCanvasOptions
): void {
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const outerPad = Math.max(20, Math.floor(Math.min(w, h) * 0.045));
  const centerGap = Math.max(24, Math.floor(w * 0.025));

  ctx.fillStyle = options.canvasBg === 'dark' ? '#090b10' : '#ffffff';
  ctx.fillRect(0, 0, w, h);

  const availW = w - outerPad * 2 - centerGap;
  const availH = h - outerPad * 2;
  const slotSize = Math.min(Math.floor(availW / 2), availH);

  const totalPairW = slotSize * 2 + centerGap;
  const startX = Math.floor((w - totalPairW) / 2);
  const startY = Math.floor((h - slotSize) / 2);

  ctx.fillStyle =
    options.canvasBg === 'dark'
      ? 'rgba(148, 163, 184, 0.16)'
      : 'rgba(15, 23, 42, 0.08)';
  const dividerX = startX + slotSize + Math.floor(centerGap / 2);
  ctx.fillRect(dividerX, startY + 12, 2, slotSize - 24);

  drawPrebuiltQRIntoBox(ctx, matrices[0], startX, startY, slotSize);
  drawPrebuiltQRIntoBox(
    ctx,
    matrices[1],
    startX + slotSize + centerGap,
    startY,
    slotSize
  );

  drawPerimeterProgressRect(
    ctx,
    w,
    h,
    Math.max(8, Math.floor(outerPad * 0.36)),
    options.progressFraction,
    options.canvasBg
  );
}

/**
 * Renders FOUR preloaded, verified QR matrices in a 2x2 grid (TL, TR, BL, BR).
 */
export function renderQuadQRMatricesToCanvas(
  canvas: HTMLCanvasElement,
  matrices: readonly [
    PrebuiltQRMatrix,
    PrebuiltQRMatrix,
    PrebuiltQRMatrix,
    PrebuiltQRMatrix,
  ],
  options: QRCanvasOptions
): void {
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const minDim = Math.min(w, h);
  const outerPad = Math.max(22, Math.floor(minDim * 0.038));
  const gridGap = Math.max(22, Math.floor(minDim * 0.024));

  ctx.fillStyle = options.canvasBg === 'dark' ? '#090b10' : '#ffffff';
  ctx.fillRect(0, 0, w, h);

  const availW = w - outerPad * 2 - gridGap;
  const availH = h - outerPad * 2 - gridGap;
  const slotSize = Math.min(Math.floor(availW / 2), Math.floor(availH / 2));

  const totalGridSize = slotSize * 2 + gridGap;
  const startX = Math.floor((w - totalGridSize) / 2);
  const startY = Math.floor((h - totalGridSize) / 2);

  ctx.fillStyle =
    options.canvasBg === 'dark'
      ? 'rgba(148, 163, 184, 0.16)'
      : 'rgba(15, 23, 42, 0.08)';
  const midX = startX + slotSize + Math.floor(gridGap / 2);
  const midY = startY + slotSize + Math.floor(gridGap / 2);
  ctx.fillRect(midX, startY + 12, 2, totalGridSize - 24);
  ctx.fillRect(startX + 12, midY, totalGridSize - 24, 2);

  const positions: ReadonlyArray<readonly [number, number]> = [
    [startX, startY],
    [startX + slotSize + gridGap, startY],
    [startX, startY + slotSize + gridGap],
    [startX + slotSize + gridGap, startY + slotSize + gridGap],
  ];

  for (let i = 0; i < 4; i++) {
    const [bx, by] = positions[i];
    drawPrebuiltQRIntoBox(ctx, matrices[i], bx, by, slotSize);
  }

  drawPerimeterProgressRect(
    ctx,
    w,
    h,
    Math.max(8, Math.floor(outerPad * 0.36)),
    options.progressFraction,
    options.canvasBg
  );
}

/**
 * Renders TWO independent fountain-coded QR droplets side-by-side onto a widescreen canvas
 * (e.g. 1600x840) for simultaneous 2-QR scanning at 2x throughput.
 */
export function renderDualQRDropletsToCanvas(
  canvas: HTMLCanvasElement,
  packetLeft: Uint8Array,
  packetRight: Uint8Array,
  options: QRRenderOptions
): void {
  const left = buildQRMatrix(packetLeft, options.version, options.ecLevel);
  const right = buildQRMatrix(packetRight, options.version, options.ecLevel);
  if (!left || !right) return;
  renderDualQRMatricesToCanvas(canvas, [left, right], {
    canvasBg: options.canvasBg,
    progressFraction: options.progressFraction,
  });
}

/**
 * Renders FOUR independent fountain-coded QR droplets in a 2x2 grid (TL, TR, BL, BR)
 * onto a square high-resolution canvas (e.g. 1440x1440) for simultaneous 4-QR scanning.
 */
export function renderQuadQRDropletsToCanvas(
  canvas: HTMLCanvasElement,
  packets: readonly [Uint8Array, Uint8Array, Uint8Array, Uint8Array],
  options: QRRenderOptions
): void {
  const m0 = buildQRMatrix(packets[0], options.version, options.ecLevel);
  const m1 = buildQRMatrix(packets[1], options.version, options.ecLevel);
  const m2 = buildQRMatrix(packets[2], options.version, options.ecLevel);
  const m3 = buildQRMatrix(packets[3], options.version, options.ecLevel);
  if (!m0 || !m1 || !m2 || !m3) return;
  renderQuadQRMatricesToCanvas(canvas, [m0, m1, m2, m3], {
    canvasBg: options.canvasBg,
    progressFraction: options.progressFraction,
  });
}

/**
 * Single QR convenience helper (kept for compatibility).
 */
export function renderQRDropletToCanvas(
  canvas: HTMLCanvasElement,
  packet: Uint8Array,
  options: QRRenderOptions
): void {
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx) return;

  const w = canvas.width;
  const h = canvas.height;
  const size = Math.min(w, h);
  const outerPad = Math.max(18, Math.floor(size * 0.036));

  ctx.fillStyle = options.canvasBg === 'dark' ? '#090b10' : '#ffffff';
  ctx.fillRect(0, 0, w, h);

  const boxSize = size - outerPad * 2;
  drawQRIntoBox(
    ctx,
    packet,
    Math.floor((w - boxSize) / 2),
    Math.floor((h - boxSize) / 2),
    boxSize,
    options.version,
    options.ecLevel
  );

  drawPerimeterProgressRect(
    ctx,
    w,
    h,
    Math.max(6, Math.floor(outerPad * 0.38)),
    options.progressFraction,
    options.canvasBg
  );
}

/**
 * Draws a crisp, non-interfering progress trace around the extreme outer rectangular perimeter.
 */
export function drawPerimeterProgressRect(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  inset: number,
  fraction: number,
  canvasBg: 'light' | 'dark'
): void {
  const clamped = Math.max(0, Math.min(1, fraction));
  const rectW = width - inset * 2;
  const rectH = height - inset * 2;
  const perimeter = (rectW + rectH) * 2;

  ctx.save();
  ctx.lineWidth = Math.max(3, Math.round(Math.min(width, height) * 0.0045));
  ctx.lineCap = 'butt';

  ctx.strokeStyle =
    canvasBg === 'dark' ? 'rgba(148, 163, 184, 0.18)' : 'rgba(15, 23, 42, 0.08)';
  ctx.strokeRect(inset, inset, rectW, rectH);

  if (clamped > 0) {
    let remaining = perimeter * clamped;
    ctx.strokeStyle = '#0284c7';
    ctx.beginPath();
    ctx.moveTo(inset, inset);

    const topLen = Math.min(remaining, rectW);
    ctx.lineTo(inset + topLen, inset);
    remaining -= topLen;

    if (remaining > 0) {
      const rightLen = Math.min(remaining, rectH);
      ctx.lineTo(inset + rectW, inset + rightLen);
      remaining -= rightLen;
    }

    if (remaining > 0) {
      const bottomLen = Math.min(remaining, rectW);
      ctx.lineTo(inset + rectW - bottomLen, inset + rectH);
      remaining -= bottomLen;
    }

    if (remaining > 0) {
      const leftLen = Math.min(remaining, rectH);
      ctx.lineTo(inset, inset + rectH - leftLen);
    }

    ctx.stroke();
  }
  ctx.restore();
}

export function drawPerimeterProgress(
  ctx: CanvasRenderingContext2D,
  size: number,
  inset: number,
  fraction: number,
  canvasBg: 'light' | 'dark'
): void {
  drawPerimeterProgressRect(ctx, size, size, inset, fraction, canvasBg);
}

/**
 * Renders a compact Base45 Return-Channel Missing-Block Feedback QR onto a pure white canvas
 * with auto-selected minimum QR version, M->L fallback, and crisp non-overflowing pixel alignment.
 */
export function renderFeedbackQRToCanvas(
  canvas: HTMLCanvasElement,
  base45Feedback: string
): boolean {
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx || !base45Feedback) return false;

  let qr;
  try {
    qr = QRCode.create([{data: base45Feedback, mode: 'alphanumeric'}], {
      errorCorrectionLevel: 'M',
    });
  } catch {
    try {
      qr = QRCode.create([{data: base45Feedback, mode: 'alphanumeric'}], {
        errorCorrectionLevel: 'L',
      });
    } catch {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return false;
    }
  }

  const modules = qr.modules;
  const moduleCount = modules.size;
  const data = modules.data;

  const size = Math.min(canvas.width, canvas.height);
  const quietZone = 4;
  const totalModules = moduleCount + quietZone * 2;
  const modulePx = Math.max(1, Math.floor(size / totalModules));
  const qrTotalPx = modulePx * totalModules;
  const offsetX = Math.floor((canvas.width - qrTotalPx) / 2);
  const offsetY = Math.floor((canvas.height - qrTotalPx) / 2);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = '#000000';
  const startX = offsetX + quietZone * modulePx;
  const startY = offsetY + quietZone * modulePx;

  for (let row = 0; row < moduleCount; row++) {
    const rowOff = row * moduleCount;
    const y = startY + row * modulePx;
    for (let col = 0; col < moduleCount; col++) {
      if (data[rowOff + col]) {
        ctx.fillRect(startX + col * modulePx, y, modulePx, modulePx);
      }
    }
  }
  return true;
}

