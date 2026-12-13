import React from 'react';
import {
  CheckCircle2,
  Cpu,
  Download,
  HardDrive,
  RefreshCw,
  Share,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import {formatBytes} from '../lib/cryptoCompression';
import type {CachingProgress, OfflineState} from '../lib/offlineCache';
import {useOnlineStatus, usePWAInstall} from '../hooks/usePWAInstall';

interface OfflineDrawerProps {
  open: boolean;
  onClose: () => void;
  offlineState: OfflineState;
  isCaching: boolean;
  cachingProgress: CachingProgress | null;
  cacheError: string | null;
  onRecache: () => void;
  onClearCache: () => void;
}

export const OfflineDrawer: React.FC<OfflineDrawerProps> = ({
  open,
  onClose,
  offlineState,
  isCaching,
  cachingProgress,
  cacheError,
  onRecache,
  onClearCache,
}) => {
  const {isInstallable, isInstalled, isIOS, install} = usePWAInstall();
  const isOnline = useOnlineStatus();

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/45 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="offline-drawer-title"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-lg flex-col bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2
              id="offline-drawer-title"
              className="text-base font-semibold text-slate-950"
            >
              Offline Cache &amp; iPad Setup
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {isOnline
                ? 'Network online · Cache-First service worker active'
                : 'Airplane Mode · Booting 100% from local Cache Storage'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close panel"
            className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-900"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {/* Status Summary */}
          <section className="rounded-2xl border border-slate-200 bg-slate-50 p-4">
            <div className="flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                {offlineState.ready ? (
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
                ) : (
                  <WifiOff className="mt-0.5 h-5 w-5 shrink-0 text-slate-500" />
                )}
                <div>
                  <p className="text-sm font-semibold text-slate-950">
                    {offlineState.ready
                      ? 'Ready for Air-Gapped Airplane Mode'
                      : 'Not Yet Cached Offline'}
                  </p>
                  <p className="mt-1 text-xs text-slate-600 font-mono tabular-nums">
                    {offlineState.assetCount} assets cached ·{' '}
                    {formatBytes(offlineState.totalBytes)} · {offlineState.cacheName}
                  </p>
                  {offlineState.cachedAt && (
                    <p className="mt-1 text-xs text-slate-500">
                      Last verified{' '}
                      {new Date(offlineState.cachedAt).toLocaleString()}
                    </p>
                  )}
                </div>
              </div>
            </div>

            {isCaching && cachingProgress && (
              <div className="mt-4">
                <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-600">
                  <span className="truncate pr-2">
                    {cachingProgress.currentAsset}
                  </span>
                  <span className="shrink-0">
                    {cachingProgress.completed}/{cachingProgress.total} (
                    {cachingProgress.percent}%)
                  </span>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-200">
                  <div
                    className="h-full bg-sky-600 transition-[width] duration-150"
                    style={{width: `${cachingProgress.percent}%`}}
                  />
                </div>
              </div>
            )}

            {cacheError && (
              <p className="mt-3 text-xs font-medium text-rose-600">
                {cacheError}
              </p>
            )}

            <div className="mt-4 flex flex-wrap gap-2.5">
              <button
                type="button"
                onClick={onRecache}
                disabled={isCaching}
                className="flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-xl bg-slate-950 px-4 py-2 text-sm font-medium text-white whitespace-nowrap hover:bg-slate-800 disabled:opacity-50"
              >
                <RefreshCw
                  className={`h-4 w-4 ${isCaching ? 'animate-spin' : ''}`}
                />
                <span>{offlineState.ready ? 'Refresh Offline Cache' : 'Load Offline Now'}</span>
              </button>
              {offlineState.ready && (
                <button
                  type="button"
                  onClick={onClearCache}
                  disabled={isCaching}
                  className="flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 whitespace-nowrap hover:bg-slate-100 disabled:opacity-50"
                >
                  <Trash2 className="h-4 w-4" />
                  <span>Clear</span>
                </button>
              )}
            </div>
          </section>

          {/* Install to iPad Home Screen / PWA Install */}
          {!isInstalled && (
            <section className="space-y-3 border-t border-slate-200 pt-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-950">
                <Share className="h-4 w-4 text-sky-600" />
                <h3>Add to iPad Home Screen</h3>
              </div>

              {isInstallable ? (
                <div className="space-y-3">
                  <p className="text-sm text-slate-600">
                    Install OptiLink as a standalone offline application so it launches without browser bars in Airplane Mode.
                  </p>
                  <button
                    type="button"
                    onClick={() => void install()}
                    className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-sm font-medium text-white hover:bg-sky-700"
                  >
                    <Download className="h-4 w-4" />
                    <span>Install Standalone App</span>
                  </button>
                </div>
              ) : (
                <ol className="space-y-2 text-sm text-slate-600">
                  <li className="flex gap-2.5">
                    <span className="font-mono font-semibold text-slate-900">1.</span>
                    <span>
                      Tap <strong>Load Offline</strong> above so every script, font, worker, and WASM binary is stored locally.
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono font-semibold text-slate-900">2.</span>
                    <span>
                      In {isIOS ? 'iPadOS Safari' : 'Safari on iPad'}, tap the{' '}
                      <strong>Share</strong> icon in the address toolbar, then choose{' '}
                      <strong>Add to Home Screen</strong>.
                    </span>
                  </li>
                  <li className="flex gap-2.5">
                    <span className="font-mono font-semibold text-slate-900">3.</span>
                    <span>
                      Enable <strong>Airplane Mode</strong> and launch OptiLink directly from your Home Screen with zero Wi-Fi.
                    </span>
                  </li>
                </ol>
              )}
            </section>
          )}

          {/* Local /libs WASM & Codec Modules */}
          <section className="space-y-3 border-t border-slate-200 pt-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-950">
              <Cpu className="h-4 w-4 text-sky-600" />
              <h3>Local Offline Codecs &amp; /libs WASM</h3>
            </div>
            <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-white text-sm">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div>
                  <p className="font-medium text-slate-900">zxing_reader.wasm</p>
                  <p className="text-xs text-slate-500">/libs/zxing_reader.wasm · ISO QR WASM decoder</p>
                </div>
                <span className="text-xs font-medium text-emerald-700">Bundled</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div>
                  <p className="font-medium text-slate-900">Native Cimbar Engine</p>
                  <p className="text-xs text-slate-500">8-color + micro-glyph matrix + homography</p>
                </div>
                <span className="text-xs font-medium text-emerald-700">Built-in</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div>
                  <p className="font-medium text-slate-900">Luby Transform Fountain</p>
                  <p className="text-xs text-slate-500">Robust Soliton + GZIP + SHA-256</p>
                </div>
                <span className="text-xs font-medium text-emerald-700">Built-in</span>
              </div>
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                <div>
                  <p className="font-medium text-slate-900">Optional libcimbar.wasm</p>
                  <p className="text-xs text-slate-500">Drop custom Emscripten build in /public/libs/</p>
                </div>
                <span className="text-xs text-slate-500">Optional</span>
              </div>
            </div>
          </section>

          {/* Cached Asset Inventory */}
          {offlineState.cachedAssets.length > 0 && (
            <section className="space-y-2.5 border-t border-slate-200 pt-5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-sm font-semibold text-slate-950">
                  <HardDrive className="h-4 w-4 text-sky-600" />
                  <h3>Cached Assets</h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-slate-500">
                  {offlineState.cachedAssets.length} files ·{' '}
                  {formatBytes(offlineState.totalBytes)}
                </span>
              </div>
              <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 font-mono text-xs">
                {offlineState.cachedAssets.map((item) => (
                  <div
                    key={item.url}
                    className="flex items-center justify-between gap-4 border-b border-slate-200/70 px-3 py-2 last:border-b-0"
                  >
                    <span className="truncate text-slate-700">{item.url}</span>
                    <span className="shrink-0 tabular-nums text-slate-500">
                      {formatBytes(item.bytes)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
};
