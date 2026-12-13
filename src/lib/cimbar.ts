/**
 * Next-Generation Cimbar (Color Icon Matrix Barcode) Optical Codec.
 *
 * Key Upgrades:
 * - Interleaved GF(256) Reed-Solomon Forward Error Correction (RS-FEC) inside every frame:
 *   repairs dozens of misread color/glyph cells caused by screen glare, moiré, or slight lens blur.
 * - 4 distinct chromatic registration bullseyes (TL=Cyan, TR=Magenta, BL=Yellow, BR=Emerald)
 *   enabling true 4-point projective homography rectification under arbitrary iPad perspective tilt.
 * - Dual-edge 8-color white-balance calibration strips + corner white/black illumination normalization.
 * - Subtle dark anti-bleed cell hairlines preventing chromatic cross-talk between adjacent colors.
 * - Weighted perceptual RGB/chromaticity classifier + adaptive per-cell local contrast glyph matching.
 */
import {PACKET_OVERHEAD} from './fountain';
import {drawPerimeterProgress} from './qrCodec';
import {
  getInterleavedRSByteSize,
  rsInterleavedDecode,
  rsInterleavedEncode,
} from './reedSolomon';

export type CimbarGridSize = 32 | 48 | 64 | 80 | 96;
export type CimbarECLevel = 'L' | 'M';

export const CIMBAR_GRID_SIZES: CimbarGridSize[] = [32, 48, 64, 80, 96];

// 8 maximally separated perceptual display colors (3 bits/cell)
export const CIMBAR_PALETTE: ReadonlyArray<readonly [number, number, number]> = [
  [16, 20, 32],    // 0: Deep Obsidian
  [250, 250, 252], // 1: Pure White
  [239, 58, 58],   // 2: Signal Red
  [26, 201, 90],   // 3: Emerald Green
  [45, 118, 246],  // 4: Cobalt Blue
  [6, 188, 218],   // 5: Optical Cyan
  [222, 62, 242],  // 6: Vivid Magenta
  [252, 206, 18],  // 7: Amber Yellow
];

const PALETTE_CSS = CIMBAR_PALETTE.map(([r, g, b]) => `rgb(${r},${g},${b})`);

// Contrasting inner micro-glyph ink (true = dark ink, false = white ink)
const GLYPH_CONTRAST_DARK: ReadonlyArray<boolean> = [
  false, // 0 obsidian -> white glyph
  true,  // 1 white -> dark glyph
  false, // 2 red -> white glyph
  true,  // 3 green -> dark glyph
  false, // 4 blue -> white glyph
  true,  // 5 cyan -> dark glyph
  false, // 6 magenta -> white glyph
  true,  // 7 yellow -> dark glyph
];

/**
 * 8 maximally separated 4x4 micro-glyph templates.
 * Every template keeps >= 75% (12/16) base color pixels for rock-solid base-color voting.
 * In EC 'M' mode, only the first 4 ultra-distinct glyphs (0..3) are used.
 */
const GLYPH_TEMPLATES_4X4: ReadonlyArray<ReadonlyArray<number>> = [
  // 0: Solid cell (0 ink)
  [
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
  ],
  // 1: Center 2x2 dot (4 ink)
  [
    0, 0, 0, 0,
    0, 1, 1, 0,
    0, 1, 1, 0,
    0, 0, 0, 0,
  ],
  // 2: Vertical left-center bar (4 ink)
  [
    0, 1, 0, 0,
    0, 1, 0, 0,
    0, 1, 0, 0,
    0, 1, 0, 0,
  ],
  // 3: Horizontal upper-center bar (4 ink)
  [
    0, 0, 0, 0,
    1, 1, 1, 1,
    0, 0, 0, 0,
    0, 0, 0, 0,
  ],
  // 4: Main diagonal \ (4 ink)
  [
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ],
  // 5: Anti-diagonal / (4 ink)
  [
    0, 0, 0, 1,
    0, 0, 1, 0,
    0, 1, 0, 0,
    1, 0, 0, 0,
  ],
  // 6: Top-left 2x2 corner (4 ink)
  [
    1, 1, 0, 0,
    1, 1, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
  ],
  // 7: Bottom-right 2x2 corner (4 ink)
  [
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 1, 1,
    0, 0, 1, 1,
  ],
];

const FINDER_SIZE = 4; // 4x4 cells per corner bullseye
const RS_MAX_DATA_PER_BLOCK = 144;

export function getCimbarRSParityBytes(ecLevel: CimbarECLevel): number {
  // Level L: 18 parity bytes/block (repairs up to 9 corrupted bytes per interleaved block)
  // Level M: 32 parity bytes/block (repairs up to 16 corrupted bytes per interleaved block)
  return ecLevel === 'M' ? 32 : 18;
}

function isReservedCell(row: number, col: number, gridSize: number): boolean {
  const inTop = row < FINDER_SIZE;
  const inBottom = row >= gridSize - FINDER_SIZE;
  const inLeft = col < FINDER_SIZE;
  const inRight = col >= gridSize - FINDER_SIZE;
  if ((inTop || inBottom) && (inLeft || inRight)) return true;

  // Row 0 & Row (gridSize-1): cols 4..11 = 8 color calibration swatches, cols 12..19 = header sync
  if (
    (row === 0 || row === gridSize - 1) &&
    col >= FINDER_SIZE &&
    col < FINDER_SIZE + 16
  ) {
    return true;
  }

  // Side illumination calibration anchors on col 0 and col (gridSize-1), rows 4..5 (black/white reference)
  if (
    (col === 0 || col === gridSize - 1) &&
    (row === FINDER_SIZE || row === FINDER_SIZE + 1)
  ) {
    return true;
  }

  return false;
}

export function getCimbarDataCellCount(gridSize: CimbarGridSize): number {
  let count = 0;
  for (let r = 0; r < gridSize; r++) {
    for (let c = 0; c < gridSize; c++) {
      if (!isReservedCell(r, c, gridSize)) count++;
    }
  }
  return count;
}

export function getCimbarBitsPerCell(ecLevel: CimbarECLevel): number {
  return ecLevel === 'L' ? 6 : 5;
}

export function getCimbarRawByteCapacity(
  gridSize: CimbarGridSize,
  ecLevel: CimbarECLevel
): number {
  const cells = getCimbarDataCellCount(gridSize);
  const bitsPerCell = getCimbarBitsPerCell(ecLevel);
  return Math.floor((cells * bitsPerCell) / 8);
}

/**
 * Returns usable fountain droplet payload size (after subtracting RS-FEC parity, 6-byte RS frame header,
 * and Luby Transform packet header+CRC overhead).
 */
export function getCimbarBlockPayloadBytes(
  gridSize: CimbarGridSize,
  ecLevel: CimbarECLevel
): number {
  const rawCap = getCimbarRawByteCapacity(gridSize, ecLevel);
  const parity = getCimbarRSParityBytes(ecLevel);
  // Reserve 6 bytes for triplicated 2-byte exact packet length header
  const fecBudget = rawCap - 6;

  // Binary search maximum payload length whose interleaved RS-encoded size fits inside fecBudget
  let lo = 64;
  let hi = Math.max(64, fecBudget - parity);
  let best = 64;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const encodedSize = getInterleavedRSByteSize(
      mid,
      parity,
      RS_MAX_DATA_PER_BLOCK
    );
    if (encodedSize <= fecBudget) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(32, best - PACKET_OVERHEAD);
}

/**
 * Encodes a binary fountain droplet packet with interleaved Reed-Solomon FEC into a Cimbar frame.
 */
export function renderCimbarDropletToCanvas(
  canvas: HTMLCanvasElement,
  packet: Uint8Array,
  options: {
    gridSize: CimbarGridSize;
    ecLevel: CimbarECLevel;
    canvasBg: 'light' | 'dark';
    progressFraction: number;
  }
): void {
  const ctx = canvas.getContext('2d', {alpha: false});
  if (!ctx) return;

  const {gridSize, ecLevel, canvasBg, progressFraction} = options;
  const bitsPerCell = getCimbarBitsPerCell(ecLevel);
  const parityPerBlock = getCimbarRSParityBytes(ecLevel);

  const w = canvas.width;
  const h = canvas.height;
  const size = Math.min(w, h);
  const outerPad = Math.max(22, Math.floor(size * 0.04));
  const innerSize = size - outerPad * 2;
  const cellPx = Math.max(4, Math.floor(innerSize / gridSize));
  const matrixPx = cellPx * gridSize;
  const startX = Math.floor((w - matrixPx) / 2);
  const startY = Math.floor((h - matrixPx) / 2);

  // Outer studio backdrop
  ctx.fillStyle = canvasBg === 'dark' ? '#090b10' : '#ffffff';
  ctx.fillRect(0, 0, w, h);

  // Crisp high-contrast framing margin directly around the Cimbar matrix
  const framePad = Math.max(4, Math.floor(cellPx * 0.45));
  ctx.fillStyle = canvasBg === 'dark' ? '#000000' : '#0f172a';
  ctx.fillRect(
    startX - framePad,
    startY - framePad,
    matrixPx + framePad * 2,
    matrixPx + framePad * 2
  );

  // Apply interleaved Reed-Solomon FEC to the droplet packet
  const rsEncoded = rsInterleavedEncode(
    packet,
    parityPerBlock,
    RS_MAX_DATA_PER_BLOCK
  );

  // Prefix with triplicated 2-byte exact packet length (majority-voted on decode for glitch immunity!)
  const framed = new Uint8Array(6 + rsEncoded.byteLength);
  const hiLen = (packet.byteLength >>> 8) & 0xff;
  const loLen = packet.byteLength & 0xff;
  framed[0] = hiLen;
  framed[1] = loLen;
  framed[2] = hiLen;
  framed[3] = loLen;
  framed[4] = hiLen;
  framed[5] = loLen;
  framed.set(rsEncoded, 6);

  // 1. Draw the 4 Chromatic Corner Registration Bullseyes
  drawFinderTarget(ctx, startX, startY, cellPx, 'tl');
  drawFinderTarget(
    ctx,
    startX + (gridSize - FINDER_SIZE) * cellPx,
    startY,
    cellPx,
    'tr'
  );
  drawFinderTarget(
    ctx,
    startX,
    startY + (gridSize - FINDER_SIZE) * cellPx,
    cellPx,
    'bl'
  );
  drawFinderTarget(
    ctx,
    startX + (gridSize - FINDER_SIZE) * cellPx,
    startY + (gridSize - FINDER_SIZE) * cellPx,
    cellPx,
    'br'
  );

  // 2. Draw 8-color White-Balance Calibration Strips & Redundant Sync Header (top & bottom rows)
  const gridIdx = Math.max(0, CIMBAR_GRID_SIZES.indexOf(gridSize));
  const ecColor = ecLevel === 'M' ? 5 : 2; // Cyan=M, Red=L
  const headerColors = [
    gridIdx & 7,
    ecColor,
    (gridIdx ^ 7) & 7,
    ecColor,
    gridIdx & 7,
    ecColor,
    (gridIdx ^ 3) & 7,
    1,
  ];

  for (const row of [0, gridSize - 1]) {
    const y = startY + row * cellPx;
    for (let i = 0; i < 8; i++) {
      const x = startX + (FINDER_SIZE + i) * cellPx;
      ctx.fillStyle = PALETTE_CSS[i];
      ctx.fillRect(x, y, cellPx, cellPx);
    }
    for (let i = 0; i < 8; i++) {
      const x = startX + (FINDER_SIZE + 8 + i) * cellPx;
      ctx.fillStyle = PALETTE_CSS[headerColors[i]];
      ctx.fillRect(x, y, cellPx, cellPx);
    }
  }

  // Side black/white illumination reference anchors
  for (const col of [0, gridSize - 1]) {
    const x = startX + col * cellPx;
    ctx.fillStyle = PALETTE_CSS[0];
    ctx.fillRect(x, startY + FINDER_SIZE * cellPx, cellPx, cellPx);
    ctx.fillStyle = PALETTE_CSS[1];
    ctx.fillRect(x, startY + (FINDER_SIZE + 1) * cellPx, cellPx, cellPx);
  }

  // 3. Stream FEC-protected bits into data cells with subtle anti-bleed separator
  let bitPos = 0;
  const totalBits = framed.byteLength * 8;
  const glyphBits = bitsPerCell - 3;

  const readBits = (count: number): number => {
    let val = 0;
    for (let b = 0; b < count; b++) {
      const byteIdx = bitPos >>> 3;
      const bitIdx = 7 - (bitPos & 7);
      const bit = bitPos < totalBits ? (framed[byteIdx] >>> bitIdx) & 1 : 0;
      val = (val << 1) | bit;
      bitPos++;
    }
    return val;
  };

  // Fill matrix interior with dark neutral anti-bleed grid backdrop
  const sep = cellPx >= 10 ? 1 : 0;
  const drawCellPx = cellPx - sep;
  const subPx = drawCellPx / 4;

  for (let r = 0; r < gridSize; r++) {
    const y = startY + r * cellPx;
    for (let c = 0; c < gridSize; c++) {
      if (isReservedCell(r, c, gridSize)) continue;
      const x = startX + c * cellPx;

      const colorIdx = readBits(3);
      const glyphIdx = readBits(glyphBits);

      if (sep > 0) {
        ctx.fillStyle = '#090b10';
        ctx.fillRect(x, y, cellPx, cellPx);
      }

      // Base color cell
      ctx.fillStyle = PALETTE_CSS[colorIdx];
      ctx.fillRect(x, y, drawCellPx, drawCellPx);

      // Contrasting micro-glyph notch
      if (glyphIdx > 0) {
        const template = GLYPH_TEMPLATES_4X4[glyphIdx];
        ctx.fillStyle = GLYPH_CONTRAST_DARK[colorIdx] ? '#0b0f19' : '#ffffff';
        for (let gy = 0; gy < 4; gy++) {
          for (let gx = 0; gx < 4; gx++) {
            if (template[gy * 4 + gx]) {
              ctx.fillRect(
                x + gx * subPx,
                y + gy * subPx,
                Math.ceil(subPx),
                Math.ceil(subPx)
              );
            }
          }
        }
      }
    }
  }

  // Subtle perimeter progress trace strictly outside the matrix
  drawPerimeterProgress(
    ctx,
    size,
    Math.max(6, Math.floor(outerPad * 0.36)),
    progressFraction,
    canvasBg
  );
}

function drawFinderTarget(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  cellPx: number,
  corner: 'tl' | 'tr' | 'bl' | 'br'
): void {
  const s = FINDER_SIZE * cellPx;
  const inverted = corner === 'br';

  // Outer 4x4 ring
  ctx.fillStyle = inverted ? '#000000' : '#ffffff';
  ctx.fillRect(x, y, s, s);

  // Middle high-contrast ring
  const m = Math.round(cellPx * 0.65);
  ctx.fillStyle = inverted ? '#ffffff' : '#000000';
  ctx.fillRect(x + m, y + m, s - m * 2, s - m * 2);

  // Distinct chromatic center core for instant 4-corner homography lock
  const inner = Math.round(cellPx * 1.25);
  if (corner === 'tl') {
    ctx.fillStyle = PALETTE_CSS[5]; // Optical Cyan
  } else if (corner === 'tr') {
    ctx.fillStyle = PALETTE_CSS[6]; // Vivid Magenta
  } else if (corner === 'bl') {
    ctx.fillStyle = PALETTE_CSS[7]; // Amber Yellow
  } else {
    ctx.fillStyle = PALETTE_CSS[3]; // Emerald Green
  }
  ctx.fillRect(x + inner, y + inner, s - inner * 2, s - inner * 2);
}

// ============================================================================
// Upgraded Perspective-Rectifying + RS-FEC Cimbar Decoder (Worker-Safe)
// ============================================================================

interface Point2D {
  x: number;
  y: number;
}

export interface CimbarDecodeResult {
  packet: Uint8Array;
  gridSize: CimbarGridSize;
  ecLevel: CimbarECLevel;
  rsBytesCorrected: number;
}

/**
 * Computes 3x3 projective homography mapping unit square [0,1]^2 -> quad (tl, tr, br, bl).
 */
function computeUnitToQuadHomography(
  tl: Point2D,
  tr: Point2D,
  br: Point2D,
  bl: Point2D
): Float64Array {
  const dx1 = tr.x - br.x;
  const dx2 = bl.x - br.x;
  const dx3 = tl.x - tr.x + br.x - bl.x;
  const dy1 = tr.y - br.y;
  const dy2 = bl.y - br.y;
  const dy3 = tl.y - tr.y + br.y - bl.y;

  const denom = dx1 * dy2 - dx2 * dy1 || 1e-9;
  const g = (dx3 * dy2 - dx2 * dy3) / denom;
  const h = (dx1 * dy3 - dx3 * dy1) / denom;
  const a = tr.x - tl.x + g * tr.x;
  const b = bl.x - tl.x + h * bl.x;
  const c = tl.x;
  const d = tr.y - tl.y + g * tr.y;
  const e = bl.y - tl.y + h * bl.y;
  const f = tl.y;

  return new Float64Array([a, b, c, d, e, f, g, h, 1]);
}

function projectPoint(H: Float64Array, u: number, v: number): [number, number] {
  const w = H[6] * u + H[7] * v + H[8];
  return [
    (H[0] * u + H[1] * v + H[2]) / w,
    (H[3] * u + H[4] * v + H[5]) / w,
  ];
}

/**
 * 3-point center-weighted noise-suppressed RGB sampler (reduces camera sensor grain & LCD subpixel moiré).
 */
function sampleRGBFiltered(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number
): [number, number, number] {
  const xi = Math.max(1, Math.min(width - 2, Math.round(x)));
  const yi = Math.max(1, Math.min(height - 2, Math.round(y)));

  const cIdx = (yi * width + xi) * 4;
  const lIdx = cIdx - 4;
  const rIdx = cIdx + 4;
  const uIdx = cIdx - width * 4;
  const dIdx = cIdx + width * 4;

  // Weighted cross kernel (center weight 4, 4-neighbors weight 1 each -> /8)
  const r =
    (rgba[cIdx] * 4 + rgba[lIdx] + rgba[rIdx] + rgba[uIdx] + rgba[dIdx]) * 0.125;
  const g =
    (rgba[cIdx + 1] * 4 +
      rgba[lIdx + 1] +
      rgba[rIdx + 1] +
      rgba[uIdx + 1] +
      rgba[dIdx + 1]) *
    0.125;
  const b =
    (rgba[cIdx + 2] * 4 +
      rgba[lIdx + 2] +
      rgba[rIdx + 2] +
      rgba[uIdx + 2] +
      rgba[dIdx + 2]) *
    0.125;

  return [r, g, b];
}

/**
 * Perceptual chromaticity-weighted color distance (resistant to camera exposure & luminance drift).
 */
function perceptualColorDistSq(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number
): number {
  const rMean = (r1 + r2) * 0.5;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  const wR = 2 + rMean / 256;
  const wG = 4;
  const wB = 2 + (255 - rMean) / 256;

  // Add mild chromaticity difference weighting to prevent Hue swaps under exposure changes
  const lum1 = r1 + g1 + b1 + 24;
  const lum2 = r2 + g2 + b2 + 24;
  const dcr = r1 / lum1 - r2 / lum2;
  const dcg = g1 / lum1 - g2 / lum2;
  const dcb = b1 / lum1 - b2 / lum2;
  const chromaPenalty = (dcr * dcr + dcg * dcg + dcb * dcb) * 48000;

  return wR * dr * dr + wG * dg * dg + wB * db * db + chromaPenalty;
}

/**
 * Locates the 4 distinct chromatic finder bullseyes (TL=Cyan, TR=Magenta, BL=Yellow, BR=Emerald)
 * across the 4 quadrants to build an exact perspective-rectified quad even under tilted camera views.
 */
function locateFourCornerBullseyes(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): {tl: Point2D; tr: Point2D; br: Point2D; bl: Point2D} | null {
  const step = Math.max(1, Math.floor(Math.min(width, height) / 360));
  const halfX = Math.floor(width / 2);
  const halfY = Math.floor(height / 2);
  const padX = Math.floor(width * 0.02);
  const padY = Math.floor(height * 0.02);

  const findColorCluster = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    predicate: (r: number, g: number, b: number) => boolean
  ): Point2D | null => {
    // Track tightest high-density cluster near outer corner of quadrant
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    // Focus on outer 65% of quadrant where the registration corner sits
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const idx = (y * width + x) * 4;
        if (predicate(rgba[idx], rgba[idx + 1], rgba[idx + 2])) {
          sumX += x;
          sumY += y;
          count++;
        }
      }
    }
    if (count < 4) return null;
    // Refine centroid around initial mean to discard scattered data cells of the same hue
    const cx = sumX / count;
    const cy = sumY / count;
    const radius = Math.min(width, height) * 0.09;
    const rSq = radius * radius;
    let refX = 0;
    let refY = 0;
    let refCount = 0;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy > rSq) continue;
        const idx = (y * width + x) * 4;
        if (predicate(rgba[idx], rgba[idx + 1], rgba[idx + 2])) {
          refX += x;
          refY += y;
          refCount++;
        }
      }
    }
    if (refCount < 3) return {x: cx, y: cy};
    return {x: refX / refCount, y: refY / refCount};
  };

  // Search each corner region for its calibrated chromatic core surrounded by ring contrast
  const cornerW = Math.floor(halfX * 0.55);
  const cornerH = Math.floor(halfY * 0.55);

  const isCyan = (r: number, g: number, b: number) =>
    g > 135 && b > 155 && r < 95 && g - r > 70 && b - r > 80;
  const isMagenta = (r: number, g: number, b: number) =>
    r > 155 && b > 165 && g < 115 && r - g > 65 && b - g > 70;
  const isYellow = (r: number, g: number, b: number) =>
    r > 175 && g > 150 && b < 95 && r - b > 95 && g - b > 75;
  const isEmerald = (r: number, g: number, b: number) =>
    g > 140 && r < 95 && b < 135 && g - r > 65 && g - b > 40;

  const tlCenter = findColorCluster(padX, padY, padX + cornerW, padY + cornerH, isCyan);
  const trCenter = findColorCluster(
    width - padX - cornerW,
    padY,
    width - padX,
    padY + cornerH,
    isMagenta
  );
  const blCenter = findColorCluster(
    padX,
    height - padY - cornerH,
    padX + cornerW,
    height - padY,
    isYellow
  );
  const brCenter = findColorCluster(
    width - padX - cornerW,
    height - padY - cornerH,
    width - padX,
    height - padY,
    isEmerald
  );

  if (!tlCenter || !trCenter || !blCenter || !brCenter) {
    return null;
  }

  // Sanity geometry check: top width and bottom width must be positive and non-degenerate
  if (trCenter.x - tlCenter.x < 60 || blCenter.y - tlCenter.y < 60) {
    return null;
  }

  return {tl: tlCenter, tr: trCenter, br: brCenter, bl: blCenter};
}

/**
 * Decodes a Cimbar optical matrix frame from ImageData with automatic perspective rectification,
 * 8-color white-balance calibration, and interleaved Reed-Solomon error correction.
 */
export function decodeCimbarFromImageData(
  imageData: ImageData
): CimbarDecodeResult | null {
  const {data: rgba, width, height} = imageData;
  const minSide = Math.min(width, height);

  // Strategy 1: Exact centered sender geometry candidates (zero overhead on aligned frames)
  const outerPad = Math.max(22, Math.floor(minSide * 0.04));
  const innerSize = minSide - outerPad * 2;
  for (const gs of CIMBAR_GRID_SIZES) {
    const cellPx = Math.max(4, Math.floor(innerSize / gs));
    const matrixPx = cellPx * gs;
    const sx = Math.floor((width - matrixPx) / 2);
    const sy = Math.floor((height - matrixPx) / 2);
    const H = computeUnitToQuadHomography(
      {x: sx, y: sy},
      {x: sx + matrixPx, y: sy},
      {x: sx + matrixPx, y: sy + matrixPx},
      {x: sx, y: sy + matrixPx}
    );
    const decoded = tryDecodeGridWithHomography(rgba, width, height, H, gs);
    if (decoded) return decoded;
  }

  // Strategy 2: True 4-corner chromatic bullseye homography for tilted/zoomed iPad camera frames!
  // Bullseye centers sit at fractional coordinates (2/G, 2/G), ((G-2)/G, 2/G), etc.
  const bullseyes = locateFourCornerBullseyes(rgba, width, height);
  if (bullseyes) {
    const Hinner = computeUnitToQuadHomography(
      bullseyes.tl,
      bullseyes.tr,
      bullseyes.br,
      bullseyes.bl
    );

    for (const gs of CIMBAR_GRID_SIZES) {
      // Extrapolate the 4 outer corners of the full matrix from the 4 bullseye centers
      // Inner bullseye square spans [2/gs .. (gs-2)/gs], so outer corners sit at u,v = -2/(gs-4) and 1 + 2/(gs-4)
      const ext = 2 / (gs - FINDER_SIZE);
      const [tlX, tlY] = projectPoint(Hinner, -ext, -ext);
      const [trX, trY] = projectPoint(Hinner, 1 + ext, -ext);
      const [brX, brY] = projectPoint(Hinner, 1 + ext, 1 + ext);
      const [blX, blY] = projectPoint(Hinner, -ext, 1 + ext);

      const Hfull = computeUnitToQuadHomography(
        {x: tlX, y: tlY},
        {x: trX, y: trY},
        {x: brX, y: brY},
        {x: blX, y: blY}
      );

      const decoded = tryDecodeGridWithHomography(rgba, width, height, Hfull, gs);
      if (decoded) return decoded;
    }
  }

  return null;
}

function tryDecodeGridWithHomography(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  H: Float64Array,
  gridSize: CimbarGridSize
): CimbarDecodeResult | null {
  const invG = 1 / gridSize;

  // 1. Sample 8-color calibration strip from BOTH top row and bottom row for vertical illumination compensation
  const topPalette: Array<[number, number, number]> = [];
  const botPalette: Array<[number, number, number]> = [];

  for (let i = 0; i < 8; i++) {
    const u = (FINDER_SIZE + i + 0.5) * invG;
    const [xTop, yTop] = projectPoint(H, u, 0.5 * invG);
    const [xBot, yBot] = projectPoint(H, u, (gridSize - 0.5) * invG);
    topPalette.push(sampleRGBFiltered(rgba, width, height, xTop, yTop));
    botPalette.push(sampleRGBFiltered(rgba, width, height, xBot, yBot));
  }

  // Verify dynamic range (white must clearly exceed obsidian black)
  const topDark = topPalette[0][0] + topPalette[0][1] + topPalette[0][2];
  const topLight = topPalette[1][0] + topPalette[1][1] + topPalette[1][2];
  if (topLight - topDark < 220) {
    return null;
  }

  // Interpolated local palette at vertical position v in [0, 1]
  const classifyColorAtV = (
    r: number,
    g: number,
    b: number,
    v: number
  ): number => {
    const t = Math.max(0, Math.min(1, v));
    const omt = 1 - t;
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < 8; i++) {
      const pr = topPalette[i][0] * omt + botPalette[i][0] * t;
      const pg = topPalette[i][1] * omt + botPalette[i][1] * t;
      const pb = topPalette[i][2] * omt + botPalette[i][2] * t;
      const dist = perceptualColorDistSq(r, g, b, pr, pg, pb);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    return bestIdx;
  };

  // 2. Verify header sync bar (top row + bottom row majority check for tilt/glare resilience)
  const expectedGridIdx = CIMBAR_GRID_SIZES.indexOf(gridSize);
  const checkHeaderRow = (rowY: number, v: number) => {
    const hdr: number[] = [];
    for (let i = 0; i < 8; i++) {
      const u = (FINDER_SIZE + 8 + i + 0.5) * invG;
      const [xh, yh] = projectPoint(H, u, (rowY + 0.5) * invG);
      const [r, g, b] = sampleRGBFiltered(rgba, width, height, xh, yh);
      hdr.push(classifyColorAtV(r, g, b, v));
    }
    let matches = 0;
    if (hdr[0] === expectedGridIdx) matches++;
    if (hdr[2] === ((expectedGridIdx ^ 7) & 7)) matches++;
    if (hdr[4] === expectedGridIdx) matches++;
    if (hdr[6] === ((expectedGridIdx ^ 3) & 7)) matches++;
    if (hdr[7] === 1) matches++;
    const ecVotesM =
      (hdr[1] === 5 ? 1 : 0) + (hdr[3] === 5 ? 1 : 0) + (hdr[5] === 5 ? 1 : 0);
    return {matches, ecLevel: (ecVotesM >= 2 ? 'M' : 'L') as CimbarECLevel};
  };

  const topHdr = checkHeaderRow(0, 0);
  const botHdr = checkHeaderRow(gridSize - 1, 1);
  if (topHdr.matches < 4 && botHdr.matches < 4) {
    return null;
  }
  const ecLevel: CimbarECLevel =
    topHdr.matches >= botHdr.matches ? topHdr.ecLevel : botHdr.ecLevel;

  const bitsPerCell = getCimbarBitsPerCell(ecLevel);
  const glyphCount = bitsPerCell === 6 ? 8 : 4;
  const glyphBits = bitsPerCell - 3;
  const parityPerBlock = getCimbarRSParityBytes(ecLevel);

  // 3. Extract all data cells with local illumination compensation + adaptive glyph contrast
  const totalDataCells = getCimbarDataCellCount(gridSize);
  const maxBytes = Math.ceil((totalDataCells * bitsPerCell) / 8);
  const rawBytes = new Uint8Array(maxBytes);
  let bitPos = 0;

  const writeBits = (val: number, count: number) => {
    for (let b = count - 1; b >= 0; b--) {
      if ((val >>> b) & 1) {
        rawBytes[bitPos >>> 3] |= 1 << (7 - (bitPos & 7));
      }
      bitPos++;
    }
  };

  const subRGB: Array<[number, number, number]> = new Array(16);

  for (let r = 0; r < gridSize; r++) {
    const vCenter = (r + 0.5) * invG;
    const omt = 1 - vCenter;

    for (let c = 0; c < gridSize; c++) {
      if (isReservedCell(r, c, gridSize)) continue;

      // Sample 4x4 sub-grid centers inside the interior 86% of the cell (avoids dark hairline borders!)
      for (let gy = 0; gy < 4; gy++) {
        const v = (r + 0.07 + (gy + 0.5) * 0.215) * invG;
        for (let gx = 0; gx < 4; gx++) {
          const u = (c + 0.07 + (gx + 0.5) * 0.215) * invG;
          const [px, py] = projectPoint(H, u, v);
          subRGB[gy * 4 + gx] = sampleRGBFiltered(rgba, width, height, px, py);
        }
      }

      // Majority vote across all 16 subpixels for base cell color (guaranteed >=12/16 base pixels!)
      const votes = new Uint8Array(8);
      let bestColor = 0;
      let maxVotes = -1;
      for (let i = 0; i < 16; i++) {
        const [sr, sg, sb] = subRGB[i];
        const ci = classifyColorAtV(sr, sg, sb, vCenter);
        votes[ci]++;
        if (votes[ci] > maxVotes) {
          maxVotes = votes[ci];
          bestColor = ci;
        }
      }

      // Compute local base-color and contrasting ink references at this vertical slice
      const baseR = topPalette[bestColor][0] * omt + botPalette[bestColor][0] * vCenter;
      const baseG = topPalette[bestColor][1] * omt + botPalette[bestColor][1] * vCenter;
      const baseB = topPalette[bestColor][2] * omt + botPalette[bestColor][2] * vCenter;

      const inkIdx = GLYPH_CONTRAST_DARK[bestColor] ? 0 : 1;
      const inkR = topPalette[inkIdx][0] * omt + botPalette[inkIdx][0] * vCenter;
      const inkG = topPalette[inkIdx][1] * omt + botPalette[inkIdx][1] * vCenter;
      const inkB = topPalette[inkIdx][2] * omt + botPalette[inkIdx][2] * vCenter;

      const mask = new Uint8Array(16);
      for (let i = 0; i < 16; i++) {
        const [sr, sg, sb] = subRGB[i];
        const dBase =
          (sr - baseR) ** 2 + (sg - baseG) ** 2 + (sb - baseB) ** 2;
        const dInk =
          (sr - inkR) ** 2 + (sg - inkG) ** 2 + (sb - inkB) ** 2;
        mask[i] = dInk < dBase * 0.88 ? 1 : 0;
      }

      let bestGlyph = 0;
      let bestScore = Infinity;
      for (let g = 0; g < glyphCount; g++) {
        const tmpl = GLYPH_TEMPLATES_4X4[g];
        let mismatches = 0;
        for (let i = 0; i < 16; i++) {
          if (mask[i] !== tmpl[i]) mismatches++;
        }
        if (mismatches < bestScore) {
          bestScore = mismatches;
          bestGlyph = g;
        }
      }

      writeBits(bestColor, 3);
      writeBits(bestGlyph, glyphBits);
    }
  }

  // 4. Majority-vote triplicated 2-byte packet length header
  const lenA = (rawBytes[0] << 8) | rawBytes[1];
  const lenB = (rawBytes[2] << 8) | rawBytes[3];
  const lenC = (rawBytes[4] << 8) | rawBytes[5];
  const packetLen = lenA === lenB || lenA === lenC ? lenA : lenB === lenC ? lenB : lenA;

  if (packetLen < PACKET_OVERHEAD || packetLen > maxBytes) {
    return null;
  }

  // 5. Run interleaved GF(256) Reed-Solomon Error Correction!
  const rsBody = rawBytes.subarray(6);
  const rsDecoded = rsInterleavedDecode(
    rsBody,
    packetLen,
    parityPerBlock,
    RS_MAX_DATA_PER_BLOCK
  );
  if (!rsDecoded) {
    return null;
  }

  return {
    packet: rsDecoded.payload,
    gridSize,
    ecLevel,
    rsBytesCorrected: rsDecoded.bytesCorrected,
  };
}
