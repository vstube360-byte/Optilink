import React, {useCallback, useEffect, useRef, useState} from 'react';
import {
  AlertTriangle,
  Camera,
  CameraOff,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Download,
  Film,
  Grid2x2,
  Lock,
  QrCode,
  RotateCcw,
  SendToBack,
  Square,
  Sun,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import {
  formatBytes,
  unpackFileEnvelope,
  type UnpackedFileResult,
} from '../lib/cryptoCompression';
import {
  type DecoderProgress,
  encodeMissingFeedbackQRs,
  type MissingFeedbackQRPage,
  type OpticalMode,
} from '../lib/fountain';
import {renderFeedbackQRToCanvas} from '../lib/qrCodec';
import type {
  WorkerInboundMessage,
  WorkerOutboundMessage,
} from '../workers/decoder.worker';

type CameraPreset = 'sharp' | '4k' | '60fps';
type ReceiveOpticalPreset = 'qr2' | 'qr4' | 'cimbar';

interface CameraStats {
  width: number;
  height: number;
  reportedFps: number;
  measuredFps: number;
  videoModeLocked: boolean;
}

const IS_IOS_WEBKIT =
  typeof navigator !== 'undefined' &&
  (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

interface MissingQRModalData {
  sessionId: number;
  totalBlocks: number;
  missingCount: number;
  missingPreview: string;
  pages: MissingFeedbackQRPage[];
  pageIndex: number;
}

type VideoWithRVFC = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    cb: (now: number, metadata: {presentedFrames: number}) => void
  ) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

const EMPTY_PROGRESS: DecoderProgress = {
  sessionId: 0,
  mode: 'qr',
  recoveredBlocks: 0,
  totalBlocks: 0,
  missingCount: 0,
  blockSize: 0,
  compressedLength: 0,
  framesAccepted: 0,
  duplicateFrames: 0,
  pendingEquations: 0,
  complete: false,
  progress: 0,
};

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export const ReceiveView: React.FC = () => {
  const [preset, setPreset] = useState<ReceiveOpticalPreset>('qr2');
  const mode: OpticalMode = preset === 'cimbar' ? 'cimbar' : 'qr';
  const qrCount: 2 | 4 = preset === 'qr4' ? 4 : 2;

  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('sharp');
  const [cameraActive, setCameraActive] = useState<boolean>(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraStats, setCameraStats] = useState<CameraStats | null>(null);
  const [constraintNote, setConstraintNote] = useState<string | null>(null);
  const [zoomRange, setZoomRange] = useState<{min: number; max: number} | null>(
    null
  );
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [rearCameras, setRearCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);

  const [focusLocked, setFocusLocked] = useState<boolean>(false);
  const [exposureLocked, setExposureLocked] = useState<boolean>(false);
  const [tapReticle, setTapReticle] = useState<{
    x: number;
    y: number;
    key: number;
  } | null>(null);

  const [workerInfo, setWorkerInfo] = useState<{
    ready: boolean;
    zxingWasmReady: boolean;
    offscreenCanvasSupported: boolean;
  }>({ready: false, zxingWasmReady: false, offscreenCanvasSupported: false});

  const [progress, setProgress] = useState<DecoderProgress>(EMPTY_PROGRESS);
  const [decodeMs, setDecodeMs] = useState<number>(0);
  const [activeEngine, setActiveEngine] = useState<string>('standby');
  const [effectiveKBps, setEffectiveKBps] = useState<number>(0);
  const [elapsedSec, setElapsedSec] = useState<number>(0);
  const [quadLocked, setQuadLocked] = useState<
    [boolean, boolean, boolean, boolean]
  >([false, false, false, false]);
  const [rsCorrectedTotal, setRsCorrectedTotal] = useState<number>(0);

  const [recoveredFile, setRecoveredFile] = useState<UnpackedFileResult | null>(
    null
  );
  const [reconstructError, setReconstructError] = useState<string | null>(null);

  // Return-Channel Missing-Block QR Modal state
  const [missingQRModal, setMissingQRModal] =
    useState<MissingQRModalData | null>(null);

  const [scanStalled, setScanStalled] = useState<boolean>(false);

  // Uploaded QR/Optical Video Scanning state
  const [videoScanState, setVideoScanState] = useState<{
    fileName: string;
    currentSec: number;
    durationSec: number;
    percent: number;
  } | null>(null);
  const [videoScanError, setVideoScanError] = useState<string | null>(null);

  const videoRef = useRef<VideoWithRVFC | null>(null);
  const videoFileInputRef = useRef<HTMLInputElement | null>(null);
  const feedbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const fallbackCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const workerBusyRef = useRef<boolean>(false);
  const captureLoopRef = useRef<number | null>(null);
  const rvfcHandleRef = useRef<number | null>(null);
  const frameCounterRef = useRef<number>(0);
  const modeRef = useRef<OpticalMode>(mode);
  const qrCountRef = useRef<2 | 4>(qrCount);
  const offscreenSupportedRef = useRef<boolean>(false);
  const sessionStartRef = useRef<number | null>(null);
  const lastBlockActivityRef = useRef<number | null>(null);
  const wakeLockRef = useRef<{release: () => Promise<void>} | null>(null);
  const shouldResumeCameraAfterModalRef = useRef<boolean>(false);

  // Uploaded video scan lifecycle refs
  const videoScanAbortRef = useRef<boolean>(false);
  const videoObjectUrlRef = useRef<string | null>(null);
  const pendingFrameResolveRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    modeRef.current = mode;
    qrCountRef.current = qrCount;
  }, [mode, qrCount]);

  const stopUploadedVideoScan = useCallback(() => {
    videoScanAbortRef.current = true;
    if (pendingFrameResolveRef.current) {
      pendingFrameResolveRef.current();
      pendingFrameResolveRef.current = null;
    }
    if (videoRef.current && !streamRef.current) {
      videoRef.current.pause();
      videoRef.current.removeAttribute('src');
      videoRef.current.load();
    }
    if (videoObjectUrlRef.current) {
      URL.revokeObjectURL(videoObjectUrlRef.current);
      videoObjectUrlRef.current = null;
    }
    workerBusyRef.current = false;
    setVideoScanState(null);
    setQuadLocked([false, false, false, false]);
  }, []);

  const stopCamera = useCallback(() => {
    if (captureLoopRef.current !== null) {
      cancelAnimationFrame(captureLoopRef.current);
      captureLoopRef.current = null;
    }
    if (
      rvfcHandleRef.current !== null &&
      videoRef.current?.cancelVideoFrameCallback
    ) {
      videoRef.current.cancelVideoFrameCallback(rvfcHandleRef.current);
      rvfcHandleRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (wakeLockRef.current) {
      wakeLockRef.current.release().catch(() => {});
      wakeLockRef.current = null;
    }
    setCameraActive(false);
    setCameraStats(null);
    setZoomRange(null);
    setZoomLevel(1);
    setFocusLocked(false);
    setExposureLocked(false);
    setQuadLocked([false, false, false, false]);
  }, []);

  // Render the active compact Return-Channel Feedback QR page onto the modal canvas
  useEffect(() => {
    if (!missingQRModal || !feedbackCanvasRef.current) return;
    const activePage =
      missingQRModal.pages[missingQRModal.pageIndex] ?? missingQRModal.pages[0];
    if (!activePage) return;
    renderFeedbackQRToCanvas(
      feedbackCanvasRef.current,
      activePage.base45Payload
    );
  }, [missingQRModal]);

  // Spawn dedicated Web Worker once on mount
  useEffect(() => {
    const worker = new Worker(
      new URL('../workers/decoder.worker.ts', import.meta.url),
      {type: 'module'}
    );
    workerRef.current = worker;

    worker.onmessage = async (event: MessageEvent<WorkerOutboundMessage>) => {
      const msg = event.data;

      if (msg.type === 'READY') {
        offscreenSupportedRef.current = msg.offscreenCanvasSupported;
        setWorkerInfo({
          ready: true,
          zxingWasmReady: msg.zxingWasmReady,
          offscreenCanvasSupported: msg.offscreenCanvasSupported,
        });
        return;
      }

      if (msg.type === 'MISSING_BLOCKS') {
        if (msg.missingIndices.length === 0 || msg.totalBlocks === 0) return;
        const pages = encodeMissingFeedbackQRs({
          sessionId: msg.sessionId,
          totalBlocks: msg.totalBlocks,
          missingIndices: msg.missingIndices,
        });
        if (pages.length === 0) return;

        const previewList = msg.missingIndices
          .slice(0, 8)
          .map((i) => `#${i + 1}`)
          .join(', ');
        const suffix =
          msg.missingIndices.length > 8
            ? ` +${msg.missingIndices.length - 8} more`
            : '';

        setMissingQRModal({
          sessionId: msg.sessionId,
          totalBlocks: msg.totalBlocks,
          missingCount: msg.missingIndices.length,
          missingPreview: `${previewList}${suffix}`,
          pages,
          pageIndex: 0,
        });
        return;
      }

      if (msg.type === 'FRAME_RESULT') {
        workerBusyRef.current = false;
        setDecodeMs(msg.decodeMs);
        setQuadLocked(
          msg.quadLocked ?? [msg.leftLocked, msg.rightLocked, false, false]
        );
        if (msg.engine !== 'none') {
          setActiveEngine(msg.engine);
        }
        if (msg.rsBytesCorrected > 0) {
          setRsCorrectedTotal((prev) => prev + msg.rsBytesCorrected);
        }

        if (msg.sessionReset) {
          sessionStartRef.current = performance.now();
          lastBlockActivityRef.current = performance.now();
          setScanStalled(false);
          setRecoveredFile(null);
          setReconstructError(null);
          setRsCorrectedTotal(msg.rsBytesCorrected);
          setElapsedSec(0);
          setEffectiveKBps(0);
        } else if (msg.acceptedCount > 0) {
          if (sessionStartRef.current === null) {
            sessionStartRef.current = performance.now();
          }
          lastBlockActivityRef.current = performance.now();
          setScanStalled(false);
        }

        setProgress(msg.progress);

        if (
          sessionStartRef.current !== null &&
          msg.progress.recoveredBlocks > 0
        ) {
          const dtSec = Math.max(
            0.1,
            (performance.now() - sessionStartRef.current) / 1000
          );
          setElapsedSec(dtSec);
          const recoveredBytes =
            msg.progress.recoveredBlocks * msg.progress.blockSize;
          setEffectiveKBps(recoveredBytes / 1024 / dtSec);
        }
        if (pendingFrameResolveRef.current) {
          const resolve = pendingFrameResolveRef.current;
          pendingFrameResolveRef.current = null;
          resolve();
        }
        return;
      }

      if (msg.type === 'TRANSFER_COMPLETE') {
        workerBusyRef.current = false;
        videoScanAbortRef.current = true;
        if (pendingFrameResolveRef.current) {
          const resolve = pendingFrameResolveRef.current;
          pendingFrameResolveRef.current = null;
          resolve();
        }
        setProgress(msg.progress);
        setMissingQRModal(null);
        try {
          const compressed = new Uint8Array(msg.compressedPayload);
          const unpacked = await unpackFileEnvelope(compressed);
          setRecoveredFile(unpacked);
          setReconstructError(
            unpacked.verified
              ? null
              : 'SHA-256 checksum mismatch after reconstruction.'
          );
          stopCamera();
          stopUploadedVideoScan();
        } catch (err) {
          setReconstructError(
            err instanceof Error
              ? err.message
              : 'Failed to decompress reconstructed payload.'
          );
        }
      }
    };

    worker.postMessage({type: 'INIT'} satisfies WorkerInboundMessage);

    return () => {
      stopCamera();
      stopUploadedVideoScan();
      worker.terminate();
      workerRef.current = null;
    };
  }, [stopCamera, stopUploadedVideoScan]);

  // Live elapsed timer + stall detection (prompts Missing-Block Return QR if scan finishes with gaps)
  useEffect(() => {
    if (!cameraActive || sessionStartRef.current === null || recoveredFile) {
      return;
    }
    const id = window.setInterval(() => {
      const now = performance.now();
      if (sessionStartRef.current !== null) {
        setElapsedSec((now - sessionStartRef.current) / 1000);
      }
      if (
        lastBlockActivityRef.current !== null &&
        now - lastBlockActivityRef.current >= 3500
      ) {
        setScanStalled(true);
      }
    }, 500);
    return () => window.clearInterval(id);
  }, [cameraActive, recoveredFile]);

  /**
   * Sends the current frame of an HTMLVideoElement (live camera OR uploaded video file)
   * into the dedicated optical decoder Web Worker.
   */
  const sendVideoFrameToWorker = useCallback(
    (video: HTMLVideoElement): boolean => {
      const worker = workerRef.current;
      if (
        !worker ||
        video.readyState < 2 ||
        video.videoWidth <= 0 ||
        video.videoHeight <= 0 ||
        workerBusyRef.current
      ) {
        return false;
      }

      workerBusyRef.current = true;
      const frameId = ++frameCounterRef.current;
      const activeMode = modeRef.current;
      const activeQrCount = qrCountRef.current;

      // On iPadOS/iOS WebKit, direct 2D canvas drawImage avoids Safari createImageBitmap(video) blur/scaling quirks.
      if (
        !IS_IOS_WEBKIT &&
        typeof createImageBitmap !== 'undefined' &&
        offscreenSupportedRef.current
      ) {
        createImageBitmap(video)
          .then((bitmap) => {
            if (!workerRef.current) {
              bitmap.close();
              workerBusyRef.current = false;
              pendingFrameResolveRef.current?.();
              pendingFrameResolveRef.current = null;
              return;
            }
            workerRef.current.postMessage(
              {
                type: 'DECODE_BITMAP',
                frameId,
                mode: activeMode,
                qrCount: activeQrCount,
                bitmap,
                targetSize:
                  activeMode === 'cimbar'
                    ? 960
                    : activeQrCount === 4
                      ? 1600
                      : 1920,
              } satisfies WorkerInboundMessage,
              [bitmap]
            );
          })
          .catch(() => {
            workerBusyRef.current = false;
            pendingFrameResolveRef.current?.();
            pendingFrameResolveRef.current = null;
          });
        return true;
      }

      let canvas = fallbackCanvasRef.current;
      if (!canvas) {
        canvas = document.createElement('canvas');
        fallbackCanvasRef.current = canvas;
      }

      if (activeMode === 'qr' && activeQrCount === 2) {
        // Keep native 1:1 pixels up to 1920px wide (zero softening downscale on 1080p iPad feeds)
        const dstW = Math.min(video.videoWidth, 1920);
        const scale = dstW / video.videoWidth;
        const dstH = Math.max(180, Math.round(video.videoHeight * scale));
        if (canvas.width !== dstW || canvas.height !== dstH) {
          canvas.width = dstW;
          canvas.height = dstH;
        }
        const ctx = canvas.getContext('2d', {willReadFrequently: true});
        if (!ctx) {
          workerBusyRef.current = false;
          return false;
        }
        ctx.imageSmoothingEnabled = dstW !== video.videoWidth;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(video, 0, 0, dstW, dstH);
        const imgData = ctx.getImageData(0, 0, dstW, dstH);
        worker.postMessage(
          {
            type: 'DECODE_IMAGEDATA',
            frameId,
            mode: activeMode,
            qrCount: 2,
            width: dstW,
            height: dstH,
            buffer: imgData.data.buffer,
          } satisfies WorkerInboundMessage,
          [imgData.data.buffer]
        );
        return true;
      }

      const srcMin = Math.min(video.videoWidth, video.videoHeight);
      const dstSize = Math.min(srcMin, activeMode === 'qr' ? 1600 : 960);
      if (canvas.width !== dstSize || canvas.height !== dstSize) {
        canvas.width = dstSize;
        canvas.height = dstSize;
      }
      const ctx = canvas.getContext('2d', {willReadFrequently: true});
      if (!ctx) {
        workerBusyRef.current = false;
        return false;
      }
      ctx.imageSmoothingEnabled = dstSize !== srcMin;
      ctx.imageSmoothingQuality = 'high';
      const sx = Math.floor((video.videoWidth - srcMin) / 2);
      const sy = Math.floor((video.videoHeight - srcMin) / 2);
      ctx.drawImage(video, sx, sy, srcMin, srcMin, 0, 0, dstSize, dstSize);
      const imgData = ctx.getImageData(0, 0, dstSize, dstSize);
      worker.postMessage(
        {
          type: 'DECODE_IMAGEDATA',
          frameId,
          mode: activeMode,
          qrCount: activeQrCount,
          width: dstSize,
          height: dstSize,
          buffer: imgData.data.buffer,
        } satisfies WorkerInboundMessage,
        [imgData.data.buffer]
      );
      return true;
    },
    []
  );

  // Hardware-synced 60fps Video Frame Pipeline (requestVideoFrameCallback on iPadOS Safari!)
  const startCaptureLoop = useCallback(() => {
    let fpsWindowStart = performance.now();
    let videoFramesInWindow = 0;

    const dispatchVideoFrame = (video: VideoWithRVFC) => {
      if (!workerRef.current || !streamRef.current) return;

      videoFramesInWindow++;
      const now = performance.now();
      if (now - fpsWindowStart >= 1000) {
        const measured = Math.round(
          (videoFramesInWindow * 1000) / (now - fpsWindowStart)
        );
        setCameraStats((prev) =>
          prev ? {...prev, measuredFps: measured} : prev
        );
        fpsWindowStart = now;
        videoFramesInWindow = 0;
      }

      sendVideoFrameToWorker(video);
    };

    const video = videoRef.current;
    if (video && typeof video.requestVideoFrameCallback === 'function') {
      const onVideoFrame = () => {
        if (!streamRef.current || !videoRef.current) return;
        dispatchVideoFrame(videoRef.current);
        rvfcHandleRef.current =
          videoRef.current.requestVideoFrameCallback!(onVideoFrame);
      };
      rvfcHandleRef.current = video.requestVideoFrameCallback(onVideoFrame);
    } else {
      const onRaf = () => {
        if (!streamRef.current || !videoRef.current) return;
        dispatchVideoFrame(videoRef.current);
        captureLoopRef.current = requestAnimationFrame(onRaf);
      };
      captureLoopRef.current = requestAnimationFrame(onRaf);
    }
  }, [sendVideoFrameToWorker]);

  /**
   * Scans an uploaded QR / Cimbar video file frame-by-frame inside the viewfinder
   * without dropping frames, awaiting the Web Worker after each frame.
   */
  const handleUploadedVideoSelected = useCallback(
    async (file: File | null | undefined) => {
      if (!file || !videoRef.current) return;

      stopCamera();
      stopUploadedVideoScan();
      setCameraError(null);
      setVideoScanError(null);
      setConstraintNote(null);
      setReconstructError(null);
      setScanStalled(false);

      // Auto-select matching QR layout if filename clearly indicates quad-qr / dual-qr / cimbar
      const lowerName = file.name.toLowerCase();
      if (lowerName.includes('quad-qr') && preset !== 'qr4') {
        setPreset('qr4');
        modeRef.current = 'qr';
        qrCountRef.current = 4;
      } else if (lowerName.includes('dual-qr') && preset !== 'qr2') {
        setPreset('qr2');
        modeRef.current = 'qr';
        qrCountRef.current = 2;
      } else if (lowerName.includes('cimbar') && preset !== 'cimbar') {
        setPreset('cimbar');
        modeRef.current = 'cimbar';
        qrCountRef.current = 2;
      }

      const video = videoRef.current;
      const objectUrl = URL.createObjectURL(file);
      videoObjectUrlRef.current = objectUrl;
      videoScanAbortRef.current = false;

      video.srcObject = null;
      video.autoplay = false;
      video.src = objectUrl;
      video.muted = true;
      video.playsInline = true;
      video.preload = 'auto';

      try {
        await new Promise<void>((resolve, reject) => {
          const onLoaded = () => {
            cleanup();
            resolve();
          };
          const onError = () => {
            cleanup();
            reject(new Error('Could not load this video file. Try MP4 or WebM.'));
          };
          const cleanup = () => {
            video.removeEventListener('loadeddata', onLoaded);
            video.removeEventListener('error', onError);
          };
          video.addEventListener('loadeddata', onLoaded, {once: true});
          video.addEventListener('error', onError, {once: true});
          video.load();
        });

        video.pause();
        if (videoScanAbortRef.current) return;

        // Probe Chrome MediaRecorder WebM files that report duration === Infinity
        let durationSec = video.duration;
        if (!Number.isFinite(durationSec) || durationSec <= 0) {
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(() => {
              video.removeEventListener('timeupdate', onProbe);
              resolve();
            }, 450);
            const onProbe = () => {
              window.clearTimeout(timeout);
              video.removeEventListener('timeupdate', onProbe);
              resolve();
            };
            video.addEventListener('timeupdate', onProbe, {once: true});
            try {
              video.currentTime = 1e7;
            } catch {
              window.clearTimeout(timeout);
              resolve();
            }
          });
          durationSec = video.duration;
          if (Number.isFinite(durationSec) && durationSec > 0) {
            await new Promise<void>((resolve) => {
              const timeout = window.setTimeout(resolve, 300);
              video.addEventListener(
                'seeked',
                () => {
                  window.clearTimeout(timeout);
                  resolve();
                },
                {once: true}
              );
              video.currentTime = 0;
            });
          }
        }

        if (videoScanAbortRef.current) return;

        const waitForWorkerFrame = () =>
          new Promise<void>((resolve) => {
            const safetyTimer = window.setTimeout(() => {
              if (pendingFrameResolveRef.current === done) {
                pendingFrameResolveRef.current = null;
                workerBusyRef.current = false;
              }
              resolve();
            }, 2500);
            const done = () => {
              window.clearTimeout(safetyTimer);
              resolve();
            };
            pendingFrameResolveRef.current = done;
          });

        const seekTo = (t: number) =>
          new Promise<void>((resolve) => {
            if (Math.abs(video.currentTime - t) < 0.002 && video.readyState >= 2) {
              resolve();
              return;
            }
            const safetyTimer = window.setTimeout(() => {
              video.removeEventListener('seeked', onSeeked);
              resolve();
            }, 900);
            const onSeeked = () => {
              window.clearTimeout(safetyTimer);
              resolve();
            };
            video.addEventListener('seeked', onSeeked, {once: true});
            video.currentTime = t;
          });

        if (Number.isFinite(durationSec) && durationSec > 0) {
          // Exact deterministic seek-stepping (zero dropped frames, faster than real-time!)
          const fpsMatch = file.name.match(/-(\d{1,2})fps\b/i);
          const parsedFps = fpsMatch ? Number(fpsMatch[1]) : 0;
          const sampleFps =
            parsedFps >= 5 && parsedFps <= 60 ? parsedFps : 24;
          const stepSec = 1 / sampleFps;
          const startOffset = Math.min(stepSec * 0.35, durationSec * 0.1);

          setVideoScanState({
            fileName: file.name,
            currentSec: 0,
            durationSec,
            percent: 0,
          });

          for (
            let t = startOffset;
            t < durationSec + stepSec * 0.25 && !videoScanAbortRef.current;
            t += stepSec
          ) {
            const clampedT = Math.min(t, Math.max(0, durationSec - 0.01));
            await seekTo(clampedT);
            if (videoScanAbortRef.current) break;

            setVideoScanState({
              fileName: file.name,
              currentSec: clampedT,
              durationSec,
              percent: Math.min(100, Math.round((clampedT / durationSec) * 100)),
            });

            const dispatched = sendVideoFrameToWorker(video);
            if (dispatched) {
              await waitForWorkerFrame();
            }
          }
        } else {
          // Fallback for live-stream / non-seekable video blobs: play smoothly & decode every frame
          setVideoScanState({
            fileName: file.name,
            currentSec: 0,
            durationSec: 0,
            percent: 0,
          });

          video.currentTime = 0;
          await video.play();
          await new Promise<void>((resolve) => {
            const onEnded = () => {
              cleanup();
              resolve();
            };
            const cleanup = () => {
              video.removeEventListener('ended', onEnded);
            };
            video.addEventListener('ended', onEnded, {once: true});

            const pump = () => {
              if (videoScanAbortRef.current || video.ended) {
                cleanup();
                resolve();
                return;
              }
              setVideoScanState({
                fileName: file.name,
                currentSec: video.currentTime,
                durationSec: Number.isFinite(video.duration) ? video.duration : 0,
                percent:
                  Number.isFinite(video.duration) && video.duration > 0
                    ? Math.min(
                        100,
                        Math.round((video.currentTime / video.duration) * 100)
                      )
                    : 0,
              });
              sendVideoFrameToWorker(video);
              requestAnimationFrame(pump);
            };
            requestAnimationFrame(pump);
          });
        }
      } catch (err) {
        if (!videoScanAbortRef.current) {
          setVideoScanError(
            err instanceof Error
              ? err.message
              : 'Failed to scan uploaded video.'
          );
        }
      } finally {
        stopUploadedVideoScan();
      }
    },
    [preset, sendVideoFrameToWorker, stopCamera, stopUploadedVideoScan]
  );

  /**
   * Opens the crispest native rear-camera stream on iPadOS Safari without forcing
   * 60fps binned/soft video modes or calling resolution-wiping applyConstraints.
   */
  const startCamera = useCallback(
    async (presetOverride?: CameraPreset, deviceIdOverride?: string | null) => {
      const activePreset = presetOverride ?? cameraPreset;
      const activeDeviceId =
        deviceIdOverride !== undefined ? deviceIdOverride : selectedDeviceId;

      stopUploadedVideoScan();
      stopCamera();
      setCameraError(null);
      setVideoScanError(null);
      setConstraintNote(null);
      setReconstructError(null);

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setCameraError(
          'Camera API requires a secure HTTPS or localhost context (iPadOS Safari).'
        );
        return;
      }

      const rearBase: MediaTrackConstraints = activeDeviceId
        ? {deviceId: {exact: activeDeviceId}}
        : {facingMode: {exact: 'environment'}};
      const rearIdeal: MediaTrackConstraints = activeDeviceId
        ? {deviceId: {ideal: activeDeviceId}}
        : {facingMode: {ideal: 'environment'}};

      // Native sharp 1080p@30fps (full unbinned sensor + continuous autofocus on iPadOS!)
      const tierSharp1080Exact: MediaStreamConstraints = {
        video: {
          ...rearBase,
          width: {min: 1280, ideal: 1920},
          height: {min: 720, ideal: 1080},
          frameRate: {ideal: 30, max: 60},
        },
        audio: false,
      };

      const tierSharp1080Ideal: MediaStreamConstraints = {
        video: {
          ...rearIdeal,
          width: {ideal: 1920},
          height: {ideal: 1080},
          frameRate: {ideal: 30},
        },
        audio: false,
      };

      // Ultra-sharp 4K@30fps for dense Quad-QR
      const tierSharp4K: MediaStreamConstraints = {
        video: {
          ...rearBase,
          width: {min: 1920, ideal: 3840},
          height: {min: 1080, ideal: 2160},
          frameRate: {ideal: 30},
        },
        audio: false,
      };

      // High-fps 1080p60 with strict minimum HD floor (never allows 640x360 downgrade!)
      const tier1080p60: MediaStreamConstraints = {
        video: {
          ...rearBase,
          width: {min: 1280, ideal: 1920},
          height: {min: 720, ideal: 1080},
          frameRate: {ideal: 60},
        },
        audio: false,
      };

      const tierRearBasic: MediaStreamConstraints = {
        video: rearIdeal,
        audio: false,
      };

      const tierGeneric: MediaStreamConstraints = {
        video: true,
        audio: false,
      };

      const orderedTiers =
        activePreset === '4k'
          ? [
              tierSharp4K,
              tierSharp1080Exact,
              tierSharp1080Ideal,
              tierRearBasic,
              tierGeneric,
            ]
          : activePreset === '60fps'
            ? [
                tier1080p60,
                tierSharp1080Exact,
                tierSharp1080Ideal,
                tierRearBasic,
                tierGeneric,
              ]
            : [
                tierSharp1080Exact,
                tierSharp1080Ideal,
                tierRearBasic,
                tierGeneric,
              ];

      let stream: MediaStream | null = null;
      let lastErr: unknown = null;

      for (const constraints of orderedTiers) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(constraints);
          break;
        } catch (err) {
          lastErr = err;
        }
      }

      if (!stream) {
        setCameraError(
          lastErr instanceof Error
            ? `Camera access denied or unavailable: ${lastErr.message}`
            : 'Unable to open rear camera.'
        );
        return;
      }

      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];

      // Only enable continuous autofocus & inspect zoom capability — NEVER overwrite width/height/fps!
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities() as Record<string, unknown>;
          const focusUpdates: Record<string, unknown> = {};
          if (
            Array.isArray(caps.focusMode) &&
            caps.focusMode.includes('continuous')
          ) {
            focusUpdates.focusMode = 'continuous';
          }
          if (
            Array.isArray(caps.exposureMode) &&
            caps.exposureMode.includes('continuous')
          ) {
            focusUpdates.exposureMode = 'continuous';
          }
          if (Object.keys(focusUpdates).length > 0) {
            await track.applyConstraints({
              advanced: [focusUpdates as MediaTrackConstraintSet],
            });
          }

          const zCap = caps.zoom as {min?: number; max?: number} | undefined;
          if (
            zCap &&
            typeof zCap.min === 'number' &&
            typeof zCap.max === 'number' &&
            zCap.max > zCap.min + 0.25
          ) {
            setZoomRange({min: zCap.min, max: zCap.max});
            const curZoom = (
              track.getSettings() as Record<string, unknown>
            ).zoom;
            setZoomLevel(typeof curZoom === 'number' ? curZoom : zCap.min);
          } else {
            setZoomRange(null);
            setZoomLevel(1);
          }
        } catch {
          // Keep native sharp stream untouched
        }
      }

      // Discover additional rear lenses (e.g., iPad Pro Wide vs Ultra-Wide macro lens)
      if (navigator.mediaDevices.enumerateDevices) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = devices.filter((d) => d.kind === 'videoinput');
          const backs = videoInputs.filter((d) =>
            /back|rear|environment|wide|tele/i.test(d.label)
          );
          setRearCameras(backs.length > 1 ? backs : []);
        } catch {
          // Optional
        }
      }

      const settings = track.getSettings();
      const reportedFps = Math.round(settings.frameRate || 0);

      setCameraStats({
        width: settings.width || 0,
        height: settings.height || 0,
        reportedFps,
        measuredFps: reportedFps,
        videoModeLocked: (settings.width || 0) >= 1280,
      });

      if (videoRef.current) {
        const vid = videoRef.current;
        vid.srcObject = stream;
        vid.onloadedmetadata = () => {
          if (vid.videoWidth > 0 && vid.videoHeight > 0) {
            setCameraStats((prev) =>
              prev
                ? {
                    ...prev,
                    width: vid.videoWidth,
                    height: vid.videoHeight,
                  }
                : {
                    width: vid.videoWidth,
                    height: vid.videoHeight,
                    reportedFps,
                    measuredFps: reportedFps,
                    videoModeLocked: vid.videoWidth >= 1280,
                  }
            );
          }
        };
        try {
          await vid.play();
        } catch {
          // Handled via muted + playsInline
        }
      }

      try {
        const nav = navigator as Navigator & {
          wakeLock?: {
            request: (type: 'screen') => Promise<{release: () => Promise<void>}>;
          };
        };
        if (nav.wakeLock) {
          wakeLockRef.current = await nav.wakeLock.request('screen');
        }
      } catch {
        // Optional
      }

      setCameraActive(true);
      startCaptureLoop();
    },
    [
      cameraPreset,
      selectedDeviceId,
      startCaptureLoop,
      stopCamera,
      stopUploadedVideoScan,
    ]
  );

  // Apply optical/hardware zoom so iPad can scan tack-sharp from comfortable focus distance (~25-35cm)
  const applyCameraZoom = async (targetZoom: number) => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !zoomRange) return;
    const clamped = Math.max(zoomRange.min, Math.min(zoomRange.max, targetZoom));
    try {
      await track.applyConstraints({
        advanced: [{zoom: clamped} as unknown as MediaTrackConstraintSet],
      });
      setZoomLevel(clamped);
    } catch {
      // Ignore unsupported zoom steps
    }
  };

  // Switch between multiple rear lenses (e.g. Wide vs Ultra-Wide macro on iPad Pro)
  const handleCycleRearLens = () => {
    if (rearCameras.length < 2) return;
    const currentId =
      selectedDeviceId ??
      streamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ??
      rearCameras[0].deviceId;
    const idx = rearCameras.findIndex((c) => c.deviceId === currentId);
    const next = rearCameras[(idx + 1) % rearCameras.length];
    setSelectedDeviceId(next.deviceId);
    void startCamera(cameraPreset, next.deviceId);
  };

  // Toggle Autofocus Lock via MediaStreamTrack.applyConstraints
  const toggleFocusLock = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const nextLocked = !focusLocked;
    setConstraintNote(null);

    try {
      const settings = track.getSettings() as Record<string, unknown>;
      const advancedConstraint: Record<string, unknown> = {
        focusMode: nextLocked ? 'manual' : 'continuous',
      };
      if (nextLocked && typeof settings.focusDistance === 'number') {
        advancedConstraint.focusDistance = settings.focusDistance;
      }
      await track.applyConstraints({
        advanced: [advancedConstraint as MediaTrackConstraintSet],
      });
      setFocusLocked(nextLocked);
    } catch {
      setFocusLocked(nextLocked);
      setConstraintNote(
        'Camera hardware did not expose manual focus lock on this browser; software framing remains active.'
      );
    }
  };

  // Toggle Exposure Lock via MediaStreamTrack.applyConstraints
  const toggleExposureLock = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const nextLocked = !exposureLocked;
    setConstraintNote(null);

    try {
      const settings = track.getSettings() as Record<string, unknown>;
      const advancedConstraint: Record<string, unknown> = {
        exposureMode: nextLocked ? 'manual' : 'continuous',
      };
      if (nextLocked && typeof settings.exposureTime === 'number') {
        advancedConstraint.exposureTime = settings.exposureTime;
      }
      await track.applyConstraints({
        advanced: [advancedConstraint as MediaTrackConstraintSet],
      });
      setExposureLocked(nextLocked);
    } catch {
      setExposureLocked(nextLocked);
      setConstraintNote(
        'Camera hardware did not expose manual exposure lock on this browser.'
      );
    }
  };

  // Tap-to-Focus directly on viewfinder
  const handleViewfinderTap = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!cameraActive) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / rect.width;
    const relY = (e.clientY - rect.top) / rect.height;

    setTapReticle({
      x: Math.round(relX * 100),
      y: Math.round(relY * 100),
      key: Date.now(),
    });
    window.setTimeout(() => {
      setTapReticle((curr) =>
        curr && Date.now() - curr.key >= 1000 ? null : curr
      );
    }, 1100);

    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.getCapabilities !== 'function') return;
    try {
      const caps = track.getCapabilities() as Record<string, unknown>;
      const focusModes = Array.isArray(caps.focusMode) ? caps.focusMode : [];
      if (focusModes.includes('single-shot')) {
        await track.applyConstraints({
          advanced: [
            {
              focusMode: 'single-shot',
              pointsOfInterest: [{x: relX, y: relY}],
            } as unknown as MediaTrackConstraintSet,
          ],
        });
        // Restore continuous autofocus after refocusing unless the user locked focus
        if (!focusLocked && focusModes.includes('continuous')) {
          window.setTimeout(() => {
            if (!streamRef.current) return;
            void track
              .applyConstraints({
                advanced: [
                  {focusMode: 'continuous'} as unknown as MediaTrackConstraintSet,
                ],
              })
              .catch(() => {});
          }, 900);
        }
      } else if (focusModes.includes('continuous')) {
        await track.applyConstraints({
          advanced: [
            {focusMode: 'continuous'} as unknown as MediaTrackConstraintSet,
          ],
        });
      }
      setConstraintNote(null);
    } catch {
      // Visual focus bracket remains active
    }
  };

  const handleOpenMissingQRModal = () => {
    if (!workerRef.current || progress.missingCount === 0) return;
    shouldResumeCameraAfterModalRef.current = cameraActive;
    if (cameraActive) {
      stopCamera();
    }
    workerRef.current.postMessage({
      type: 'GET_MISSING_BLOCKS',
    } satisfies WorkerInboundMessage);
  };

  const handleCloseMissingQRAndResume = () => {
    setMissingQRModal(null);
    if (shouldResumeCameraAfterModalRef.current) {
      shouldResumeCameraAfterModalRef.current = false;
      void startCamera();
    }
  };

  const handleResetSession = () => {
    stopUploadedVideoScan();
    workerRef.current?.postMessage({type: 'RESET'} satisfies WorkerInboundMessage);
    sessionStartRef.current = null;
    lastBlockActivityRef.current = null;
    setScanStalled(false);
    setVideoScanError(null);
    setProgress(EMPTY_PROGRESS);
    setEffectiveKBps(0);
    setElapsedSec(0);
    setRsCorrectedTotal(0);
    setRecoveredFile(null);
    setReconstructError(null);
    setMissingQRModal(null);
    setQuadLocked([false, false, false, false]);
  };

  const handleDownloadRecoveredFile = () => {
    if (!recoveredFile) return;
    const copy = new Uint8Array(recoveredFile.bytes.byteLength);
    copy.set(recoveredFile.bytes);
    const blob = new Blob([copy.buffer], {type: recoveredFile.mimeType});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = recoveredFile.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const percentRecovered = Math.min(100, progress.progress * 100);
  const lockedQRCount =
    preset === 'qr4'
      ? quadLocked.filter(Boolean).length
      : (quadLocked[0] ? 1 : 0) + (quadLocked[1] ? 1 : 0);
  const canGenerateReturnQR =
    progress.totalBlocks > 0 && !progress.complete && progress.missingCount > 0;

  return (
    <div className="mx-auto max-w-7xl space-y-5 px-4 py-5 sm:px-6 lg:py-6">
      {/* Automatic "Save File" Verified Prompt Banner */}
      {recoveredFile && (
        <section
          aria-live="polite"
          className={`flex flex-col justify-between gap-4 rounded-2xl border p-5 sm:flex-row sm:items-center ${
            recoveredFile.verified
              ? 'border-emerald-300 bg-emerald-50/90'
              : 'border-rose-300 bg-rose-50'
          }`}
        >
          <div className="flex items-start gap-3.5">
            {recoveredFile.verified ? (
              <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-emerald-700" />
            ) : (
              <AlertTriangle className="mt-0.5 h-6 w-6 shrink-0 text-rose-700" />
            )}
            <div className="min-w-0">
              <p
                className={`text-sm font-semibold ${
                  recoveredFile.verified ? 'text-emerald-950' : 'text-rose-950'
                }`}
              >
                {recoveredFile.verified
                  ? 'SHA-256 Checksum Verified — Ready to Save'
                  : 'Integrity Check Failed'}
              </p>
              <p className="mt-0.5 truncate text-base font-bold text-slate-950">
                {recoveredFile.name}
              </p>
              <p className="mt-1 font-mono text-xs tabular-nums text-slate-600">
                {formatBytes(recoveredFile.originalSize)} ·{' '}
                {formatDuration(elapsedSec)} · SHA-256{' '}
                {recoveredFile.actualSha256.slice(0, 24)}…
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            {recoveredFile.verified && (
              <button
                type="button"
                onClick={handleDownloadRecoveredFile}
                className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white whitespace-nowrap shadow-xs hover:bg-emerald-700 active:scale-[0.98]"
              >
                <Download className="h-4 w-4 shrink-0" />
                <span>Save File</span>
              </button>
            )}
            <button
              type="button"
              onClick={handleResetSession}
              className="flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 whitespace-nowrap hover:bg-slate-50"
            >
              <RotateCcw className="h-4 w-4 shrink-0" />
              <span>New Transfer</span>
            </button>
          </div>
        </section>
      )}

      {/* Hidden video file input for offline QR/Cimbar video scanning */}
      <input
        ref={videoFileInputRef}
        type="file"
        accept="video/*,.mp4,.webm,.mov,.m4v"
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = '';
          void handleUploadedVideoSelected(picked);
        }}
      />

      {/* Incomplete Scan Prompt — Automatically suggests Return QR when scan pauses or stalls with missed blocks */}
      {!recoveredFile &&
        canGenerateReturnQR &&
        !videoScanState &&
        (!cameraActive || scanStalled) && (
          <section
            aria-live="polite"
            className="flex flex-col justify-between gap-3 rounded-2xl border border-amber-300 bg-amber-50/95 p-4 sm:flex-row sm:items-center"
          >
            <div className="min-w-0">
              <p className="text-sm font-semibold text-amber-950">
                {progress.missingCount}{' '}
                {progress.missingCount === 1 ? 'block was' : 'blocks were'} missed
                during the scan
              </p>
              <p className="mt-0.5 text-xs text-amber-900/80">
                Generate a Return QR for the Sender so it exclusively shows only the{' '}
                {progress.missingCount} remaining{' '}
                {progress.missingCount === 1 ? 'block' : 'blocks'} to finish the
                transfer.
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenMissingQRModal}
              className="flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-xl bg-slate-950 px-4 py-2 text-sm font-semibold text-white whitespace-nowrap hover:bg-slate-800 active:scale-[0.98]"
            >
              <SendToBack className="h-4 w-4 shrink-0 text-sky-400" />
              <span>Show Return QR ({progress.missingCount} left)</span>
            </button>
          </section>
        )}

      {/* Main Split: 60fps Video Camera Viewfinder + Live Controls & Telemetry */}
      <div className="grid grid-cols-1 items-stretch gap-6 lg:grid-cols-[1fr_380px]">
        {/* Left: 60fps Rear Video Camera / Uploaded Video Stage */}
        <section className="flex flex-col overflow-hidden rounded-2xl border border-slate-200 bg-[#0b0e14]">
          {/* Viewfinder Area with Tap-to-Focus */}
          <div
            onClick={handleViewfinderTap}
            className="relative flex min-h-[340px] flex-1 cursor-crosshair items-center justify-center overflow-hidden bg-[#0b0e14] sm:min-h-[460px]"
          >
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              className={`h-full w-full object-contain ${
                cameraActive || videoScanState ? 'opacity-100' : 'opacity-0'
              }`}
            />

            {/* Alignment Reticles: 2x1 Dual-QR, 2x2 Quad-QR, or 1x1 Cimbar (camera mode) */}
            {cameraActive && preset === 'qr2' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 py-8 sm:px-8">
                <div className="grid w-full max-w-[680px] grid-cols-2 gap-3 sm:gap-5">
                  {[0, 1].map((slotIdx) => (
                    <div
                      key={slotIdx}
                      className={`relative aspect-square w-full transition-colors duration-150 ${
                        quadLocked[slotIdx] ? 'text-emerald-400' : 'text-white/75'
                      }`}
                    >
                      <span className="absolute left-0 top-0 h-7 w-7 border-l-3 border-t-3 border-current" />
                      <span className="absolute right-0 top-0 h-7 w-7 border-r-3 border-t-3 border-current" />
                      <span className="absolute bottom-0 left-0 h-7 w-7 border-b-3 border-l-3 border-current" />
                      <span className="absolute bottom-0 right-0 h-7 w-7 border-b-3 border-r-3 border-current" />
                      <span className="absolute left-2.5 top-2 font-mono text-[11px] font-semibold drop-shadow-xs">
                        QR {slotIdx + 1} {quadLocked[slotIdx] ? '●' : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {cameraActive && preset === 'qr4' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-5 sm:p-8">
                <div className="grid aspect-square w-full max-w-[min(80%,420px)] grid-cols-2 gap-2.5 sm:gap-3.5">
                  {[0, 1, 2, 3].map((slotIdx) => (
                    <div
                      key={slotIdx}
                      className={`relative aspect-square w-full transition-colors duration-150 ${
                        quadLocked[slotIdx] ? 'text-emerald-400' : 'text-white/75'
                      }`}
                    >
                      <span className="absolute left-0 top-0 h-5 w-5 border-l-3 border-t-3 border-current" />
                      <span className="absolute right-0 top-0 h-5 w-5 border-r-3 border-t-3 border-current" />
                      <span className="absolute bottom-0 left-0 h-5 w-5 border-b-3 border-l-3 border-current" />
                      <span className="absolute bottom-0 right-0 h-5 w-5 border-b-3 border-r-3 border-current" />
                      <span className="absolute left-2 top-1.5 font-mono text-[10px] font-semibold drop-shadow-xs">
                        QR {slotIdx + 1} {quadLocked[slotIdx] ? '●' : ''}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {cameraActive && preset === 'cimbar' && (
              <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-8">
                <div
                  className={`relative aspect-square w-full max-w-[min(78%,390px)] transition-colors duration-150 ${
                    quadLocked[0] ? 'text-emerald-400' : 'text-white/75'
                  }`}
                >
                  <span className="absolute left-0 top-0 h-8 w-8 border-l-3 border-t-3 border-current" />
                  <span className="absolute right-0 top-0 h-8 w-8 border-r-3 border-t-3 border-current" />
                  <span className="absolute bottom-0 left-0 h-8 w-8 border-b-3 border-l-3 border-current" />
                  <span className="absolute bottom-0 right-0 h-8 w-8 border-b-3 border-r-3 border-current" />
                </div>
              </div>
            )}

            {/* Tap-to-Focus Indicator */}
            {tapReticle && (
              <div
                key={tapReticle.key}
                style={{left: `${tapReticle.x}%`, top: `${tapReticle.y}%`}}
                className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2"
              >
                <div className="flex h-14 w-14 items-center justify-center rounded-xl border-2 border-amber-400 bg-amber-400/10">
                  <Crosshair className="h-5 w-5 text-amber-300" />
                </div>
              </div>
            )}

            {/* Camera & Video Idle Overlay */}
            {!cameraActive && !videoScanState && (
              <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center">
                <Camera className="mb-3 h-10 w-10 text-slate-500" />
                <p className="text-base font-semibold text-white">
                  60 FPS Video Optical Receiver
                </p>
                <p className="mt-1.5 max-w-md text-sm text-slate-400">
                  Scan live with the rear camera or upload a recorded Dual-QR, Quad-QR, or Cimbar video file to decode offline.
                </p>

                <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void startCamera();
                    }}
                    className="flex min-h-[48px] items-center gap-2 rounded-xl bg-sky-600 px-6 py-2.5 text-sm font-semibold text-white whitespace-nowrap hover:bg-sky-500 active:scale-[0.98]"
                  >
                    <Camera className="h-4 w-4 shrink-0" />
                    <span>Start Sharp Camera</span>
                  </button>

                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      videoFileInputRef.current?.click();
                    }}
                    className="flex min-h-[48px] items-center gap-2 rounded-xl border border-slate-700 bg-slate-900 px-5 py-2.5 text-sm font-semibold text-slate-100 whitespace-nowrap hover:bg-slate-800 active:scale-[0.98]"
                  >
                    <Upload className="h-4 w-4 shrink-0 text-sky-400" />
                    <span>Upload QR Video</span>
                  </button>
                </div>

                {(cameraError || videoScanError) && (
                  <p className="mt-4 max-w-md text-xs font-medium text-rose-400">
                    {cameraError || videoScanError}
                  </p>
                )}
              </div>
            )}

            {/* Bottom Scrim Live Stream / Uploaded Video Readout */}
            {(cameraActive || videoScanState) && (
              <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent px-4 pb-3 pt-8">
                <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-xs tabular-nums text-slate-200">
                  <span className="truncate">
                    {videoScanState ? (
                      <>
                        Scanning video ·{' '}
                        {formatDuration(videoScanState.currentSec)}
                        {videoScanState.durationSec > 0
                          ? ` / ${formatDuration(videoScanState.durationSec)} (${videoScanState.percent}%)`
                          : ''}
                      </>
                    ) : (
                      <>
                        {cameraStats
                          ? `${cameraStats.width}×${cameraStats.height} · ${cameraStats.measuredFps || cameraStats.reportedFps} fps video`
                          : 'Rear Video Active'}
                        {' · '}Tap viewfinder to focus
                      </>
                    )}
                  </span>
                  <span>
                    {preset === 'qr4'
                      ? lockedQRCount > 0
                        ? `● ${lockedQRCount}/4 QRs Locked`
                        : '○ Scanning Quad QR'
                      : preset === 'qr2'
                        ? lockedQRCount > 0
                          ? `● ${lockedQRCount}/2 QRs Locked`
                          : '○ Scanning Dual QR'
                        : quadLocked[0]
                          ? '● Cimbar Locked'
                          : '○ Scanning Cimbar'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Camera Optics, Upload Video & 60fps Video Mode Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-[#111622] px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Sharp Native Camera Resolution Preset */}
              <div className="flex items-center rounded-xl border border-slate-800 bg-slate-950 p-0.5">
                {(
                  [
                    {id: 'sharp', label: 'Sharp HD'},
                    {id: '4k', label: '4K Sharp'},
                    {id: '60fps', label: '1080p 60'},
                  ] as const
                ).map((camOpt) => (
                  <button
                    key={camOpt.id}
                    type="button"
                    disabled={Boolean(videoScanState)}
                    onClick={() => {
                      setCameraPreset(camOpt.id);
                      if (cameraActive) {
                        void startCamera(camOpt.id);
                      }
                    }}
                    className={`min-h-[38px] rounded-lg px-2.5 py-1 font-mono text-[11px] font-medium whitespace-nowrap transition-colors disabled:opacity-40 ${
                      cameraPreset === camOpt.id
                        ? 'bg-sky-600 text-white'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {camOpt.label}
                  </button>
                ))}
              </div>

              {cameraActive && zoomRange && (
                <div className="flex items-center rounded-xl border border-slate-800 bg-slate-950 p-0.5">
                  {[1, 1.5, 2]
                    .filter((z) => z >= zoomRange.min && z <= zoomRange.max)
                    .map((z) => (
                      <button
                        key={z}
                        type="button"
                        onClick={() => void applyCameraZoom(z)}
                        className={`min-h-[38px] rounded-lg px-2 py-1 font-mono text-[11px] font-medium whitespace-nowrap transition-colors ${
                          Math.abs(zoomLevel - z) < 0.15
                            ? 'bg-sky-600 text-white'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {z}×
                      </button>
                    ))}
                </div>
              )}

              {cameraActive && rearCameras.length > 1 && (
                <button
                  type="button"
                  onClick={handleCycleRearLens}
                  className="flex min-h-[42px] items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 whitespace-nowrap transition-colors hover:bg-slate-800"
                >
                  <Camera className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                  <span>Switch Lens</span>
                </button>
              )}

              <button
                type="button"
                disabled={!cameraActive}
                onClick={() => void toggleFocusLock()}
                className={`flex min-h-[42px] items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-40 ${
                  focusLocked
                    ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                    : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                }`}
              >
                {focusLocked ? (
                  <Lock className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <Unlock className="h-3.5 w-3.5 shrink-0" />
                )}
                <span>{focusLocked ? 'Focus Locked' : 'Lock Focus'}</span>
              </button>

              <button
                type="button"
                disabled={!cameraActive}
                onClick={() => void toggleExposureLock()}
                className={`flex min-h-[42px] items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors disabled:opacity-40 ${
                  exposureLocked
                    ? 'border-amber-500/60 bg-amber-500/15 text-amber-300'
                    : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Sun className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {exposureLocked ? 'Exposure Locked' : 'Lock Exposure'}
                </span>
              </button>

              <button
                type="button"
                disabled={Boolean(videoScanState)}
                onClick={() => videoFileInputRef.current?.click()}
                className="flex min-h-[42px] items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 whitespace-nowrap transition-colors hover:bg-slate-800 disabled:opacity-40"
              >
                <Film className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                <span>Upload Video</span>
              </button>
            </div>

            {cameraActive && (
              <button
                type="button"
                onClick={stopCamera}
                className="flex min-h-[42px] items-center gap-1.5 rounded-xl bg-rose-600/90 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-600"
              >
                <CameraOff className="h-3.5 w-3.5 shrink-0" />
                <span>Stop</span>
              </button>
            )}

            {videoScanState && (
              <button
                type="button"
                onClick={stopUploadedVideoScan}
                className="flex min-h-[42px] items-center gap-1.5 rounded-xl bg-rose-600/90 px-3.5 py-2 text-xs font-semibold text-white whitespace-nowrap hover:bg-rose-600"
              >
                <Square className="h-3.5 w-3.5 shrink-0 fill-current" />
                <span>Stop Video</span>
              </button>
            )}
          </div>
        </section>

        {/* Right: Decoder Mode, Live Telemetry & Missing-Block Return QR */}
        <section className="flex flex-col justify-between gap-5 rounded-2xl border border-slate-200 bg-white p-5">
          <div className="space-y-5">
            {/* Receiver Mode Selector (Dual 2x QR / Quad 4x QR / Cimbar RS) */}
            <div className="space-y-2">
              <span className="block text-sm font-semibold text-slate-950">
                Receiver Optical Mode
              </span>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-100 p-1">
                <button
                  type="button"
                  onClick={() => {
                    setPreset('qr2');
                    handleResetSession();
                  }}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors sm:text-sm ${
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
                  onClick={() => {
                    setPreset('qr4');
                    handleResetSession();
                  }}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors sm:text-sm ${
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
                  onClick={() => {
                    setPreset('cimbar');
                    handleResetSession();
                  }}
                  className={`flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-2 py-2 text-xs font-medium whitespace-nowrap transition-colors sm:text-sm ${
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
                {preset === 'qr4'
                  ? workerInfo.zxingWasmReady
                    ? 'Multi-symbol zxing_reader.wasm + 2×2 quadrant rescue decoder'
                    : '2×2 quadrant jsQR Web Worker decoder'
                  : preset === 'qr2'
                    ? workerInfo.zxingWasmReady
                      ? 'Multi-symbol zxing_reader.wasm + split-half dual decoder'
                      : 'Split-half dual jsQR Web Worker decoder'
                    : '4-corner homography + GF(256) Reed-Solomon FEC decoder'}
              </p>
            </div>

            {/* Live Telemetry Bar (Chunks Recovered) */}
            <div className="space-y-2.5 border-t border-slate-100 pt-4">
              <div className="flex items-baseline justify-between">
                <span className="text-sm font-semibold text-slate-950">
                  Chunks Recovered
                </span>
                <span className="font-mono text-lg font-bold tabular-nums text-slate-950">
                  {percentRecovered.toFixed(1)}%
                </span>
              </div>

              <div className="h-3 overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full transition-[width] duration-150 ${
                    recoveredFile?.verified ? 'bg-emerald-600' : 'bg-sky-600'
                  }`}
                  style={{width: `${percentRecovered}%`}}
                />
              </div>

              <div className="flex items-center justify-between font-mono text-xs tabular-nums text-slate-500">
                <span>
                  {progress.recoveredBlocks} / {progress.totalBlocks || '—'} blocks
                </span>
                <span>
                  {progress.missingCount > 0
                    ? `${progress.missingCount} left`
                    : progress.totalBlocks > 0
                      ? 'Complete'
                      : 'Waiting'}
                </span>
              </div>
            </div>

            {/* Live Speed, Elapsed Time & Decode Metrics */}
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <p className="text-xs text-slate-500">Effective Speed</p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-950">
                  {effectiveKBps > 0 ? effectiveKBps.toFixed(1) : '0.0'}
                  <span className="ml-1 text-xs font-normal text-slate-500">
                    KB/s
                  </span>
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <p className="text-xs text-slate-500">Elapsed Time</p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-950">
                  {formatDuration(elapsedSec)}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <p className="text-xs text-slate-500">Worker Latency</p>
                <p className="mt-1 font-mono text-xl font-semibold tabular-nums text-slate-950">
                  {decodeMs > 0 ? decodeMs.toFixed(1) : '0.0'}
                  <span className="ml-1 text-xs font-normal text-slate-500">
                    ms
                  </span>
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5">
                <p className="text-xs text-slate-500">
                  {mode === 'cimbar' ? 'RS Repaired' : 'Active Engine'}
                </p>
                <p className="mt-1 truncate font-mono text-sm font-semibold tabular-nums text-slate-950">
                  {mode === 'cimbar'
                    ? `${rsCorrectedTotal} bytes`
                    : activeEngine}
                </p>
              </div>
            </div>

            {constraintNote && (
              <p className="text-xs text-amber-700">{constraintNote}</p>
            )}

            {reconstructError && (
              <p className="text-xs font-medium text-rose-600">
                {reconstructError}
              </p>
            )}
          </div>

          {/* Missing-Block Return QR Generator + Session Reset */}
          <div className="space-y-2.5 border-t border-slate-100 pt-4">
            <button
              type="button"
              disabled={!canGenerateReturnQR}
              onClick={handleOpenMissingQRModal}
              className="flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-slate-950 px-4 py-2.5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <SendToBack className="h-4 w-4 shrink-0 text-sky-400" />
              <span>
                {canGenerateReturnQR
                  ? `Request ${progress.missingCount} Missing Blocks (QR)`
                  : 'Request Missing Blocks (QR)'}
              </span>
            </button>

            <button
              type="button"
              onClick={handleResetSession}
              disabled={progress.framesAccepted === 0 && !recoveredFile}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-45"
            >
              <RotateCcw className="h-4 w-4" />
              <span>Reset Receiver Buffer</span>
            </button>
          </div>
        </section>
      </div>

      {/* Return-Channel Missing-Block Feedback QR Modal */}
      {missingQRModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="missing-qr-title"
        >
          <div className="w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <div>
                <h2
                  id="missing-qr-title"
                  className="text-base font-semibold text-slate-950"
                >
                  Missing-Block Return QR
                </h2>
                <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-500">
                  {missingQRModal.missingCount} of {missingQRModal.totalBlocks}{' '}
                  blocks remaining
                  {missingQRModal.pages.length > 1
                    ? ` · Batch ${missingQRModal.pageIndex + 1}/${missingQRModal.pages.length}`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={handleCloseMissingQRAndResume}
                aria-label="Close modal"
                className="flex h-10 w-10 items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100 hover:text-slate-900"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex flex-col items-center px-6 py-5 text-center">
              <div className="aspect-square w-full max-w-[360px] rounded-xl border border-slate-200 bg-white p-3">
                <canvas
                  ref={feedbackCanvasRef}
                  width={960}
                  height={960}
                  className="pixelated-canvas h-full w-full"
                />
              </div>

              {missingQRModal.pages.length > 1 && (
                <div className="mt-3 flex w-full max-w-[360px] items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2">
                  <button
                    type="button"
                    disabled={missingQRModal.pageIndex === 0}
                    onClick={() =>
                      setMissingQRModal((curr) =>
                        curr
                          ? {
                              ...curr,
                              pageIndex: Math.max(0, curr.pageIndex - 1),
                            }
                          : curr
                      )
                    }
                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                    aria-label="Previous QR batch"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span className="font-mono text-xs tabular-nums text-slate-700">
                    Batch {missingQRModal.pageIndex + 1} /{' '}
                    {missingQRModal.pages.length} ·{' '}
                    {missingQRModal.pages[missingQRModal.pageIndex]?.coveredCount ??
                      0}{' '}
                    blocks (#
                    {missingQRModal.pages[missingQRModal.pageIndex]?.firstBlock}
                    –#{missingQRModal.pages[missingQRModal.pageIndex]?.lastBlock})
                  </span>
                  <button
                    type="button"
                    disabled={
                      missingQRModal.pageIndex >= missingQRModal.pages.length - 1
                    }
                    onClick={() =>
                      setMissingQRModal((curr) =>
                        curr
                          ? {
                              ...curr,
                              pageIndex: Math.min(
                                curr.pages.length - 1,
                                curr.pageIndex + 1
                              ),
                            }
                          : curr
                      )
                    }
                    className="flex h-9 w-9 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40"
                    aria-label="Next QR batch"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              )}

              <p className="mt-4 text-sm font-medium text-slate-900">
                Scan this QR with the Sending device
              </p>
              <p className="mt-1 text-xs text-slate-500">
                On the Sender, tap <strong>Scan Missing-Block Return QR</strong>.{' '}
                {missingQRModal.pages.length > 1
                  ? 'Scan Batch 1 first to recover those blocks quickly, then repeat for any remaining batches.'
                  : `It will exclusively retransmit only these missing blocks (${missingQRModal.missingPreview}).`}
              </p>

              <button
                type="button"
                onClick={handleCloseMissingQRAndResume}
                className="mt-5 flex min-h-[48px] w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-sky-700 active:scale-[0.98]"
              >
                <Camera className="h-4 w-4 shrink-0" />
                <span>Done — Resume 60 FPS Scanning</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
