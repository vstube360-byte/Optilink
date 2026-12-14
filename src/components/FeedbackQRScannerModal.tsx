import React, {useCallback, useEffect, useRef, useState} from 'react';
import jsQR from 'jsqr';
import {Camera, RefreshCw, X} from 'lucide-react';
import {prepareZXingModule, readBarcodes} from 'zxing-wasm/reader';
import {
  type MissingFeedbackPacket,
  parseMissingFeedbackQR,
} from '../lib/fountain';

let feedbackZXingPromise: Promise<boolean> | null = null;
function ensureFeedbackZXing(): Promise<boolean> {
  if (!feedbackZXingPromise) {
    feedbackZXingPromise = prepareZXingModule({
      overrides: {
        locateFile: (path: string) =>
          path.endsWith('.wasm') ? '/libs/zxing_reader.wasm' : `/libs/${path}`,
      },
      fireImmediately: true,
    })
      .then(() => true)
      .catch(() => false);
  }
  return feedbackZXingPromise;
}

interface FeedbackQRScannerModalProps {
  open: boolean;
  expectedSessionId: number;
  expectedTotalBlocks: number;
  onClose: () => void;
  onScanned: (feedback: MissingFeedbackPacket) => void;
}

export const FeedbackQRScannerModal: React.FC<FeedbackQRScannerModalProps> = ({
  open,
  expectedSessionId,
  expectedTotalBlocks,
  onClose,
  onScanned,
}) => {
  const [facing, setFacing] = useState<'environment' | 'user'>('environment');
  const [error, setError] = useState<string | null>(null);
  const [statusNote, setStatusNote] = useState<string>(
    'Point camera at the Receiver’s Missing-Block Return QR'
  );

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number | null>(null);
  const decodingRef = useRef<boolean>(false);

  const stopStream = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    decodingRef.current = false;
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  useEffect(() => {
    if (!open) {
      stopStream();
      return;
    }

    let cancelled = false;
    setError(null);
    setStatusNote('Point camera at the Receiver’s Missing-Block Return QR');

    const start = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        setError('Camera requires HTTPS or localhost.');
        return;
      }

      const zxingAvailable = await ensureFeedbackZXing();
      if (cancelled) return;

      const tiers: MediaStreamConstraints[] = [
        {
          video: {
            facingMode: {exact: facing},
            width: {min: 1280, ideal: 1920},
            height: {min: 720, ideal: 1080},
            frameRate: {ideal: 30},
          },
          audio: false,
        },
        {
          video: {
            facingMode: {ideal: facing},
            width: {ideal: 1920},
            height: {ideal: 1080},
            frameRate: {ideal: 30},
          },
          audio: false,
        },
        {
          video: {facingMode: {ideal: facing}},
          audio: false,
        },
        {video: true, audio: false},
      ];

      let stream: MediaStream | null = null;
      for (const c of tiers) {
        try {
          stream = await navigator.mediaDevices.getUserMedia(c);
          break;
        } catch {
          // try next tier
        }
      }

      if (cancelled) {
        stream?.getTracks().forEach((t) => t.stop());
        return;
      }

      if (!stream) {
        setError('Unable to access camera on this device.');
        return;
      }

      // Enable continuous autofocus if the camera exposes it without touching resolution
      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities() as Record<string, unknown>;
          if (
            Array.isArray(caps.focusMode) &&
            caps.focusMode.includes('continuous')
          ) {
            await track.applyConstraints({
              advanced: [
                {focusMode: 'continuous'} as unknown as MediaTrackConstraintSet,
              ],
            });
          }
        } catch {
          // Keep sharp acquired stream
        }
      }

      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        try {
          await videoRef.current.play();
        } catch {
          // handled by muted + playsInline
        }
      }

      const handleDecodedText = (rawText: string): boolean => {
        const parsed = parseMissingFeedbackQR(rawText);
        if (!parsed) return false;
        if (
          parsed.sessionId !== expectedSessionId &&
          parsed.totalBlocks !== expectedTotalBlocks
        ) {
          setStatusNote(
            `Return QR belongs to a different transfer (${parsed.totalBlocks} blocks vs ${expectedTotalBlocks}).`
          );
          return false;
        }
        stopStream();
        onScanned(parsed);
        return true;
      };

      const scanTick = () => {
        if (cancelled) return;
        const video = videoRef.current;
        if (
          video &&
          video.readyState >= 2 &&
          video.videoWidth > 0 &&
          !decodingRef.current
        ) {
          decodingRef.current = true;
          let canvas = canvasRef.current;
          if (!canvas) {
            canvas = document.createElement('canvas');
            canvasRef.current = canvas;
          }
          const srcMin = Math.min(video.videoWidth, video.videoHeight);
          const dst = Math.min(srcMin, 1080);
          if (canvas.width !== dst || canvas.height !== dst) {
            canvas.width = dst;
            canvas.height = dst;
          }
          const ctx = canvas.getContext('2d', {willReadFrequently: true});
          if (ctx) {
            const sx = Math.floor((video.videoWidth - srcMin) / 2);
            const sy = Math.floor((video.videoHeight - srcMin) / 2);
            ctx.drawImage(video, sx, sy, srcMin, srcMin, 0, 0, dst, dst);
            const imgData = ctx.getImageData(0, 0, dst, dst);

            void (async () => {
              try {
                if (zxingAvailable) {
                  const results = await readBarcodes(imgData, {
                    formats: ['QRCode'],
                    tryHarder: true,
                    tryRotate: true,
                    tryInvert: false,
                    maxNumberOfSymbols: 1,
                    binarizer: 'LocalAverage',
                  });
                  if (!cancelled && results.length > 0 && results[0].text) {
                    if (handleDecodedText(results[0].text)) {
                      return;
                    }
                  }
                }
                if (!cancelled) {
                  const code = jsQR(imgData.data, dst, dst, {
                    inversionAttempts: 'dontInvert',
                  });
                  if (code?.data && handleDecodedText(code.data)) {
                    return;
                  }
                }
              } catch {
                // Continue scanning next frame
              } finally {
                decodingRef.current = false;
              }
            })();
          } else {
            decodingRef.current = false;
          }
        }
        rafRef.current = requestAnimationFrame(scanTick);
      };

      rafRef.current = requestAnimationFrame(scanTick);
    };

    void start();

    return () => {
      cancelled = true;
      stopStream();
    };
  }, [open, facing, expectedSessionId, expectedTotalBlocks, onScanned, stopStream]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="feedback-scanner-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Camera className="h-4 w-4 text-sky-600" />
            <h2
              id="feedback-scanner-title"
              className="text-sm font-semibold text-slate-950"
            >
              Scan Receiver’s Missing-Block QR
            </h2>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() =>
                setFacing((prev) =>
                  prev === 'environment' ? 'user' : 'environment'
                )
              }
              className="flex min-h-[38px] items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{facing === 'environment' ? 'Rear' : 'Front'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close scanner"
              className="flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            >
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        <div className="relative aspect-square w-full bg-[#0b0e14]">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className="h-full w-full object-cover"
          />
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center p-10">
            <div className="relative aspect-square w-full max-w-[280px] text-sky-400">
              <span className="absolute left-0 top-0 h-8 w-8 border-l-3 border-t-3 border-current" />
              <span className="absolute right-0 top-0 h-8 w-8 border-r-3 border-t-3 border-current" />
              <span className="absolute bottom-0 left-0 h-8 w-8 border-b-3 border-l-3 border-current" />
              <span className="absolute bottom-0 right-0 h-8 w-8 border-b-3 border-r-3 border-current" />
            </div>
          </div>
        </div>

        <div className="px-5 py-3.5">
          {error ? (
            <p className="text-xs font-medium text-rose-600">{error}</p>
          ) : (
            <p className="text-xs text-slate-600">{statusNote}</p>
          )}
        </div>
      </div>
    </div>
  );
};
