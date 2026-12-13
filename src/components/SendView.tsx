import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  CheckCircle2,
  Download,
  FileUp,
  Film,
  Grid2x2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  QrCode,
  RotateCcw,
  ScanQrCode,
  Square,
  X,
} from 'lucide-react';
import {
  CIMBAR_GRID_SIZES,
  type CimbarECLevel,
  type CimbarGridSize,
  getCimbarBlockPayloadBytes,
  getCimbarRSParityBytes,
  renderCimbarDropletToCanvas,
} from '../lib/cimbar';
import {
  formatBytes,
  packFileEnvelope,
  type PackedFileResult,
} from '../lib/cryptoCompression';
import {
  LubyEncoder,
  type MissingFeedbackPacket,
  type OpticalMode,
} from '../lib/fountain';
import {
  buildQRMatrix,
  getQRBlockPayloadBytes,
  getQRModuleCount,
  type PrebuiltQRMatrix,
  type QRErrorCorrection,
  renderDualQRMatricesToCanvas,
  renderDualQRDropletsToCanvas,
  renderQuadQRMatricesToCanvas,
  renderQuadQRDropletsToCanvas,
} from '../lib/qrCodec';
import {
  exportOpticalCanvasVideo,
  getSupportedVideoFormat,
  isVideoExportSupported,
  triggerVideoDownload,
} from '../lib/videoExporter';
import {FeedbackQRScannerModal} from './FeedbackQRScannerModal';

type SendOpticalPreset = 'qr2' | 'qr4' | 'cimbar';
type VideoRedundancyPreset = 1 | 1.35 | 1.75;

interface PreparedFile extends PackedFileResult {
  name: string;
  mimeType: string;
}

const DUAL_QR_WIDTH = 1600;
const DUAL_QR_HEIGHT = 840;
const QUAD_QR_SIZE = 1440;
const CIMBAR_SIZE = 1024;
const FPS_PRESETS = [12, 15, 20, 30];

export const SendView: React.FC = () => {
  const [preset, setPreset] = useState<SendOpticalPreset>('qr2');
  const [fps, setFps] = useState<number>(15);
  const [qrVersion, setQrVersion] = useState<number>(22);
  const [cimbarGrid, setCimbarGrid] = useState<CimbarGridSize>(64);
  const [ecLevel, setEcLevel] = useState<QRErrorCorrection>('L');
  const [canvasBg, setCanvasBg] = useState<'light' | 'dark'>('light');

  const mode: OpticalMode = preset === 'cimbar' ? 'cimbar' : 'qr';
  const qrCount: 2 | 4 = preset === 'qr4' ? 4 : 2;

  const [preparedFile, setPreparedFile] = useState<PreparedFile | null>(null);
  const [isCompressing, setIsCompressing] = useState<boolean>(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [isFullscreenStage, setIsFullscreenStage] = useState<boolean>(false);
  const [shownCount, setShownCount] = useState<number>(0);
  const [deferredCount, setDeferredCount] = useState<number>(0);
  const [passCompleted, setPassCompleted] = useState<boolean>(false);
  const [actualFps, setActualFps] = useState<number>(0);

  // Exclusive Missing-Block Retransmit Mode state
  const [scannerOpen, setScannerOpen] = useState<boolean>(false);
  const [retransmitBlocks, setRetransmitBlocks] = useState<number[] | null>(null);
  const [sessionId, setSessionId] = useState<number>(0);

  // Offline Optical Video Export state
  const [exportPanelOpen, setExportPanelOpen] = useState<boolean>(false);
  const [videoRedundancy, setVideoRedundancy] =
    useState<VideoRedundancyPreset>(1.35);
  const [isExportingVideo, setIsExportingVideo] = useState<boolean>(false);
  const [exportProgress, setExportProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [lastExportedVideo, setLastExportedVideo] = useState<{
    blob: Blob;
    fileName: string;
    durationSec: number;
    extension: string;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const encoderRef = useRef<LubyEncoder | null>(null);
  const rafRef = useRef<number | null>(null);
  const wakeLockRef = useRef<{release: () => Promise<void>} | null>(null);
  const exportAbortRef = useRef<AbortController | null>(null);

  // Verified QR preloader cache + pass queues (skip unloaded QRs and show them later)
  const matrixCacheRef = useRef<Map<number, PrebuiltQRMatrix>>(new Map());
  const pendingQueueRef = useRef<number[]>([]);
  const deferredQueueRef = useRef<number[]>([]);
  const shownSetRef = useRef<Set<number>>(new Set());
  const retryCountsRef = useRef<Map<number, number>>(new Map());
  const repairSeedCursorRef = useRef<number>(0);
  const hasStartedPassRef = useRef<boolean>(false);

  const videoExportSupported = useMemo(() => isVideoExportSupported(), []);
  const videoFormat = useMemo(() => getSupportedVideoFormat(), []);

  const blockPayloadBytes = useMemo(() => {
    return mode === 'qr'
      ? getQRBlockPayloadBytes(qrVersion, ecLevel)
      : getCimbarBlockPayloadBytes(cimbarGrid, ecLevel as CimbarECLevel);
  }, [mode, qrVersion, cimbarGrid, ecLevel]);

  const totalBlocks = useMemo(() => {
    if (!preparedFile) return 0;
    return Math.max(1, Math.ceil(preparedFile.compressedSize / blockPayloadBytes));
  }, [preparedFile, blockPayloadBytes]);

  // Dual-QR emits 2 droplets/frame, Quad-QR emits 4 droplets/frame, Cimbar emits 1 RS matrix/frame
  const dropletsPerFrame = preset === 'qr4' ? 4 : preset === 'qr2' ? 2 : 1;

  const theoreticalKBps = useMemo(() => {
    return (blockPayloadBytes * dropletsPerFrame * fps) / 1024;
  }, [blockPayloadBytes, dropletsPerFrame, fps]);

  const estimatedSeconds = useMemo(() => {
    if (!preparedFile || theoreticalKBps <= 0) return 0;
    if (retransmitBlocks && retransmitBlocks.length > 0) {
      return Math.max(
        1,
        Math.ceil(retransmitBlocks.length / (dropletsPerFrame * fps))
      );
    }
    return Math.max(
      1,
      Math.ceil(((preparedFile.compressedSize / 1024) * 1.06) / theoreticalKBps)
    );
  }, [preparedFile, theoreticalKBps, retransmitBlocks, dropletsPerFrame, fps]);

  const exportPlan = useMemo(() => {
    if (!preparedFile) {
      return {totalFrames: 0, durationSec: 0};
    }
    const targetDroplets =
      retransmitBlocks && retransmitBlocks.length > 0
        ? Math.max(retransmitBlocks.length * 2, dropletsPerFrame)
        : Math.max(1, Math.ceil(totalBlocks * videoRedundancy));
    const totalFrames = Math.max(
      1,
      Math.ceil(targetDroplets / dropletsPerFrame)
    );
    return {
      totalFrames,
      durationSec: totalFrames / fps,
    };
  }, [
    preparedFile,
    retransmitBlocks,
    totalBlocks,
    videoRedundancy,
    dropletsPerFrame,
    fps,
  ]);

  const targetPassTotal = useMemo(() => {
    if (!preparedFile) return 0;
    if (retransmitBlocks && retransmitBlocks.length > 0) {
      return retransmitBlocks.length;
    }
    return totalBlocks;
  }, [preparedFile, retransmitBlocks, totalBlocks]);

  const buildPassSeedList = useCallback(
    (encoder: LubyEncoder, overrideRetransmit?: number[] | null): number[] => {
      const activeRetransmit =
        overrideRetransmit !== undefined
          ? overrideRetransmit
          : encoder.getRetransmitBlocks();
      if (activeRetransmit && activeRetransmit.length > 0) {
        return [...activeRetransmit];
      }
      const seeds = new Array<number>(encoder.totalBlocks);
      for (let i = 0; i < encoder.totalBlocks; i++) {
        seeds[i] = i;
      }
      return seeds;
    },
    []
  );

  const ensureQRMatrixLoaded = useCallback(
    (encoder: LubyEncoder, seed: number): PrebuiltQRMatrix | null => {
      const cached = matrixCacheRef.current.get(seed);
      if (cached) return cached;
      const {packet} = encoder.getDropletForSeed(seed);
      const matrix = buildQRMatrix(packet, qrVersion, ecLevel);
      if (matrix) {
        matrixCacheRef.current.set(seed, matrix);
      }
      return matrix;
    },
    [qrVersion, ecLevel]
  );

  /**
   * Renders a verified static preview of the first frame (without advancing shownCount)
   * so Block #1..#N are always included when the user starts transmission.
   */
  const renderPreviewFrame = useCallback(
    (encoder: LubyEncoder, seeds: number[]) => {
      const canvas = canvasRef.current;
      if (!canvas || seeds.length === 0) return;

      if (preset === 'qr4' || preset === 'qr2') {
        const slotsNeeded = preset === 'qr4' ? 4 : 2;
        const matrices: PrebuiltQRMatrix[] = [];

        for (let i = 0; i < seeds.length && matrices.length < slotsNeeded; i++) {
          const m = ensureQRMatrixLoaded(encoder, seeds[i]);
          if (m) matrices.push(m);
        }
        let repairOffset = 0;
        while (matrices.length < slotsNeeded && repairOffset < 8) {
          const m = ensureQRMatrixLoaded(
            encoder,
            encoder.totalBlocks + repairOffset++
          );
          if (m) matrices.push(m);
        }
        while (matrices.length > 0 && matrices.length < slotsNeeded) {
          matrices.push(matrices[0]);
        }

        if (preset === 'qr4' && matrices.length === 4) {
          renderQuadQRMatricesToCanvas(
            canvas,
            [matrices[0], matrices[1], matrices[2], matrices[3]],
            {canvasBg, progressFraction: 0}
          );
        } else if (preset === 'qr2' && matrices.length === 2) {
          renderDualQRMatricesToCanvas(canvas, [matrices[0], matrices[1]], {
            canvasBg,
            progressFraction: 0,
          });
        }
      } else {
        const {packet} = encoder.getDropletForSeed(seeds[0]);
        renderCimbarDropletToCanvas(canvas, packet, {
          gridSize: cimbarGrid,
          ecLevel: ecLevel as CimbarECLevel,
          canvasBg,
          progressFraction: 0,
        });
      }
    },
    [preset, cimbarGrid, ecLevel, canvasBg, ensureQRMatrixLoaded]
  );

  const resetPassQueues = useCallback(
    (
      encoder: LubyEncoder,
      overrideRetransmit?: number[] | null,
      drawPreview = true
    ) => {
      const seeds = buildPassSeedList(encoder, overrideRetransmit);
      pendingQueueRef.current = seeds;
      deferredQueueRef.current = [];
      shownSetRef.current = new Set();
      retryCountsRef.current = new Map();
      repairSeedCursorRef.current = 0;
      hasStartedPassRef.current = false;
      setShownCount(0);
      setDeferredCount(0);
      setPassCompleted(false);
      if (drawPreview) {
        renderPreviewFrame(encoder, seeds);
      }
    },
    [buildPassSeedList, renderPreviewFrame]
  );

  /**
   * Advances one optical frame in the active pass:
   * - In QR modes: guarantees every QR code is loaded before rendering. If a QR code isn't loaded yet,
   *   it is skipped into deferredQueueRef and shown later once loaded.
   * - Returns `completed: true` as soon as every QR/block in the pass has been loaded and displayed.
   */
  const stepPassFrame = useCallback(
    (encoder: LubyEncoder): {rendered: boolean; completed: boolean} => {
      const canvas = canvasRef.current;
      if (!canvas) return {rendered: false, completed: false};

      const activeRetransmit = encoder.getRetransmitBlocks();
      const targetTotal =
        activeRetransmit && activeRetransmit.length > 0
          ? activeRetransmit.length
          : encoder.totalBlocks;

      if (preset === 'qr4' || preset === 'qr2') {
        const slotsNeeded = preset === 'qr4' ? 4 : 2;
        const selectedMatrices: PrebuiltQRMatrix[] = [];
        const selectedTargetSeeds: number[] = [];

        // 1. First pick any previously skipped QR codes that are now loaded
        if (deferredQueueRef.current.length > 0) {
          const stillDeferred: number[] = [];
          for (const seed of deferredQueueRef.current) {
            const cached = matrixCacheRef.current.get(seed);
            if (cached && selectedMatrices.length < slotsNeeded) {
              selectedMatrices.push(cached);
              selectedTargetSeeds.push(seed);
            } else {
              stillDeferred.push(seed);
            }
          }
          deferredQueueRef.current = stillDeferred;
        }

        // 2. Next pull already-loaded QR codes from pendingQueue; skip any not yet loaded to show later
        const lookaheadLimit = Math.min(
          pendingQueueRef.current.length,
          slotsNeeded * 3
        );
        for (
          let scanned = 0;
          scanned < lookaheadLimit && selectedMatrices.length < slotsNeeded;
          scanned++
        ) {
          const nextSeed = pendingQueueRef.current.shift();
          if (nextSeed === undefined) break;
          const cached = matrixCacheRef.current.get(nextSeed);
          if (cached) {
            selectedMatrices.push(cached);
            selectedTargetSeeds.push(nextSeed);
          } else {
            // Not loaded yet — skip for now and queue it to be shown later once loaded
            deferredQueueRef.current.push(nextSeed);
          }
        }

        // 3. If nothing was preloaded yet, synchronously verify-load up to `slotsNeeded` deferred items
        if (selectedMatrices.length === 0 && deferredQueueRef.current.length > 0) {
          const attempts = Math.min(slotsNeeded, deferredQueueRef.current.length);
          for (let i = 0; i < attempts; i++) {
            const seed = deferredQueueRef.current.shift();
            if (seed === undefined) break;
            const built = ensureQRMatrixLoaded(encoder, seed);
            if (built) {
              selectedMatrices.push(built);
              selectedTargetSeeds.push(seed);
            } else {
              const retries = (retryCountsRef.current.get(seed) ?? 0) + 1;
              retryCountsRef.current.set(seed, retries);
              if (retries < 4) {
                deferredQueueRef.current.push(seed);
              }
            }
          }
        }

        if (selectedMatrices.length === 0) {
          const nothingLeft =
            pendingQueueRef.current.length === 0 &&
            deferredQueueRef.current.length === 0;
          setDeferredCount(deferredQueueRef.current.length);
          return {rendered: false, completed: nothingLeft};
        }

        // 4. Fill any partial trailing slots on the final frame with verified fountain XOR repair QRs
        let repairTries = 0;
        while (selectedMatrices.length < slotsNeeded && repairTries < 8) {
          repairTries++;
          const repairSeed =
            encoder.totalBlocks + (repairSeedCursorRef.current++ % 64);
          const repairMat = ensureQRMatrixLoaded(encoder, repairSeed);
          if (repairMat) {
            selectedMatrices.push(repairMat);
          }
        }
        while (selectedMatrices.length < slotsNeeded) {
          selectedMatrices.push(selectedMatrices[0]);
        }

        for (const seed of selectedTargetSeeds) {
          shownSetRef.current.add(seed);
        }
        const newShown = Math.min(targetTotal, shownSetRef.current.size);
        const progressFraction =
          targetTotal > 0 ? Math.min(1, newShown / targetTotal) : 1;

        if (preset === 'qr4') {
          renderQuadQRMatricesToCanvas(
            canvas,
            [
              selectedMatrices[0],
              selectedMatrices[1],
              selectedMatrices[2],
              selectedMatrices[3],
            ],
            {canvasBg, progressFraction}
          );
        } else {
          renderDualQRMatricesToCanvas(
            canvas,
            [selectedMatrices[0], selectedMatrices[1]],
            {canvasBg, progressFraction}
          );
        }

        const remainingDeferred = deferredQueueRef.current.length;
        const completed =
          pendingQueueRef.current.length === 0 &&
          remainingDeferred === 0 &&
          newShown >= targetTotal;

        setShownCount(newShown);
        setDeferredCount(remainingDeferred);
        return {rendered: true, completed};
      }

      // Cimbar RS-FEC mode: single high-density matrix per frame
      const nextSeed = pendingQueueRef.current.shift();
      if (nextSeed === undefined) {
        return {rendered: false, completed: true};
      }

      const {packet} = encoder.getDropletForSeed(nextSeed);
      shownSetRef.current.add(nextSeed);
      const newShown = Math.min(targetTotal, shownSetRef.current.size);
      const progressFraction =
        targetTotal > 0 ? Math.min(1, newShown / targetTotal) : 1;

      renderCimbarDropletToCanvas(canvas, packet, {
        gridSize: cimbarGrid,
        ecLevel: ecLevel as CimbarECLevel,
        canvasBg,
        progressFraction,
      });

      const completed =
        pendingQueueRef.current.length === 0 && newShown >= targetTotal;
      setShownCount(newShown);
      setDeferredCount(0);
      return {rendered: true, completed};
    },
    [preset, cimbarGrid, ecLevel, canvasBg, ensureQRMatrixLoaded]
  );

  // Rebuild LubyEncoder cleanly whenever file or encoding parameters change
  useEffect(() => {
    setIsPlaying(false);
    matrixCacheRef.current = new Map();

    if (!preparedFile) {
      encoderRef.current = null;
      pendingQueueRef.current = [];
      deferredQueueRef.current = [];
      shownSetRef.current = new Set();
      hasStartedPassRef.current = false;
      setSessionId(0);
      setRetransmitBlocks(null);
      setShownCount(0);
      setDeferredCount(0);
      setPassCompleted(false);
      return;
    }

    const encoder = new LubyEncoder(
      preparedFile.compressedPayload,
      blockPayloadBytes,
      mode
    );
    encoderRef.current = encoder;
    setSessionId(encoder.sessionId);
    setRetransmitBlocks(null);

    // Ensure canvas dimensions match active mode before drawing initial preview frame
    if (canvasRef.current) {
      if (preset === 'qr2') {
        canvasRef.current.width = DUAL_QR_WIDTH;
        canvasRef.current.height = DUAL_QR_HEIGHT;
      } else if (preset === 'qr4') {
        canvasRef.current.width = QUAD_QR_SIZE;
        canvasRef.current.height = QUAD_QR_SIZE;
      } else {
        canvasRef.current.width = CIMBAR_SIZE;
        canvasRef.current.height = CIMBAR_SIZE;
      }
    }
    resetPassQueues(encoder, null, true);
  }, [preparedFile, blockPayloadBytes, mode, preset, resetPassQueues]);

  // Background non-blocking QR matrix preloader (prioritizes deferred QRs, then upcoming QRs)
  useEffect(() => {
    if (mode !== 'qr' || !preparedFile || !encoderRef.current) {
      return;
    }

    let cancelled = false;
    let timerId: number | null = null;
    const encoder = encoderRef.current;

    const runSlice = () => {
      if (cancelled || encoderRef.current !== encoder) return;
      const sliceStart = performance.now();
      let didWork = false;

      // Keep UI fluid by capping each background preload slice to ~5ms
      while (performance.now() - sliceStart < 5) {
        let seedToBuild: number | null = null;

        // Priority 1: any skipped/deferred QR codes so they appear as soon as possible
        for (let i = 0; i < deferredQueueRef.current.length; i++) {
          const s = deferredQueueRef.current[i];
          if (!matrixCacheRef.current.has(s)) {
            seedToBuild = s;
            break;
          }
        }

        // Priority 2: upcoming QR codes ahead of the playhead
        if (seedToBuild === null) {
          for (let i = 0; i < pendingQueueRef.current.length; i++) {
            const s = pendingQueueRef.current[i];
            if (!matrixCacheRef.current.has(s)) {
              seedToBuild = s;
              break;
            }
          }
        }

        // Priority 3: trailing repair padding seeds for the final frame
        if (seedToBuild === null) {
          for (let r = 0; r < 4; r++) {
            const s = encoder.totalBlocks + r;
            if (!matrixCacheRef.current.has(s)) {
              seedToBuild = s;
              break;
            }
          }
        }

        if (seedToBuild === null) break;
        ensureQRMatrixLoaded(encoder, seedToBuild);
        didWork = true;
      }

      if (!cancelled && didWork) {
        timerId = window.setTimeout(runSlice, 4);
      }
    };

    timerId = window.setTimeout(runSlice, 0);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [
    mode,
    preparedFile,
    sessionId,
    qrVersion,
    ecLevel,
    retransmitBlocks,
    isPlaying,
    ensureQRMatrixLoaded,
  ]);

  // Acquire Screen Wake Lock on iPad while transmitting or exporting video
  useEffect(() => {
    const requestWakeLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: {
            request: (type: 'screen') => Promise<{release: () => Promise<void>}>;
          };
        };
        if ((isPlaying || isExportingVideo) && nav.wakeLock) {
          wakeLockRef.current = await nav.wakeLock.request('screen');
        }
      } catch {
        // Optional
      }
    };
    const releaseWakeLock = async () => {
      if (wakeLockRef.current) {
        try {
          await wakeLockRef.current.release();
        } catch {
          // ignore
        }
        wakeLockRef.current = null;
      }
    };

    const shouldKeepAwake = isPlaying || isExportingVideo;
    if (shouldKeepAwake) void requestWakeLock();
    else void releaseWakeLock();

    return () => {
      void releaseWakeLock();
    };
  }, [isPlaying, isExportingVideo]);

  // Abort any in-flight video export on unmount
  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort();
    };
  }, []);

  // Precision FPS single-pass transmission loop (auto-stops once all QR codes are shown)
  useEffect(() => {
    if (!isPlaying || !encoderRef.current) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      setActualFps(0);
      return;
    }

    const encoder = encoderRef.current;
    const frameIntervalMs = 1000 / fps;
    let lastDrawTime = performance.now() - frameIntervalMs; // Render first frame immediately on Play
    let fpsCounterStart = performance.now();
    let framesSinceMeasure = 0;

    const tick = (now: number) => {
      const elapsed = now - lastDrawTime;
      if (elapsed >= frameIntervalMs) {
        lastDrawTime = now - (elapsed % frameIntervalMs);
        if (encoderRef.current === encoder) {
          const step = stepPassFrame(encoder);
          if (step.rendered) {
            framesSinceMeasure++;
          }
          if (step.completed) {
            setIsPlaying(false);
            setPassCompleted(true);
            return;
          }
        }
      }

      if (now - fpsCounterStart >= 500) {
        const measured = (framesSinceMeasure * 1000) / (now - fpsCounterStart);
        setActualFps(Math.round(measured * 10) / 10);
        fpsCounterStart = now;
        framesSinceMeasure = 0;
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [isPlaying, fps, stepPassFrame]);

  const handleLoadFileBytes = async (
    name: string,
    mimeType: string,
    rawBytes: Uint8Array
  ) => {
    setErrorMessage(null);
    setIsPlaying(false);
    setIsCompressing(true);
    try {
      const packed = await packFileEnvelope(name, mimeType, rawBytes);
      setPreparedFile({
        ...packed,
        name,
        mimeType: mimeType || 'application/octet-stream',
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : 'Failed to compress and prepare file.'
      );
    } finally {
      setIsCompressing(false);
    }
  };

  const handleFileSelected = async (file: File | null | undefined) => {
    if (!file) return;
    if (file.size === 0) {
      setErrorMessage('Selected file is empty (0 bytes).');
      return;
    }
    const buf = await file.arrayBuffer();
    await handleLoadFileBytes(file.name, file.type, new Uint8Array(buf));
  };

  const handleClearFile = () => {
    exportAbortRef.current?.abort();
    setIsExportingVideo(false);
    setExportProgress(null);
    setExportPanelOpen(false);
    setLastExportedVideo(null);
    setExportError(null);
    setIsPlaying(false);
    setIsFullscreenStage(false);
    setPreparedFile(null);
    setRetransmitBlocks(null);
    setShownCount(0);
    setDeferredCount(0);
    setPassCompleted(false);
    setErrorMessage(null);
  };

  const handleTogglePlay = () => {
    if (!encoderRef.current || isExportingVideo) return;
    if (isPlaying) {
      setIsPlaying(false);
      return;
    }
    if (passCompleted || !hasStartedPassRef.current) {
      resetPassQueues(encoderRef.current, undefined, false);
      hasStartedPassRef.current = true;
    }
    setIsPlaying(true);
  };

  const handleReplayPass = () => {
    if (!encoderRef.current || isExportingVideo) return;
    resetPassQueues(encoderRef.current, undefined, false);
    hasStartedPassRef.current = true;
    setIsPlaying(true);
  };

  const handleResetStream = () => {
    if (!encoderRef.current || isExportingVideo) return;
    setIsPlaying(false);
    encoderRef.current.clearRetransmitBlocks();
    encoderRef.current.reset();
    setRetransmitBlocks(null);
    resetPassQueues(encoderRef.current, null, true);
  };

  const handleStartVideoExport = async () => {
    const canvas = canvasRef.current;
    const encoder = encoderRef.current;
    if (!canvas || !encoder || !preparedFile || isExportingVideo) return;

    setExportError(null);
    setLastExportedVideo(null);
    setIsPlaying(false);

    // Build deterministic ordered seed sequence for the exported video
    const activeRetransmit = encoder.getRetransmitBlocks();
    const totalFrames = exportPlan.totalFrames;
    const exportSeeds: number[] = [];
    if (activeRetransmit && activeRetransmit.length > 0) {
      const needed = totalFrames * dropletsPerFrame;
      for (let i = 0; i < needed; i++) {
        exportSeeds.push(activeRetransmit[i % activeRetransmit.length]);
      }
    } else {
      const needed = totalFrames * dropletsPerFrame;
      for (let i = 0; i < needed; i++) {
        exportSeeds.push(i);
      }
    }

    const abortController = new AbortController();
    exportAbortRef.current = abortController;
    setIsExportingVideo(true);
    setExportProgress({current: 0, total: totalFrames});

    try {
      const result = await exportOpticalCanvasVideo({
        canvas,
        fps,
        totalFrames,
        drawFrame: (frameIndex) => {
          const progressFraction = (frameIndex + 1) / Math.max(1, totalFrames);
          const baseIdx = frameIndex * dropletsPerFrame;
          if (preset === 'qr4') {
            const mats: PrebuiltQRMatrix[] = [];
            for (let s = 0; s < 4; s++) {
              const m = ensureQRMatrixLoaded(encoder, exportSeeds[baseIdx + s]);
              if (m) mats.push(m);
            }
            if (mats.length === 4) {
              renderQuadQRMatricesToCanvas(
                canvas,
                [mats[0], mats[1], mats[2], mats[3]],
                {canvasBg, progressFraction}
              );
            } else {
              const p0 = encoder.getDropletForSeed(exportSeeds[baseIdx]).packet;
              const p1 = encoder.getDropletForSeed(exportSeeds[baseIdx + 1]).packet;
              const p2 = encoder.getDropletForSeed(exportSeeds[baseIdx + 2]).packet;
              const p3 = encoder.getDropletForSeed(exportSeeds[baseIdx + 3]).packet;
              renderQuadQRDropletsToCanvas(canvas, [p0, p1, p2, p3], {
                version: qrVersion,
                ecLevel,
                canvasBg,
                progressFraction,
              });
            }
          } else if (preset === 'qr2') {
            const m0 = ensureQRMatrixLoaded(encoder, exportSeeds[baseIdx]);
            const m1 = ensureQRMatrixLoaded(encoder, exportSeeds[baseIdx + 1]);
            if (m0 && m1) {
              renderDualQRMatricesToCanvas(canvas, [m0, m1], {
                canvasBg,
                progressFraction,
              });
            } else {
              const p0 = encoder.getDropletForSeed(exportSeeds[baseIdx]).packet;
              const p1 = encoder.getDropletForSeed(exportSeeds[baseIdx + 1]).packet;
              renderDualQRDropletsToCanvas(canvas, p0, p1, {
                version: qrVersion,
                ecLevel,
                canvasBg,
                progressFraction,
              });
            }
          } else {
            const {packet} = encoder.getDropletForSeed(exportSeeds[baseIdx]);
            renderCimbarDropletToCanvas(canvas, packet, {
              gridSize: cimbarGrid,
              ecLevel: ecLevel as CimbarECLevel,
              canvasBg,
              progressFraction,
            });
          }
        },
        onProgress: (current, total) => {
          setExportProgress({current, total});
        },
        signal: abortController.signal,
      });

      const safeBaseName = preparedFile.name
        .replace(/\.[^/.]+$/, '')
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        .slice(0, 48);
      const modeTag =
        preset === 'qr4'
          ? 'quad-qr'
          : preset === 'qr2'
            ? 'dual-qr'
            : 'cimbar';
      const retransmitTag =
        retransmitBlocks && retransmitBlocks.length > 0 ? '-missing' : '';
      const fileName = `${safeBaseName || 'optilink'}-${modeTag}${retransmitTag}-${fps}fps.${result.extension}`;

      setLastExportedVideo({
        blob: result.blob,
        fileName,
        durationSec: result.durationSec,
        extension: result.extension.toUpperCase(),
      });
      triggerVideoDownload(result.blob, fileName);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setExportError(
          err instanceof Error
            ? err.message
            : 'Failed to export optical video.'
        );
      }
    } finally {
      exportAbortRef.current = null;
      setIsExportingVideo(false);
      setExportProgress(null);
      if (encoderRef.current) {
        resetPassQueues(encoderRef.current, undefined, true);
      }
    }
  };

  const handleCancelVideoExport = () => {
    exportAbortRef.current?.abort();
  };

  const handleFeedbackScanned = (feedback: MissingFeedbackPacket) => {
    setScannerOpen(false);
    if (!encoderRef.current) return;
    if (feedback.missingIndices.length === 0) {
      return;
    }
    encoderRef.current.setRetransmitBlocks(feedback.missingIndices);
    setRetransmitBlocks(feedback.missingIndices);
    resetPassQueues(encoderRef.current, feedback.missingIndices, false);
    hasStartedPassRef.current = true;
    // Automatically start transmitting exclusively the missed blocks!
    setIsPlaying(true);
  };

  const handleExitRetransmitMode = () => {
    if (!encoderRef.current) return;
    setIsPlaying(false);
    encoderRef.current.clearRetransmitBlocks();
    setRetransmitBlocks(null);
    resetPassQueues(encoderRef.current, null, true);
  };

  const savingsPercent = preparedFile
    ? Math.round(
        (1 - preparedFile.compressedSize / Math.max(1, preparedFile.originalSize)) *
          100
      )
    : 0;

  const donePercent =
    targetPassTotal > 0
      ? Math.min(100, Math.round((shownCount / targetPassTotal) * 100))
      : 0;

  return (
    <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:py-6">
      <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-[380px_1fr]">
        {/* Left Control Column */}
        <section className="flex flex-col justify-between gap-5 rounded-2xl border border-slate-200 bg-white p-5">
          <div className="space-y-5">
            {/* File Dropzone */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <label className="text-sm font-semibold text-slate-950">
                  Source File
                </label>
                {preparedFile && (
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="text-xs font-medium text-sky-700 hover:text-sky-800"
                    >
                      Replace file
                    </button>
                    <button
                      type="button"
                      onClick={handleClearFile}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 hover:text-rose-600"
                    >
                      <X className="h-3.5 w-3.5" />
                      <span>Remove</span>
                    </button>
                  </div>
                )}
              </div>

              <input
                ref={fileInputRef}
                type="file"
                className="hidden"
                onChange={(e) => {
                  void handleFileSelected(e.target.files?.[0]);
                  e.target.value = '';
                }}
              />

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDragging(true);
                }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  void handleFileSelected(e.dataTransfer.files?.[0]);
                }}
                onClick={() => {
                  if (!preparedFile) fileInputRef.current?.click();
                }}
                className={`rounded-xl border border-dashed p-4 transition-colors ${
                  isDragging
                    ? 'border-sky-500 bg-sky-50/70'
                    : preparedFile
                      ? 'border-slate-200 bg-slate-50/70'
                      : 'cursor-pointer border-slate-300 bg-slate-50 hover:border-slate-400 hover:bg-slate-100/70'
                }`}
              >
                {isCompressing ? (
                  <div className="py-5 text-center">
                    <p className="text-sm font-medium text-slate-900">
                      Compressing (GZIP) &amp; hashing SHA-256...
                    </p>
                  </div>
                ) : preparedFile ? (
                  <div className="space-y-2">
                    <p
                      className="truncate text-sm font-semibold text-slate-950"
                      title={preparedFile.name}
                    >
                      {preparedFile.name}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-xs tabular-nums text-slate-600">
                      <span>{formatBytes(preparedFile.originalSize)}</span>
                      <span aria-hidden="true">→</span>
                      <span className="font-medium text-slate-900">
                        {formatBytes(preparedFile.compressedSize)} GZIP
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {savingsPercent >= 0
                          ? `${savingsPercent}% smaller`
                          : 'incompressible'}
                      </span>
                    </div>
                    <p className="truncate font-mono text-[11px] text-slate-500">
                      SHA-256 {preparedFile.sha256.slice(0, 24)}…
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center py-5 text-center">
                    <FileUp className="mb-2.5 h-6 w-6 text-slate-400" />
                    <p className="text-sm font-medium text-slate-900">
                      Drag &amp; drop any file here
                    </p>
                    <p className="mt-1 text-xs text-slate-500">
                      Auto-GZIP compressed · Optimized for 1–10 MB transfers
                    </p>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                      className="mt-3.5 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-slate-950 px-4 py-2 text-xs font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 active:scale-[0.98]"
                    >
                      <FileUp className="h-4 w-4 shrink-0" />
                      <span>Choose File</span>
                    </button>
                  </div>
                )}
              </div>

              {errorMessage && (
                <p className="mt-2 text-xs font-medium text-rose-600">
                  {errorMessage}
                </p>
              )}
            </div>

            {/* Optical Encoding Mode Selector (Dual 2x QR / Quad 4x QR / Cimbar RS) */}
            <div className="space-y-2 border-t border-slate-100 pt-4">
              <span className="block text-sm font-semibold text-slate-950">
                Optical Encoding Mode
              </span>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  disabled={isExportingVideo}
                  onClick={() => setPreset('qr2')}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50 sm:text-sm ${
                    preset === 'qr2'
                      ? 'bg-white text-slate-950 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <QrCode className="h-3.5 w-3.5 shrink-0" />
                  <span>Dual 2×</span>
                </button>
                <button
                  type="button"
                  disabled={isExportingVideo}
                  onClick={() => {
                    setPreset('qr4');
                    if (qrVersion > 20) setQrVersion(18);
                  }}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50 sm:text-sm ${
                    preset === 'qr4'
                      ? 'bg-white text-slate-950 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Grid2x2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Quad 4×</span>
                </button>
                <button
                  type="button"
                  disabled={isExportingVideo}
                  onClick={() => setPreset('cimbar')}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-50 sm:text-sm ${
                    preset === 'cimbar'
                      ? 'bg-white text-slate-950 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Grid2x2 className="h-3.5 w-3.5 shrink-0" />
                  <span>Cimbar</span>
                </button>
              </div>
              <p className="text-xs text-slate-500">
                {preset === 'qr2'
                  ? 'Simultaneous 2-QR side-by-side frames · 2× optical throughput'
                  : preset === 'qr4'
                    ? 'Simultaneous 2×2 Quad-QR grid · 4 independent QR codes per frame'
                    : `8-color + micro-glyph matrix · Interleaved RS-${getCimbarRSParityBytes(ecLevel as CimbarECLevel)} FEC`}
              </p>
            </div>

            {/* Frame Rate Slider (10 - 30 FPS) */}
            <div className="space-y-2.5">
              <div className="flex items-baseline justify-between">
                <label
                  htmlFor="fps-slider"
                  className="text-sm font-medium text-slate-800"
                >
                  Frame Rate
                </label>
                <span className="font-mono text-sm font-semibold tabular-nums text-slate-950">
                  {fps}{' '}
                  <span className="text-xs font-normal text-slate-500">FPS</span>
                </span>
              </div>
              <input
                id="fps-slider"
                type="range"
                min={10}
                max={30}
                step={1}
                disabled={isExportingVideo}
                value={fps}
                onChange={(e) => setFps(Number(e.target.value))}
                className="optical-slider w-full disabled:opacity-50"
              />
              <div className="grid grid-cols-4 gap-1.5">
                {FPS_PRESETS.map((fpsOption) => (
                  <button
                    key={fpsOption}
                    type="button"
                    disabled={isExportingVideo}
                    onClick={() => setFps(fpsOption)}
                    className={`min-h-[36px] rounded-lg border font-mono text-xs font-medium tabular-nums transition-colors disabled:opacity-50 ${
                      fps === fpsOption
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
                    }`}
                  >
                    {fpsOption} fps
                  </button>
                ))}
              </div>
            </div>

            {/* Density / Grid Size */}
            {mode === 'qr' ? (
              <div className="space-y-2">
                <div className="flex items-baseline justify-between">
                  <label
                    htmlFor="qr-version-slider"
                    className="text-sm font-medium text-slate-800"
                  >
                    QR Density (Each QR)
                  </label>
                  <span className="font-mono text-sm font-semibold tabular-nums text-slate-950">
                    {qrCount}× V{qrVersion}{' '}
                    <span className="text-xs font-normal text-slate-500">
                      ({getQRModuleCount(qrVersion)}²)
                    </span>
                  </span>
                </div>
                <input
                  id="qr-version-slider"
                  type="range"
                  min={10}
                  max={40}
                  step={1}
                  disabled={isExportingVideo}
                  value={qrVersion}
                  onChange={(e) => setQrVersion(Number(e.target.value))}
                  className="optical-slider w-full disabled:opacity-50"
                />
                <div className="flex justify-between font-mono text-[11px] tabular-nums text-slate-500">
                  <span>V10 · Fast lock</span>
                  <span>{formatBytes(blockPayloadBytes * qrCount)} / frame</span>
                  <span>V40 · Max</span>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <div className="flex items-baseline justify-between">
                  <span className="text-sm font-medium text-slate-800">
                    Cimbar Grid Density
                  </span>
                  <span className="font-mono text-xs tabular-nums text-slate-600">
                    {formatBytes(blockPayloadBytes)} / frame
                  </span>
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {CIMBAR_GRID_SIZES.map((gs) => (
                    <button
                      key={gs}
                      type="button"
                      disabled={isExportingVideo}
                      onClick={() => setCimbarGrid(gs)}
                      className={`min-h-[40px] rounded-lg border font-mono text-xs font-medium tabular-nums transition-colors disabled:opacity-50 ${
                        cimbarGrid === gs
                          ? 'border-slate-900 bg-slate-900 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-slate-300'
                      }`}
                    >
                      {gs}²
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Error Correction & Stage Backdrop */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-600">
                  Error Correction
                </span>
                <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
                  {(['L', 'M'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      disabled={isExportingVideo}
                      onClick={() => setEcLevel(lvl)}
                      className={`min-h-[38px] rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 ${
                        ecLevel === lvl
                          ? 'bg-white text-slate-950 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      Level {lvl}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-slate-600">
                  Canvas Backdrop
                </span>
                <div className="grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1">
                  <button
                    type="button"
                    disabled={isExportingVideo}
                    onClick={() => setCanvasBg('light')}
                    className={`min-h-[38px] rounded-lg text-xs font-medium transition-colors disabled:opacity-50 ${
                      canvasBg === 'light'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    White
                  </button>
                  <button
                    type="button"
                    disabled={isExportingVideo}
                    onClick={() => setCanvasBg('dark')}
                    className={`min-h-[38px] rounded-lg text-xs font-medium transition-colors disabled:opacity-50 ${
                      canvasBg === 'dark'
                        ? 'bg-white text-slate-950 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Dark
                  </button>
                </div>
              </div>
            </div>

            {/* Throughput Summary */}
            <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-xl border border-slate-200 bg-slate-50 py-2.5 text-center">
              <div className="px-2">
                <p className="text-[11px] text-slate-500">
                  {retransmitBlocks ? 'Missing Only' : 'Blocks (K)'}
                </p>
                <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-950">
                  {preparedFile
                    ? retransmitBlocks
                      ? retransmitBlocks.length
                      : totalBlocks
                    : '—'}
                </p>
              </div>
              <div className="px-2">
                <p className="text-[11px] text-slate-500">Optical Rate</p>
                <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-950">
                  {theoreticalKBps.toFixed(1)} KB/s
                </p>
              </div>
              <div className="px-2">
                <p className="text-[11px] text-slate-500">Est. Time</p>
                <p className="mt-0.5 font-mono text-sm font-semibold tabular-nums text-slate-950">
                  {preparedFile ? `~${estimatedSeconds}s` : '—'}
                </p>
              </div>
            </div>
          </div>

          {/* Primary Play/Pause, Reset, Download Video & Missing-Block Return QR Controls */}
          <div className="space-y-2.5 border-t border-slate-100 pt-4">
            <div className="flex gap-2.5">
              <button
                type="button"
                disabled={!preparedFile || isExportingVideo}
                onClick={handleTogglePlay}
                className={`flex min-h-[48px] flex-1 items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold whitespace-nowrap transition-colors active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 ${
                  isPlaying
                    ? 'bg-amber-600 text-white hover:bg-amber-700'
                    : 'bg-sky-600 text-white hover:bg-sky-700'
                }`}
              >
                {isPlaying ? (
                  <>
                    <Pause className="h-4 w-4 shrink-0" />
                    <span>Pause Stream</span>
                  </>
                ) : (
                  <>
                    <Play className="h-4 w-4 shrink-0" />
                    <span>
                      {passCompleted
                        ? 'Replay Pass'
                        : shownCount > 0 && shownCount < targetPassTotal
                          ? 'Resume Transmission'
                          : retransmitBlocks
                            ? 'Send Missing Blocks'
                            : 'Start Transmission'}
                    </span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={!preparedFile || isExportingVideo}
                onClick={handleResetStream}
                aria-label="Reset fountain stream"
                title="Reset fountain stream"
                className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RotateCcw className="h-4 w-4" />
              </button>
            </div>

            {/* Download Optical QR Video Panel Trigger & Drawer */}
            <div className="space-y-2">
              <button
                type="button"
                disabled={!preparedFile || !videoExportSupported}
                onClick={() => {
                  if (isExportingVideo) {
                    handleCancelVideoExport();
                  } else {
                    setExportPanelOpen((prev) => !prev);
                  }
                }}
                className={`flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border px-4 py-2 text-xs font-semibold whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                  isExportingVideo
                    ? 'border-rose-300 bg-rose-50 text-rose-700 hover:bg-rose-100'
                    : exportPanelOpen
                      ? 'border-sky-300 bg-sky-50 text-sky-900 hover:bg-sky-100/80'
                      : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50'
                }`}
              >
                {isExportingVideo ? (
                  <>
                    <Square className="h-3.5 w-3.5 shrink-0 fill-current" />
                    <span>
                      Cancel Recording (
                      {exportProgress
                        ? `${Math.round((exportProgress.current / Math.max(1, exportProgress.total)) * 100)}%`
                        : '0%'}
                      )
                    </span>
                  </>
                ) : (
                  <>
                    <Film className="h-4 w-4 shrink-0 text-sky-600" />
                    <span>
                      {mode === 'qr'
                        ? 'Download QR Code Video'
                        : 'Download Cimbar Video'}
                    </span>
                  </>
                )}
              </button>

              {exportPanelOpen && preparedFile && !isExportingVideo && (
                <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50 p-3">
                  {!retransmitBlocks && (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] font-medium text-slate-600">
                        <span>Fountain Redundancy</span>
                        <span className="font-mono text-slate-500">
                          {videoFormat?.label ?? 'Video'}
                        </span>
                      </div>
                      <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-200/70 p-0.5">
                        {(
                          [
                            {val: 1, label: '1.0× Exact'},
                            {val: 1.35, label: '1.35× Safe'},
                            {val: 1.75, label: '1.75× Lossy'},
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.val}
                            type="button"
                            onClick={() => setVideoRedundancy(opt.val)}
                            className={`min-h-[34px] rounded-md px-1.5 text-[11px] font-semibold transition-colors ${
                              videoRedundancy === opt.val
                                ? 'bg-white text-slate-950 shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="flex items-center justify-between font-mono text-[11px] tabular-nums text-slate-600">
                    <span>{exportPlan.totalFrames} frames @ {fps} fps</span>
                    <span>
                      {exportPlan.durationSec < 10
                        ? `${exportPlan.durationSec.toFixed(1)}s`
                        : `${Math.ceil(exportPlan.durationSec)}s`}{' '}
                      video
                    </span>
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleStartVideoExport()}
                    className="flex min-h-[42px] w-full items-center justify-center gap-2 rounded-lg bg-slate-950 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-slate-800 active:scale-[0.98]"
                  >
                    <Download className="h-3.5 w-3.5 shrink-0" />
                    <span>
                      Record &amp; Save .
                      {(videoFormat?.extension ?? 'mp4').toUpperCase()}
                    </span>
                  </button>
                </div>
              )}

              {exportError && (
                <p className="text-xs font-medium text-rose-600">
                  {exportError}
                </p>
              )}

              {lastExportedVideo && !isExportingVideo && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-950">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                    <span className="truncate font-medium">
                      Saved {lastExportedVideo.extension} (
                      {lastExportedVideo.durationSec.toFixed(1)}s)
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        triggerVideoDownload(
                          lastExportedVideo.blob,
                          lastExportedVideo.fileName
                        )
                      }
                      className="rounded-md bg-emerald-700 px-2 py-1 text-[11px] font-semibold text-white hover:bg-emerald-800"
                    >
                      Save Again
                    </button>
                    <button
                      type="button"
                      aria-label="Dismiss saved video notice"
                      onClick={() => setLastExportedVideo(null)}
                      className="rounded-md p-1 text-emerald-800 hover:bg-emerald-100"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Scan Receiver's Missing-Block Feedback QR */}
            <button
              type="button"
              disabled={!preparedFile || isExportingVideo}
              onClick={() => {
                setIsPlaying(false);
                setScannerOpen(true);
              }}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold text-slate-800 whitespace-nowrap transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <ScanQrCode className="h-4 w-4 shrink-0 text-sky-600" />
              <span>Scan Missing-Block Return QR</span>
            </button>
          </div>
        </section>

        {/* Right High-Contrast Optical Canvas Stage */}
        <section
          className={
            isFullscreenStage
              ? `fixed inset-0 z-50 flex flex-col items-center justify-center p-4 ${
                  canvasBg === 'dark' ? 'bg-[#090b10]' : 'bg-white'
                }`
              : `flex flex-col rounded-2xl border border-slate-200 p-4 sm:p-5 ${
                  canvasBg === 'dark'
                    ? 'bg-[#090b10] text-slate-100'
                    : 'bg-white text-slate-900'
                }`
          }
        >
          {/* Live Video Recording Banner when exporting */}
          {isExportingVideo && exportProgress && (
            <div
              className={`mb-3 w-full space-y-2 rounded-xl border border-sky-300 bg-sky-50 px-3.5 py-2.5 text-sky-950 ${
                isFullscreenStage ? 'max-w-[92vw]' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-xs font-semibold">
                <span className="flex items-center gap-2">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                  <span>
                    Recording Optical Video · Frame{' '}
                    <span className="font-mono tabular-nums">
                      {exportProgress.current}/{exportProgress.total}
                    </span>{' '}
                    (
                    <span className="font-mono tabular-nums">
                      {Math.round(
                        (exportProgress.current /
                          Math.max(1, exportProgress.total)) *
                          100
                      )}
                      %
                    </span>
                    )
                  </span>
                </span>
                <button
                  type="button"
                  onClick={handleCancelVideoExport}
                  className="rounded-lg bg-sky-950/10 px-2.5 py-1 text-xs font-semibold text-sky-950 hover:bg-sky-950/15"
                >
                  Cancel
                </button>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-sky-200">
                <div
                  className="h-full bg-sky-600 transition-all duration-150"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (exportProgress.current /
                          Math.max(1, exportProgress.total)) *
                          100
                      )
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Exclusive Retransmit Banner when active */}
          {retransmitBlocks && retransmitBlocks.length > 0 && (
            <div
              className={`mb-3 flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-amber-950 ${
                isFullscreenStage ? 'max-w-[92vw]' : ''
              }`}
            >
              <span className="text-xs font-semibold">
                Exclusive Missing-Block Mode · Transmitting only{' '}
                <span className="font-mono tabular-nums">
                  {retransmitBlocks.length}
                </span>{' '}
                missed {retransmitBlocks.length === 1 ? 'block' : 'blocks'}
              </span>
              <button
                type="button"
                disabled={isExportingVideo}
                onClick={handleExitRetransmitMode}
                className="rounded-lg bg-amber-950/10 px-2.5 py-1 text-xs font-semibold text-amber-950 hover:bg-amber-950/15 disabled:opacity-50"
              >
                Return to Full Stream
              </button>
            </div>
          )}

          {/* Pass Complete Banner (stops cleanly instead of endlessly repeating) */}
          {passCompleted && !isPlaying && !isExportingVideo && preparedFile && (
            <div
              className={`mb-3 flex w-full flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2.5 text-emerald-950 ${
                isFullscreenStage ? 'max-w-[92vw]' : ''
              }`}
            >
              <span className="flex items-center gap-2 text-xs font-semibold">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                <span>
                  Pass complete ·{' '}
                  <span className="font-mono tabular-nums">
                    {shownCount} / {targetPassTotal}
                  </span>{' '}
                  {mode === 'qr' ? 'QR codes' : 'frames'} shown
                </span>
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setScannerOpen(true)}
                  className="rounded-lg bg-emerald-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-emerald-800"
                >
                  Scan Return QR
                </button>
                <button
                  type="button"
                  onClick={handleReplayPass}
                  className="rounded-lg bg-emerald-950/10 px-2.5 py-1 text-xs font-semibold text-emerald-950 hover:bg-emerald-950/15"
                >
                  Replay
                </button>
              </div>
            </div>
          )}

          {/* Stage Top Strip: clear done / total QR code count */}
          <div
            className={`mb-3 flex w-full items-center justify-between gap-4 ${
              isFullscreenStage ? 'max-w-[92vw]' : ''
            }`}
          >
            <div
              className={`flex flex-wrap items-center gap-x-2.5 gap-y-1 font-mono text-xs tabular-nums ${
                canvasBg === 'dark' ? 'text-slate-300' : 'text-slate-600'
              }`}
            >
              {preparedFile ? (
                <>
                  <span
                    className={`font-semibold ${
                      canvasBg === 'dark' ? 'text-white' : 'text-slate-950'
                    }`}
                  >
                    {shownCount} / {targetPassTotal}{' '}
                    {retransmitBlocks
                      ? mode === 'qr'
                        ? 'missing QR codes'
                        : 'missing frames'
                      : mode === 'qr'
                        ? 'QR codes'
                        : 'frames'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{donePercent}%</span>
                  {deferredCount > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-amber-500">
                        {deferredCount} queued later
                      </span>
                    </>
                  )}
                  {passCompleted && !isPlaying && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="font-semibold text-emerald-600">
                        Complete
                      </span>
                    </>
                  )}
                  {isPlaying && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="text-sky-500">
                        {actualFps.toFixed(1)} fps
                      </span>
                    </>
                  )}
                </>
              ) : (
                <span className="font-semibold">
                  {mode === 'qr' ? '0 / 0 QR codes' : '0 / 0 frames'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              {isFullscreenStage && preparedFile && (
                <>
                  <button
                    type="button"
                    disabled={isExportingVideo}
                    onClick={() => {
                      setIsPlaying(false);
                      setScannerOpen(true);
                    }}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 whitespace-nowrap hover:bg-slate-100 disabled:opacity-45"
                  >
                    <ScanQrCode className="h-3.5 w-3.5 text-sky-600" />
                    <span>Scan Return QR</span>
                  </button>
                  <button
                    type="button"
                    disabled={isExportingVideo}
                    onClick={handleTogglePlay}
                    className="flex min-h-[40px] items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-45"
                  >
                    {isPlaying ? (
                      <Pause className="h-3.5 w-3.5" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {isPlaying
                        ? 'Pause'
                        : passCompleted
                          ? 'Replay'
                          : 'Play'}
                    </span>
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={!preparedFile}
                onClick={() => setIsFullscreenStage((prev) => !prev)}
                className={`flex min-h-[40px] items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-40 ${
                  canvasBg === 'dark'
                    ? 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                    : 'border-slate-200 bg-slate-50 text-slate-700 hover:bg-slate-100'
                }`}
              >
                {isFullscreenStage ? (
                  <>
                    <Minimize2 className="h-3.5 w-3.5" />
                    <span>Exit Full Stage</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="h-3.5 w-3.5" />
                    <span>Full Stage</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Centered High-Contrast Optical Canvas (2:1 Dual-QR, 1:1 Quad-QR, or 1:1 Cimbar) */}
          <div className="flex flex-1 items-center justify-center">
            {preparedFile ? (
              <div
                className={
                  preset === 'qr2'
                    ? `relative aspect-[1600/840] w-full ${
                        isFullscreenStage
                          ? 'max-w-[min(94vw,155vh)]'
                          : 'max-w-[860px]'
                      }`
                    : `relative aspect-square w-full ${
                        isFullscreenStage
                          ? 'max-w-[min(86vh,86vw)]'
                          : 'max-w-[min(70vh,660px)]'
                      }`
                }
              >
                <canvas
                  ref={canvasRef}
                  width={
                    preset === 'qr2'
                      ? DUAL_QR_WIDTH
                      : preset === 'qr4'
                        ? QUAD_QR_SIZE
                        : CIMBAR_SIZE
                  }
                  height={
                    preset === 'qr2'
                      ? DUAL_QR_HEIGHT
                      : preset === 'qr4'
                        ? QUAD_QR_SIZE
                        : CIMBAR_SIZE
                  }
                  className="pixelated-canvas h-full w-full rounded-lg"
                />
              </div>
            ) : (
              <div
                className={`flex aspect-[4/3] w-full max-w-[520px] flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center ${
                  canvasBg === 'dark'
                    ? 'border-slate-800 bg-slate-950/60 text-slate-400'
                    : 'border-slate-200 bg-slate-50/70 text-slate-500'
                }`}
              >
                <QrCode className="mb-3 h-10 w-10 opacity-40" />
                <p
                  className={`text-base font-medium ${
                    canvasBg === 'dark' ? 'text-slate-200' : 'text-slate-800'
                  }`}
                >
                  Optical Projection Stage
                </p>
                <p className="mt-1.5 max-w-xs text-sm">
                  Upload any file to stream Dual 2× / Quad 4× QR frames, RS-protected Cimbar, or export as an offline video.
                </p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="mt-5 inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-sky-700 active:scale-[0.98]"
                >
                  <FileUp className="h-4 w-4 shrink-0" />
                  <span>Upload File</span>
                </button>
              </div>
            )}
          </div>
        </section>
      </div>

      {/* Sender's Return-Channel Missing-Block QR Scanner */}
      <FeedbackQRScannerModal
        open={scannerOpen}
        expectedSessionId={sessionId}
        expectedTotalBlocks={totalBlocks}
        onClose={() => setScannerOpen(false)}
        onScanned={handleFeedbackScanned}
      />
    </div>
  );
};
