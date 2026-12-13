/**
 * Offline Optical Video Exporter (Canvas.captureStream + MediaRecorder).
 *
 * Records a crisp, high-bitrate MP4 (iPadOS Safari / Chrome) or WebM video directly from
 * the live optical canvas with zero external libraries or network calls.
 */

export interface VideoFormatChoice {
  mimeType: string;
  extension: 'mp4' | 'webm';
  label: string;
}

export interface OpticalVideoExportOptions {
  canvas: HTMLCanvasElement;
  fps: number;
  totalFrames: number;
  drawFrame: (frameIndex: number) => void;
  onProgress?: (frameIndex: number, totalFrames: number) => void;
  signal?: AbortSignal;
}

export interface OpticalVideoExportResult {
  blob: Blob;
  mimeType: string;
  extension: 'mp4' | 'webm';
  frameCount: number;
  durationSec: number;
}

const PREFERRED_MIME_TYPES: ReadonlyArray<{
  mimeType: string;
  extension: 'mp4' | 'webm';
  label: string;
}> = [
  {mimeType: 'video/mp4;codecs=avc1.42E01E', extension: 'mp4', label: 'MP4 (H.264)'},
  {mimeType: 'video/mp4;codecs=avc1', extension: 'mp4', label: 'MP4 (H.264)'},
  {mimeType: 'video/mp4', extension: 'mp4', label: 'MP4'},
  {mimeType: 'video/webm;codecs=vp9', extension: 'webm', label: 'WebM (VP9)'},
  {mimeType: 'video/webm;codecs=vp8', extension: 'webm', label: 'WebM (VP8)'},
  {mimeType: 'video/webm', extension: 'webm', label: 'WebM'},
];

export function getSupportedVideoFormat(): VideoFormatChoice | null {
  if (typeof MediaRecorder === 'undefined') return null;

  for (const candidate of PREFERRED_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate.mimeType)) {
        return candidate;
      }
    } catch {
      // ignore unsupported query
    }
  }
  return {mimeType: '', extension: 'webm', label: 'Video'};
}

export function isVideoExportSupported(): boolean {
  if (typeof window === 'undefined' || typeof MediaRecorder === 'undefined') {
    return false;
  }
  const proto = HTMLCanvasElement.prototype as HTMLCanvasElement & {
    captureStream?: (frameRate?: number) => MediaStream;
  };
  return typeof proto.captureStream === 'function';
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Export cancelled', 'AbortError'));
      return;
    }
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException('Export cancelled', 'AbortError'));
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, {once: true});
  });
}

/**
 * Records `totalFrames` optical frames at exact `fps` pacing directly from the mounted canvas.
 */
export async function exportOpticalCanvasVideo(
  options: OpticalVideoExportOptions
): Promise<OpticalVideoExportResult> {
  const {canvas, fps, totalFrames, drawFrame, onProgress, signal} = options;

  if (!isVideoExportSupported()) {
    throw new Error(
      'Video recording (MediaRecorder / canvas.captureStream) is not supported in this browser.'
    );
  }

  const format = getSupportedVideoFormat();
  if (!format) {
    throw new Error('No supported video codec found for MediaRecorder.');
  }

  const clampedFps = Math.max(1, Math.min(60, Math.round(fps)));
  const frameCount = Math.max(1, Math.round(totalFrames));
  const frameIntervalMs = 1000 / clampedFps;

  // Draw frame 0 before starting capture so the very first muxed keyframe is crisp
  drawFrame(0);
  onProgress?.(1, frameCount);

  const captureFn = (
    canvas as HTMLCanvasElement & {
      captureStream: (frameRate?: number) => MediaStream;
    }
  ).captureStream;

  const stream = captureFn.call(canvas, clampedFps);
  const videoTrack = stream.getVideoTracks()[0] as
    | (MediaStreamTrack & {requestFrame?: () => void})
    | undefined;

  const chunks: Blob[] = [];
  const recorderOptions: MediaRecorderOptions = {
    videoBitsPerSecond: 14_000_000,
  };
  if (format.mimeType) {
    recorderOptions.mimeType = format.mimeType;
  }

  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, recorderOptions);
  } catch {
    // Fallback without custom bitrate/codec constraints if browser rejects options
    recorder = new MediaRecorder(stream);
  }

  const stopPromise = new Promise<Blob>((resolve, reject) => {
    recorder.ondataavailable = (ev: BlobEvent) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data);
      }
    };
    recorder.onerror = () => {
      reject(new Error('Video encoder encountered an error during recording.'));
    };
    recorder.onstop = () => {
      const actualMime =
        recorder.mimeType || format.mimeType || 'video/webm';
      resolve(new Blob(chunks, {type: actualMime}));
    };
  });

  const startedAt = performance.now();
  recorder.start(250);
  videoTrack?.requestFrame?.();

  try {
    for (let i = 1; i < frameCount; i++) {
      const targetTime = startedAt + i * frameIntervalMs;
      const delay = targetTime - performance.now();
      if (delay > 1) {
        await waitMs(delay, signal);
      } else if (signal?.aborted) {
        throw new DOMException('Export cancelled', 'AbortError');
      }

      drawFrame(i);
      videoTrack?.requestFrame?.();
      onProgress?.(i + 1, frameCount);
    }

    // Hold the final frame for one full frame period before stopping the recorder
    const finalTarget = startedAt + frameCount * frameIntervalMs;
    const finalDelay = finalTarget - performance.now();
    if (finalDelay > 1) {
      await waitMs(finalDelay, signal);
    }
  } catch (err) {
    try {
      if (recorder.state !== 'inactive') {
        recorder.stop();
      }
    } catch {
      // ignore
    }
    for (const track of stream.getTracks()) {
      track.stop();
    }
    throw err;
  }

  if (recorder.state !== 'inactive') {
    recorder.stop();
  }

  const blob = await stopPromise;
  for (const track of stream.getTracks()) {
    track.stop();
  }

  const resolvedMime = blob.type || format.mimeType || 'video/webm';
  const resolvedExt: 'mp4' | 'webm' = resolvedMime.includes('mp4')
    ? 'mp4'
    : format.extension;

  return {
    blob,
    mimeType: resolvedMime,
    extension: resolvedExt,
    frameCount,
    durationSec: frameCount / clampedFps,
  };
}

export function triggerVideoDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
