# Local Offline WebAssembly & Codec Libraries (`/public/libs`)

OptiLink bundles all runtime dependencies locally with **zero external CDNs** so the Service Worker (`/sw.js`) caches every binary into the browser's Cache Storage API for 100% air-gapped Airplane Mode operation on iPadOS Safari.

## Included Local Binaries

1. **`zxing_reader.wasm`** (Bundled automatically from `zxing-wasm`)
   - High-speed C++ -> WebAssembly ISO/IEC 18004 QR decoder executed inside the dedicated Web Worker (`src/workers/decoder.worker.ts`).
   - Configured via `prepareZXingModule({ overrides: { locateFile: () => '/libs/zxing_reader.wasm' } })` so it never touches jsDelivr or any external CDN.
   - Automatically falls back to bundled `jsQR` if WebAssembly is restricted.

2. **Built-in Native Cimbar & Luby Transform Codecs**
   - `src/lib/cimbar.ts`: Full local Color Icon Matrix Barcode (Cimbar) encoder & projective perspective-rectifying decoder with 8-color chromatic white-balance calibration and 8 distinct geometric micro-glyphs per cell.
   - `src/lib/fountain.ts`: Full Robust Soliton Luby Transform (LT) rateless fountain encoder & belief-propagation peeling decoder with CRC-32 droplet integrity.

## Optional External WASM Upgrades

If you wish to drop in a custom-compiled `libcimbar` WebAssembly module (compiled via Emscripten from `https://github.com/sz3/libcimbar`):

1. Place `cimbar.js` and `cimbar.wasm` directly in `/public/libs/`.
2. Rebuild with `npm run build` — `vite.config.ts` automatically includes all files in `/public/libs/` inside `/asset-manifest.json`.
3. Tap **Load Offline** in the header to cache the new WASM binaries into Cache Storage before enabling Airplane Mode.
