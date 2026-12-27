import { FFmpeg } from "@ffmpeg/ffmpeg";
import { blurFilterChain, type BlurRegion } from "./blur";
import { InterruptedError, throwIfInterrupted } from "@brain-bbqs/utils";
import type { PixelFormatInfo } from "./videoFormat";
import type { TrimMode } from "./types";
import { fetchPinned, type PinnedFile } from "./pinned";

// ffmpeg.wasm's ~30MB core is loaded lazily (only when an MP4 clip is actually encoded) and is
// fetched from jsDelivr rather than bundled or served from this app's origin, on purpose: the core
// is GPL-2.0-or-later and this app is MIT, so it must never ship a copy of it. Because that fetch
// runs third-party code whose output is what gets uploaded, each file is pinned by its SHA-256 and
// refused on any mismatch. The version and the digests move together: bumping one without the
// other makes every encode fail. Recompute them from `npm pack @ffmpeg/core@<version>` (the CDN
// serves the tarball's files unchanged) and keep the `@ffmpeg/core` devDependency, which the
// integration specs serve in the CDN's place, on the same exact version.
const FFMPEG_CORE_VERSION = "0.12.10";
const FFMPEG_CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${FFMPEG_CORE_VERSION}/dist/esm`;
export const FFMPEG_CORE: { core: PinnedFile; wasm: PinnedFile } = {
  core: {
    url: `${FFMPEG_CORE_BASE}/ffmpeg-core.js`,
    sha256: "67a48f11645f85439f3fde4f2119042c16b374b910206b7a7a24f342e28dcae3",
    mimeType: "text/javascript",
  },
  wasm: {
    url: `${FFMPEG_CORE_BASE}/ffmpeg-core.wasm`,
    sha256: "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7",
    mimeType: "application/wasm",
  },
};

let ffmpegInstance: FFmpeg | null = null;
// The single `log`/`progress` listener registered on the shared instance forwards to whichever
// handlers the most recent ensureFfmpeg() call supplied, since @ffmpeg/ffmpeg's EventEmitter
// requires the original listener reference to unregister one (there's no removeAllListeners).
let currentHandlers: EnsureFfmpegHandlers = {};

/** The pixel layout every re-encode here is told to write, named as the sidecar names it (BEP047's
 * `ImagePixelFormat`/`ImageBitDepth`). Exported because that instruction is the last word on what
 * lands: ffmpeg either writes these pixels or fails, where reading them back off the finished file
 * depends on this browser being able to decode H.264 at all (see lib/videoFormat.ts). */
export const ENCODED_PIXEL_FORMAT: PixelFormatInfo = { pixelFormat: "yuv420p", bitDepth: 8 };

/** The encoder settings every H.264 file this app writes is produced with: a faststart MP4 at the
 * pixel format above. Exported because lib/extract.ts encodes the pose overlay's PNG sequence with
 * the same settings, and the two drifting apart would leave one output subtly unlike the other.
 *
 * Deliberately without `-an`: the overlay's input is a PNG sequence, which has no audio to drop, and
 * the command string built around these args is quoted verbatim as the file's own `encoding` in its
 * sidecar. The paths that do have audio to drop add it themselves (see ENCODE_ARGS below). */
export const X264_MP4_ARGS = [
  "-c:v",
  "libx264",
  "-preset",
  "veryfast",
  "-crf",
  "23",
  "-pix_fmt",
  ENCODED_PIXEL_FORMAT.pixelFormat,
  "-movflags",
  "+faststart",
];

// Shared by every re-encoding path here: H.264 in a faststart MP4, no audio.
const ENCODE_ARGS = ["-an", ...X264_MP4_ARGS];

// Nothing this app writes carries audio. A recording it exists to de-identify should not send
// voices to the archive in a track nobody was shown, and the player never offered one to review.
// The re-encoding paths get this through ENCODE_ARGS; a stream copy has to be told separately,
// since `-c copy` would otherwise carry every stream in the source straight through.
const NO_AUDIO = "-an";

/** The next even number up, which is what H.264 at this app's pixel format needs a side to be. */
const even = (side: number): number => 2 * Math.ceil(side / 2);

/** Builds the ffmpeg CLI args for trimming [lo, hi] (inclusive, frame indices) out of `inName`,
 * blurring `blur`'s regions into every frame on the way through. "fast" stream-copies at the nearest
 * keyframe (may include a few extra leading frames); "precise" re-encodes with a frame-exact `trim`
 * filter. Any blur region forces a re-encode whatever the trim mode says: a stream copy hands the
 * source's own frames over untouched, which is the one thing a blur must not do. `shown` is the size
 * the player shows the video at, which is what the regions were placed on. */
export function ffmpegArgs(
  inName: string,
  outName: string,
  lo: number,
  hi: number,
  fps: number,
  trim: TrimMode,
  blur: BlurRegion[] = [],
  shown: { width: number; height: number } | null = null,
): string[] {
  const start = lo / fps;
  const dur = (hi - lo + 1) / fps;
  if (streamCopies(trim, blur)) {
    return [
      "-ss",
      start.toFixed(4),
      "-i",
      inName,
      "-t",
      dur.toFixed(4),
      "-c",
      "copy",
      NO_AUDIO,
      "-avoid_negative_ts",
      "make_zero",
      outName,
    ];
  }
  // An MP4 is written at a constant rate, and left to itself ffmpeg takes that rate from its guess
  // at the source's. For a variable-rate source, such as a MediaRecorder or phone recording, the
  // guess can be the container's 1ms timebase, and the selected frames were then repeated to fill
  // every millisecond (16 frames written as ~550, at H.264 level 4.2). Laying the selected frames
  // back to back at the source's own rate, as the overlay encode does, writes exactly the
  // `hi - lo + 1` frames at the rate the sidecar reports.
  const rate = fps.toFixed(4);
  const trimChain = `trim=start_frame=${lo}:end_frame=${hi + 1},setpts=N/(${rate}*TB)`;
  if (!blur.length) return ["-i", inName, "-vf", trimChain, "-r", rate, ...ENCODE_ARGS, outName];
  if (!shown) throw new Error("The size the blurred areas were placed at is not known");
  // The areas were placed on the picture as the player shows it, which is not always how it is stored:
  // its pixels may not be square, and a recording can change size partway, which the player stretches
  // to the one size. Every frame is stretched the same way before anything is blurred. The
  // `-reinit_filter 0` below keeps ffmpeg from starting the whole graph over at a change of size, which
  // would count the selection from there.
  const stretch = `scale=${even(shown.width)}:${even(shown.height)},setsar=1`;
  // The blur needs the trimmed frame on two branches at once, which a linear `-vf` chain cannot
  // express, hence the graph, and the explicit `-map` naming the label it ends on.
  //
  // `-noautorotate` because a source whose turn or mirroring the player follows is not cut here (see
  // extractClip). That leaves the ones a fallback player opened, and those players do neither, so
  // ffmpeg must not before it blurs. Left alone, the request is carried over into the snippet
  // instead.
  return [
    "-noautorotate",
    "-reinit_filter",
    "0",
    "-i",
    inName,
    "-filter_complex",
    `[0:v]${trimChain},${stretch},${blurFilterChain(blur)}`,
    "-map",
    "[blurout]",
    "-r",
    rate,
    ...ENCODE_ARGS,
    outName,
  ];
}

/** Whether the trim can be served by copying the source's own frames rather than re-encoding them:
 * only when the cut is allowed to land on a keyframe and nothing has to be drawn into the picture.
 * A stream copy skips straight to the selection, where a re-encode reads the source up to it. */
export function streamCopies(trim: TrimMode, blur: BlurRegion[]): boolean {
  return trim === "fast" && !blur.length;
}

/** One report from ffmpeg's progress line: `time` is the output timestamp it has reached, in
 * microseconds. */
export interface FfmpegProgress {
  progress: number;
  time: number;
}

/** Re-derives a 0..1 fraction of the file being written from one of those reports, or null while
 * there is nothing to measure yet.
 *
 * ffmpeg's own `progress` number is that output timestamp over the *input's* duration, which is the
 * fraction of the source the cut covers rather than the fraction of the cut that is done: a three
 * second snippet taken out of a half-minute recording climbs to a tenth and then jumps to 1 when the
 * process exits, however long the encode took. Only `time` follows the encode itself, so the
 * fraction is taken from it against the duration this command is expected to write. Until the first
 * frame is muxed `time` arrives as AV_NOPTS_VALUE (INT64_MAX, well past the largest integer a double
 * holds exactly), which is a placeholder rather than a measurement of anything. */
export function encodedFraction({ time }: FfmpegProgress, outputSeconds: number): number | null {
  if (!Number.isFinite(time) || time < 0 || time > Number.MAX_SAFE_INTEGER) return null;
  if (!(outputSeconds > 0)) return null;
  return Math.min(1, time / 1e6 / outputSeconds);
}

/**
 * Runs one ffmpeg command, stoppable partway through.
 *
 * @ffmpeg/ffmpeg's own `signal` only rejects the promise waiting on the worker (the encode itself
 * carries on inside it, since ffmpeg.wasm runs as one blocking call that nothing can interrupt) so
 * an interruption tears the worker down instead. The next extraction loads a fresh one; its core is
 * a normal cached fetch by then, where the encode it would otherwise have gone on running is
 * minutes of a CPU nobody is waiting on.
 */
export async function runFfmpeg(ff: FFmpeg, args: string[], signal?: AbortSignal): Promise<void> {
  throwIfInterrupted(signal);
  try {
    await ff.exec(args, -1, { signal });
  } catch (e) {
    if (!signal?.aborted) throw e;
    terminateFfmpeg();
    throw new InterruptedError();
  }
}

/** Drops the shared instance, killing whatever it is running. `ensureFfmpeg` loads a new one on the
 * next call, so nothing else has to know this happened. */
export function terminateFfmpeg(): void {
  ffmpegInstance?.terminate();
  ffmpegInstance = null;
}

export interface EnsureFfmpegHandlers {
  onLog?: (message: string) => void;
  onProgress?: (progress: FfmpegProgress) => void;
}

/** Lazily loads and returns a shared ffmpeg.wasm instance, (re-)wiring log/progress callbacks on
 * every call since a fresh extraction may want fresh handlers. */
export async function ensureFfmpeg(handlers: EnsureFfmpegHandlers = {}): Promise<FFmpeg> {
  currentHandlers = handlers;
  if (!ffmpegInstance) {
    const ff = new FFmpeg();
    ff.on("log", ({ message }) => currentHandlers.onLog?.(message));
    ff.on("progress", (event) => currentHandlers.onProgress?.(event));
    ffmpegInstance = ff;
  }
  const ff = ffmpegInstance;
  if (!ff.loaded) {
    // Both files are checked before either becomes a URL, so a mismatch leaves nothing loadable.
    const [core, wasm] = await Promise.all([fetchPinned(FFMPEG_CORE.core), fetchPinned(FFMPEG_CORE.wasm)]);
    await ff.load({ coreURL: URL.createObjectURL(core), wasmURL: URL.createObjectURL(wasm) });
  }
  return ff;
}
