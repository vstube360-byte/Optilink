/**
 * GF(256) Reed-Solomon Forward Error Correction (FEC) with Byte Interleaving.
 * Primitive polynomial: x^8 + x^4 + x^3 + x^2 + 1 (0x11D), first consecutive root alpha^0 = 1.
 * Used inside Cimbar optical frames to mathematically repair misread color/glyph cells
 * caused by screen glare, moiré, or slight camera defocus.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error('GF(256) division by zero');
  if (a === 0) return 0;
  return GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
}

function gfInv(a: number): number {
  if (a === 0) throw new Error('GF(256) inverse of zero');
  return GF_EXP[255 - GF_LOG[a]];
}

function gfPolyScale(p: Uint8Array, x: number): Uint8Array {
  const out = new Uint8Array(p.length);
  for (let i = 0; i < p.length; i++) {
    out[i] = gfMul(p[i], x);
  }
  return out;
}

function gfPolyAdd(p: Uint8Array, q: Uint8Array): Uint8Array {
  const len = Math.max(p.length, q.length);
  const out = new Uint8Array(len);
  for (let i = 0; i < p.length; i++) out[i + len - p.length] = p[i];
  for (let i = 0; i < q.length; i++) out[i + len - q.length] ^= q[i];
  return out;
}

function gfPolyMul(p: Uint8Array, q: Uint8Array): Uint8Array {
  const out = new Uint8Array(p.length + q.length - 1);
  for (let j = 0; j < q.length; j++) {
    for (let i = 0; i < p.length; i++) {
      out[i + j] ^= gfMul(p[i], q[j]);
    }
  }
  return out;
}

function gfPolyEval(poly: Uint8Array, x: number): number {
  let y = poly[0];
  for (let i = 1; i < poly.length; i++) {
    y = gfMul(y, x) ^ poly[i];
  }
  return y;
}

const generatorCache = new Map<number, Uint8Array>();

function rsGeneratorPoly(nsym: number): Uint8Array {
  const cached = generatorCache.get(nsym);
  if (cached) return cached;
  let g: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) {
    g = gfPolyMul(g, new Uint8Array([1, GF_EXP[i]]));
  }
  generatorCache.set(nsym, g);
  return g;
}

/**
 * Encodes a single message block (length <= 255 - nsym) by appending `nsym` RS parity bytes.
 */
export function rsEncodeBlock(msg: Uint8Array, nsym: number): Uint8Array {
  const gen = rsGeneratorPoly(nsym);
  const out = new Uint8Array(msg.length + nsym);
  out.set(msg, 0);

  for (let i = 0; i < msg.length; i++) {
    const coef = out[i];
    if (coef !== 0) {
      for (let j = 1; j < gen.length; j++) {
        out[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  // Restore original systematic message bytes
  out.set(msg, 0);
  return out;
}

/**
 * Decodes and repairs up to floor(nsym / 2) corrupted bytes in a codeword.
 * Returns { data, errorsCorrected } or null if uncorrectable.
 */
export function rsDecodeBlock(
  codeword: Uint8Array,
  nsym: number
): {data: Uint8Array; errorsCorrected: number} | null {
  const n = codeword.length;
  if (n > 255 || n <= nsym) return null;

  // 1. Compute syndromes S_i = codeword(alpha^i) for i = 0..nsym-1
  const synd = new Uint8Array(nsym);
  let hasError = false;
  for (let i = 0; i < nsym; i++) {
    const s = gfPolyEval(codeword, GF_EXP[i]);
    synd[i] = s;
    if (s !== 0) hasError = true;
  }

  if (!hasError) {
    return {
      data: codeword.slice(0, n - nsym),
      errorsCorrected: 0,
    };
  }

  // 2. Berlekamp-Massey algorithm to find error locator polynomial (ascending powers of x)
  let errLoc: Uint8Array = new Uint8Array([1]);
  let oldLoc: Uint8Array = new Uint8Array([1]);

  for (let i = 0; i < nsym; i++) {
    let delta = synd[i];
    for (let j = 1; j < errLoc.length; j++) {
      delta ^= gfMul(errLoc[errLoc.length - 1 - j], synd[i - j]);
    }
    // Shift oldLoc: multiply by x (append 0 on right in descending-power form)
    const shiftedOld = new Uint8Array(oldLoc.length + 1);
    shiftedOld.set(oldLoc, 0);
    oldLoc = shiftedOld;

    if (delta !== 0) {
      if (oldLoc.length > errLoc.length) {
        const newLoc = gfPolyScale(oldLoc, delta);
        oldLoc = gfPolyScale(errLoc, gfInv(delta));
        errLoc = newLoc;
      }
      errLoc = gfPolyAdd(errLoc, gfPolyScale(oldLoc, delta));
    }
  }

  // Strip leading zeros from errLoc (highest-power-first format)
  let firstNonZero = 0;
  while (firstNonZero < errLoc.length && errLoc[firstNonZero] === 0) {
    firstNonZero++;
  }
  errLoc = errLoc.slice(firstNonZero);
  const numErrors = errLoc.length - 1;
  if (numErrors <= 0 || numErrors * 2 > nsym) {
    return null;
  }

  // 3. Chien search for error positions
  const errPos: number[] = [];
  for (let power = 0; power < n; power++) {
    // Error at codeword index (n - 1 - power) has locator X_k = alpha^{power}, root X_k^{-1} = alpha^{-power}
    const xInv = GF_EXP[(255 - power) % 255];
    if (gfPolyEval(errLoc, xInv) === 0) {
      errPos.push(n - 1 - power);
    }
  }
  if (errPos.length !== numErrors) {
    return null;
  }

  // 4. Forney algorithm to solve error magnitudes
  // Syndromes polynomial reversed (highest power S_{nsym-1} first)
  const syndRev = new Uint8Array(nsym + 1);
  for (let i = 0; i < nsym; i++) {
    syndRev[i] = synd[nsym - 1 - i];
  }
  syndRev[nsym] = 0;

  // Error evaluator polynomial Omega(x) = (S(x) * Lambda(x)) mod x^nsym
  // In ascending form: S_asc = [S_0, S_1, ..., S_{nsym-1}], L_asc = reversed(errLoc)
  const L_asc = new Uint8Array(errLoc.length);
  for (let i = 0; i < errLoc.length; i++) {
    L_asc[i] = errLoc[errLoc.length - 1 - i];
  }
  const omegaAsc = new Uint8Array(nsym);
  for (let i = 0; i < nsym; i++) {
    let acc = 0;
    for (let j = 0; j < L_asc.length && j <= i; j++) {
      acc ^= gfMul(L_asc[j], synd[i - j]);
    }
    omegaAsc[i] = acc;
  }

  // Formal derivative of Lambda(x) in GF(2^8): odd powers drop out (coef * 2 == 0)
  // Lambda'(x) = sum_{odd k} L_asc[k] * x^{k-1}
  const evalAsc = (polyAsc: Uint8Array, x: number): number => {
    let acc = 0;
    let xPow = 1;
    for (let i = 0; i < polyAsc.length; i++) {
      if (polyAsc[i] !== 0) {
        acc ^= gfMul(polyAsc[i], xPow);
      }
      xPow = gfMul(xPow, x);
    }
    return acc;
  };

  const derivAsc = new Uint8Array(Math.max(1, L_asc.length - 1));
  for (let k = 1; k < L_asc.length; k += 2) {
    derivAsc[k - 1] = L_asc[k];
  }

  const repaired = new Uint8Array(codeword);

  for (const pos of errPos) {
    const power = n - 1 - pos;
    const xInv = GF_EXP[(255 - power) % 255]; // X_k^{-1} = alpha^{-power}
    const xVal = GF_EXP[power % 255];         // X_k = alpha^{power}
    const num = evalAsc(omegaAsc, xInv);
    const den = evalAsc(derivAsc, xInv);
    if (den === 0) return null;
    // For FCR=0 (first root alpha^0=1): magnitude = X_k * Omega(X_k^{-1}) / Lambda'(X_k^{-1})
    const mag = gfMul(xVal, gfDiv(num, den));
    repaired[pos] ^= mag;
  }

  // 5. Final syndrome verification to guarantee 0 residual errors
  for (let i = 0; i < nsym; i++) {
    if (gfPolyEval(repaired, GF_EXP[i]) !== 0) {
      return null;
    }
  }

  return {
    data: repaired.slice(0, n - nsym),
    errorsCorrected: numErrors,
  };
}

/**
 * Interleaved Reed-Solomon FEC framing for arbitrary payload lengths.
 * Splits `payload` into balanced RS blocks (each <= 255 bytes total) and interleaves
 * bytes across all blocks so localized screen glare bursts spread cleanly across codewords.
 */
export function rsInterleavedEncode(
  payload: Uint8Array,
  parityPerBlock: number,
  maxDataPerBlock = 160
): Uint8Array {
  const dataPerBlock = Math.min(maxDataPerBlock, 255 - parityPerBlock);
  const blockCount = Math.max(1, Math.ceil(payload.byteLength / dataPerBlock));
  const paddedDataLen = blockCount * dataPerBlock;
  const codewordLen = dataPerBlock + parityPerBlock;

  const encodedBlocks: Uint8Array[] = new Array(blockCount);
  for (let b = 0; b < blockCount; b++) {
    const chunk = new Uint8Array(dataPerBlock);
    const start = b * dataPerBlock;
    const end = Math.min(start + dataPerBlock, payload.byteLength);
    if (start < payload.byteLength) {
      chunk.set(payload.subarray(start, end), 0);
    }
    encodedBlocks[b] = rsEncodeBlock(chunk, parityPerBlock);
  }

  // Interleave byte-by-byte across blocks
  const interleaved = new Uint8Array(blockCount * codewordLen);
  let outIdx = 0;
  for (let i = 0; i < codewordLen; i++) {
    for (let b = 0; b < blockCount; b++) {
      interleaved[outIdx++] = encodedBlocks[b][i];
    }
  }

  // Suppress unused warning while keeping clear mental model
  void paddedDataLen;
  return interleaved;
}

export function rsInterleavedDecode(
  interleaved: Uint8Array,
  expectedPayloadLength: number,
  parityPerBlock: number,
  maxDataPerBlock = 160
): {payload: Uint8Array; bytesCorrected: number} | null {
  const dataPerBlock = Math.min(maxDataPerBlock, 255 - parityPerBlock);
  const blockCount = Math.max(1, Math.ceil(expectedPayloadLength / dataPerBlock));
  const codewordLen = dataPerBlock + parityPerBlock;
  const requiredBytes = blockCount * codewordLen;

  if (interleaved.byteLength < requiredBytes) return null;

  const decoded = new Uint8Array(blockCount * dataPerBlock);
  let totalCorrected = 0;

  const blockBuf = new Uint8Array(codewordLen);
  for (let b = 0; b < blockCount; b++) {
    for (let i = 0; i < codewordLen; i++) {
      blockBuf[i] = interleaved[i * blockCount + b];
    }
    const res = rsDecodeBlock(blockBuf, parityPerBlock);
    if (!res) return null;
    totalCorrected += res.errorsCorrected;
    decoded.set(res.data, b * dataPerBlock);
  }

  return {
    payload: decoded.slice(0, expectedPayloadLength),
    bytesCorrected: totalCorrected,
  };
}

export function getInterleavedRSByteSize(
  payloadLength: number,
  parityPerBlock: number,
  maxDataPerBlock = 160
): number {
  const dataPerBlock = Math.min(maxDataPerBlock, 255 - parityPerBlock);
  const blockCount = Math.max(1, Math.ceil(payloadLength / dataPerBlock));
  return blockCount * (dataPerBlock + parityPerBlock);
}
