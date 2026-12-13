import React from 'react';
import {CheckCircle2, DownloadCloud, Loader2, Radio, ScanLine} from 'lucide-react';
import type {CachingProgress, OfflineState} from '../lib/offlineCache';

export type AppTab = 'send' | 'receive';

interface HeaderProps {
  activeTab: AppTab;
  onTabChange: (tab: AppTab) => void;
  offlineState: OfflineState;
  isCaching: boolean;
  cachingProgress: CachingProgress | null;
  onLoadOffline: () => void;
  onOpenOfflineDrawer: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activeTab,
  onTabChange,
  offlineState,
  isCaching,
  cachingProgress,
  onLoadOffline,
  onOpenOfflineDrawer,
}) => {
  return (
    <header className="sticky top-0 z-30 h-16 border-b border-slate-200 bg-white/95 backdrop-blur-md pt-safe">
      <div className="mx-auto flex h-full max-w-7xl items-center justify-between gap-4 px-4 sm:gap-8 sm:px-6">
        {/* Zone 1: Single-line Brand Wordmark */}
        <div className="flex shrink-0 items-center gap-2.5 whitespace-nowrap">
          <svg
            width="24"
            height="24"
            viewBox="0 0 128 128"
            fill="none"
            aria-hidden="true"
            className="shrink-0"
          >
            <rect width="128" height="128" rx="24" fill="#0B0F19" />
            <rect x="20" y="20" width="32" height="32" rx="4" stroke="#F8FAFC" strokeWidth="9" />
            <rect x="32" y="32" width="8" height="8" fill="#F8FAFC" />
            <rect x="76" y="20" width="32" height="32" rx="4" stroke="#F8FAFC" strokeWidth="9" />
            <rect x="88" y="32" width="8" height="8" fill="#F8FAFC" />
            <rect x="20" y="76" width="32" height="32" rx="4" stroke="#F8FAFC" strokeWidth="9" />
            <rect x="32" y="88" width="8" height="8" fill="#F8FAFC" />
            <rect x="60" y="60" width="12" height="12" rx="2" fill="#0EA5E9" />
            <rect x="78" y="78" width="14" height="14" rx="2" fill="#0EA5E9" />
            <rect x="96" y="96" width="12" height="12" rx="2" fill="#38BDF8" />
          </svg>
          <span className="text-lg font-semibold tracking-tight text-slate-950 whitespace-nowrap">
            OptiLink
          </span>
        </div>

        {/* Zone 2: Two-Tab Layout (Send / Receive) with large iPad touch targets */}
        <nav
          aria-label="Transfer Mode"
          className="flex shrink-0 items-center rounded-xl bg-slate-100 p-1"
        >
          <button
            type="button"
            onClick={() => onTabChange('send')}
            aria-current={activeTab === 'send' ? 'page' : undefined}
            className={`flex min-h-[40px] min-w-[92px] items-center justify-center gap-2 rounded-lg px-4 py-1.5 text-sm font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 sm:min-w-[116px] ${
              activeTab === 'send'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <Radio className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Send</span>
          </button>
          <button
            type="button"
            onClick={() => onTabChange('receive')}
            aria-current={activeTab === 'receive' ? 'page' : undefined}
            className={`flex min-h-[40px] min-w-[92px] items-center justify-center gap-2 rounded-lg px-4 py-1.5 text-sm font-medium whitespace-nowrap transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 sm:min-w-[116px] ${
              activeTab === 'receive'
                ? 'bg-white text-slate-950 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <ScanLine className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Receive</span>
          </button>
        </nav>

        {/* Zone 3: Prominent One-Click "Load Offline" / Green "Ready for Offline Use" Button */}
        <div className="flex shrink-0 items-center">
          {isCaching ? (
            <button
              type="button"
              disabled
              className="relative flex min-h-[44px] items-center gap-2.5 overflow-hidden rounded-xl bg-slate-900 px-4 py-2 text-sm font-medium text-white whitespace-nowrap"
            >
              <span
                className="absolute inset-y-0 left-0 bg-sky-600/80 transition-[width] duration-150"
                style={{width: `${cachingProgress?.percent ?? 8}%`}}
                aria-hidden="true"
              />
              <Loader2 className="relative h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
              <span className="relative font-mono tabular-nums text-xs sm:text-sm">
                Caching {cachingProgress ? `${cachingProgress.percent}%` : '...'}
              </span>
            </button>
          ) : offlineState.ready ? (
            <button
              type="button"
              onClick={onOpenOfflineDrawer}
              className="flex min-h-[44px] items-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white whitespace-nowrap transition-colors duration-150 hover:bg-emerald-700 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-600 sm:px-4"
            >
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Ready for Offline Use</span>
              <span className="sm:hidden">Offline Ready</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onLoadOffline}
              className="flex min-h-[44px] items-center gap-2 rounded-xl bg-slate-950 px-3.5 py-2 text-sm font-medium text-white whitespace-nowrap transition-colors duration-150 hover:bg-slate-800 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 sm:px-4"
            >
              <DownloadCloud className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Load Offline</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
};
