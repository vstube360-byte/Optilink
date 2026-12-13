/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import {useEffect, useState} from 'react';
import {Header, type AppTab} from './components/Header';
import {OfflineDrawer} from './components/OfflineDrawer';
import {ReceiveView} from './components/ReceiveView';
import {SendView} from './components/SendView';
import {useOnlineStatus, usePWAInstall} from './hooks/usePWAInstall';
import {
  clearOfflineCache,
  loadOfflineAssets,
  loadStoredOfflineState,
  verifyOfflineCache,
  type CachingProgress,
  type OfflineState,
} from './lib/offlineCache';

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('send');
  const [offlineState, setOfflineState] = useState<OfflineState>(() =>
    loadStoredOfflineState()
  );
  const [isCaching, setIsCaching] = useState<boolean>(false);
  const [cachingProgress, setCachingProgress] =
    useState<CachingProgress | null>(null);
  const [cacheError, setCacheError] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);

  const isOnline = useOnlineStatus();
  const {isInstallable, isInstalled, isIOS, install} = usePWAInstall();

  // Verify Cache Storage on boot so Airplane Mode state matches real cached assets
  useEffect(() => {
    void verifyOfflineCache().then(setOfflineState);
  }, []);

  const handleLoadOffline = async () => {
    setCacheError(null);
    setIsCaching(true);
    setCachingProgress({
      completed: 0,
      total: 1,
      percent: 4,
      currentAsset: '/sw.js',
      totalBytes: 0,
    });
    try {
      const updated = await loadOfflineAssets((prog) => {
        setCachingProgress(prog);
      });
      setOfflineState(updated);
    } catch (err) {
      setCacheError(
        err instanceof Error
          ? err.message
          : 'Failed to cache assets for offline use.'
      );
      setDrawerOpen(true);
    } finally {
      setIsCaching(false);
    }
  };

  const handleClearCache = async () => {
    setCacheError(null);
    const cleared = await clearOfflineCache();
    setOfflineState(cleared);
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#f7f8fa] text-slate-900">
      <Header
        activeTab={activeTab}
        onTabChange={setActiveTab}
        offlineState={offlineState}
        isCaching={isCaching}
        cachingProgress={cachingProgress}
        onLoadOffline={() => void handleLoadOffline()}
        onOpenOfflineDrawer={() => setDrawerOpen(true)}
      />

      {/* Non-intrusive offline / airplane mode strip only when actually offline */}
      {!isOnline && (
        <div className="border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-center text-xs font-medium text-emerald-900">
          Airplane Mode active · Running 100% offline from local Cache Storage
        </div>
      )}

      <main className="flex-1 pb-safe">
        {activeTab === 'send' ? <SendView /> : <ReceiveView />}
      </main>

      {/* Quiet utility footer with iPad Home Screen install / cache inspector access */}
      <footer className="border-t border-slate-200/80 bg-white/70 px-4 py-3 text-xs text-slate-500 sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3">
          <span>
            OptiLink · Zero-Wi-Fi Optical File Transfer · GZIP + Luby Transform + SHA-256
          </span>
          <div className="flex items-center gap-4">
            {!isInstalled && isInstallable && (
              <button
                type="button"
                onClick={() => void install()}
                className="font-medium text-sky-700 hover:text-sky-800 hover:underline"
              >
                Install App
              </button>
            )}
            {!isInstalled && isIOS && !isInstallable && (
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="font-medium text-sky-700 hover:text-sky-800 hover:underline"
              >
                Add to iPad Home Screen
              </button>
            )}
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="font-medium text-slate-700 hover:text-slate-950 hover:underline"
            >
              Offline Cache &amp; /libs Setup
            </button>
          </div>
        </div>
      </footer>

      <OfflineDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        offlineState={offlineState}
        isCaching={isCaching}
        cachingProgress={cachingProgress}
        cacheError={cacheError}
        onRecache={() => void handleLoadOffline()}
        onClearCache={() => void handleClearCache()}
      />
    </div>
  );
}
