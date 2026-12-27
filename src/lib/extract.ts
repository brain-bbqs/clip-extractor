import type { FFmpeg } from "@ffmpeg/ffmpeg";
import { VideoSample } from "mediabunny";
import { ENCODED_PIXEL_FORMAT, X264_MP4_ARGS, encodedFraction, ensureFfmpeg, ffmpegArgs, runFfmpeg, streamCopies } from "./ffmpeg";
import { decodeIndex, drawVideoFrame } from "./video";
import { drawPose } from "./pose";
import { blurSummary, paintBlurRegions, type BlurRegion } from "./blur";
import { throwIfInterrupted } from "@brain-bbqs/utils";
import type { StreamingVideoBackend } from "./streaming";
import { SELECTION_KINDS, type SelectionKind } from "./delivery";
import { behFilename, behSidecarName, type BehEntities } from "./bidsPath";
import { pngFormatInfo } from "./pngFormat";
import { videoFormatInfo } from "./videoFormat";
import type { TechnicalDetail } from "./provenance";
import type { PoseModel, SleapVideoBackend, TrimMode } from "./types";

// Turns the current selection into a single file, ready for either delivery route (download or
// upload). Snippets go through ffmpeg.wasm; a single frame is re-decoded onto an offscreen canvas
// so the saved image carries no player overlay.

export interface ExtractedMedia {
  blob: Blob;
  filename: string;
  mime: string;
  /** How this file was produced, recorded in the upload's provenance sidecar: the literal ffmpeg
   * command for a snippet, or the encoder used for a frame. */
  encoding: string;
  /** What this file's own codec and pixel layout turned out to be, filling BEP047's `VideoCodec`,
   * `VideoCodecRFC6381`, `ImagePixelFormat` and `ImageBitDepth` sidecar keys; see `producedDetail`
   * for where each of them is established. Empty where nothing established any of them, a key
   * nothing answered for being left out rather than guessed. */
  technical: TechnicalDetail;
}

/** Reports what extraction is doing, plus 0..1 progress when the step can measure it. */
export type ExtractProgress = (message: string, fraction?: number) => void;

// Every file this app produces is named per BEP047 (see lib/bidsPath.ts), and every delivery's own
// files land together in one directory of their own, `.../beh/<recording-<label>|date-..._time-...>/`
// (see `derivativesDirectory`), whose disambiguating entity each of them also carries, so a file
// stays self-describing away from that directory:
//   sub-<label>_recording-<label>_image.png
//   sub-<label>_recording-<label>_image.json
//   sub-<label>_recording-<label>_video.mp4
//   sub-<label>_recording-<label>_video.json
//   sub-<label>_recording-<label>_desc-overlay_video.mp4
// Files describing or rendering the same selection share every entity with it and differ only in
// `desc-`, so they sit side by side in a listing. The original video is not renamed beyond that same
// scheme; see deliverOriginalVideo in ui/selectionAssembler.ts. The bundle those all pack into carries no entities
// at all (see `bundleFileName`), being a download rather than a file in the tree.

/** The entities identifying one extraction, shared by every file it produces: which selection
 * (`sourceName`/`mode`/frame bounds, for the extraction logic itself) and which subject, session
 * and delivery it belongs to (`beh`, for naming the files; see lib/bidsPath.ts). */
export interface AssetEntities {
  sourceName: string;
  mode: SelectionKind;
  /** Inclusive source-frame bounds; equal to each other in frame mode. */
  inFrame: number;
  outFrame: number;
  beh: BehEntities;
}

export function clipFileName(beh: BehEntities): string {
  const { suffix, ext } = SELECTION_KINDS.snippet;
  return behFilename(beh, { suffix, ext });
}

export function frameFileName(beh: BehEntities): string {
  const { suffix, ext } = SELECTION_KINDS.frame;
  return behFilename(beh, { suffix, ext });
}

/** The sidecar shares every entity with the media file it describes, `.json` in place of the media
 * extension, so the pair sits side by side in a listing. */
export function sidecarFileName(beh: BehEntities, mode: SelectionKind, desc?: string): string {
  return behSidecarName(beh, { suffix: SELECTION_KINDS[mode].suffix, desc });
}

/** The saved bundle: every file an upload would have written, tarred and gzipped into one download.
 *
 * Named for the dandiset the source video came out of, or `local-dataset` for a video that came from
 * no dataset at all: a locally dropped file. Deliberately carries none of BEP047's entities, not
 * the subject, not this delivery's own stamp: it is a download, and the moment it is unpacked it
 * stops existing, leaving the entity-named tree inside it. Naming it after the source dandiset says
 * the one thing about it worth knowing before unpacking: which dataset's recording is inside. */
export function bundleFileName(sourceDandisetId: string | null): string {
  return `${sourceDandisetId?.trim() || "local-dataset"}.tar.gz`;
}

/** The same selection with the pose drawn into the pixels: `desc-overlay` where the plain extract
 * carries no `desc-` at all, the derivatives entity BIDS already defines for "a different output of
 * the same recording". */
export function overlayFileName(beh: BehEntities, mode: SelectionKind): string {
  const { suffix, ext } = SELECTION_KINDS[mode];
  return behFilename(beh, { desc: "overlay", suffix, ext });
}

export interface ExtractClipParams {
  /** Local bytes, when the video came from the file picker (or a stream that fell back to a full
   * download). Preferred over `sourceUrl`, which has to be fetched in full for ffmpeg. */
  sourceFile: File | null;
  sourceUrl: string | null;
  /** The open video, when the app's own reader opened it. With no local bytes this is what the
   * selection is cut out of, over the same range requests that play it, and so it is for a file ffmpeg
   * would make another picture of, wherever their bytes are (see {@link extractClip}). */
  backend?: StreamingVideoBackend | null;
  sourceName: string;
  beh: BehEntities;
  /** Inclusive selected frame range. */
  lo: number;
  hi: number;
  fps: number;
  /** The size the player shows the video at. */
  width: number;
  height: number;
  /** "precise" (the default) re-encodes for a frame-exact cut; "fast" stream-copies from the
   * nearest keyframe and may include a few extra leading frames. */
  trim?: TrimMode;
  /** Areas blurred into every frame on the way out, in pixels of the size above. */
  blur?: BlurRegion[];
  onProgress?: ExtractProgress;
  /** Stops the extraction partway through, when the visitor asks for it (see @brain-bbqs/utils). */
  signal?: AbortSignal;
}

/**
 * What a clip this app just wrote holds, for its sidecar's BEP047 technical keys.
 *
 * Two things know part of the answer and neither knows all of it, so both are asked. The file itself
 * is opened and read (lib/videoFormat.ts), which is the only way to learn the codec strings: a
 * `-c copy` carries whatever the source held, and neither ffmpeg nor mediabunny is told the profile
 * and level that end up in `VideoCodecRFC6381`. And `guaranteed` is what producing the clip that way
 * pinned down regardless: the `-pix_fmt` a re-encode was given, or, for frames copied over
 * untouched, the source's own reading of them.
 *
 * A guarantee wins over the read where they overlap. It is the stronger of the two: reading a pixel
 * format means decoding a frame and asking the *decoder* what layout it handed back, which is not
 * always the layout the file stores, and on a browser that cannot decode H.264 at all, is not an
 * answer to be had.
 */
async function producedDetail(blob: Blob, guaranteed: TechnicalDetail): Promise<TechnicalDetail> {
  return { ...(await videoFormatInfo(blob)), ...guaranteed };
}

/** What running `ffmpegArgs`' command pins down before its output is opened at all: `-c copy` hands
 * the source's own frames over untouched, and every other route through it is told the pixels it
 * must write, whatever else about the encode it is left to decide. */
function ffmpegGuarantees(backend: StreamingVideoBackend | null | undefined, trim: TrimMode, blur: BlurRegion[]): TechnicalDetail {
  if (!streamCopies(trim, blur)) return ENCODED_PIXEL_FORMAT;
  return backend?.technical ?? {};
}

/** An off-screen canvas of a frame's size, with the 2D context every extraction path draws through. */
function canvas2d(width: number, height: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  return { canvas, ctx };
}

/** What is on `canvas`, encoded as a PNG; `failure` is the error when the browser hands nothing back. */
async function canvasPng(canvas: HTMLCanvasElement, failure: string): Promise<Blob> {
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error(failure);
  return blob;
}

/** ffmpeg.wasm, loaded on first use, reporting how far through `seconds` of output it has encoded
 * as `<step>… N%`. */
function ffmpegFor(step: string, seconds: number, onProgress: ExtractProgress | undefined): Promise<FFmpeg> {
  onProgress?.("Loading ffmpeg.wasm…");
  return ensureFfmpeg({
    onLog: (m) => console.debug("[ffmpeg]", m),
    onProgress: (event) => {
      const done = encodedFraction(event, seconds);
      if (done === null) return;
      onProgress?.(`${step}… ${(done * 100).toFixed(0)}%`, done);
    },
  });
}

/** The MP4 ffmpeg has just written to `name` in its virtual filesystem; `emptyMessage` is the error
 * when it wrote nothing. */
async function readMp4(ff: FFmpeg, name: string, emptyMessage: string): Promise<Blob> {
  const data = await ff.readFile(name);
  const blob = new Blob([(data as Uint8Array).buffer as ArrayBuffer], { type: "video/mp4" });
  if (!blob.size) throw new Error(emptyMessage);
  return blob;
}

/** Draws each frame onto a canvas, paints the blur into it, and hands it back to the muxer. */
function blurProcessor(width: number, height: number, blur: BlurRegion[]): (sample: VideoSample) => VideoSample {
  const { canvas, ctx } = canvas2d(width, height);
  return (sample) => {
    ctx.clearRect(0, 0, width, height);
    // To the size the player shows it at, which a frame's own can differ from: a recording can change
    // size partway, and a file can state another size than its frames turn out to have.
    sample.draw(ctx, 0, 0, width, height);
    paintBlurRegions(ctx, blur, width, height);
    // A fresh sample per frame rather than the canvas itself: the canvas is reused, and handing it
    // over would let the next frame paint over one the encoder had not read yet.
    return new VideoSample(canvas, { timestamp: sample.timestamp, duration: sample.duration });
  };
}

/** Trims [lo, hi] straight out of the open video, reading only the bytes that range needs. */
async function extractOpenClip(params: ExtractClipParams & { backend: StreamingVideoBackend }): Promise<ExtractedMedia> {
  const { backend, beh, lo, hi, trim = "precise", blur = [], onProgress, signal } = params;
  onProgress?.("Trimming the selection…", 0);
  const { blob, transcoded, start, end } = await backend.extractRange(lo, hi, {
    precise: trim === "precise",
    process: blur.length ? blurProcessor(backend.width, backend.height, blur) : undefined,
    onProgress: (fraction) => onProgress?.(`Trimming the selection… ${(fraction * 100).toFixed(0)}%`, fraction),
    signal,
  });
  onProgress?.("Trimming the selection… 100%", 1);
  const blurred = blurSummary(blur);
  const how = transcoded ? "frames re-encoded" : "frames copied over untouched";
  return {
    blob,
    filename: clipFileName(beh),
    mime: "video/mp4",
    encoding: `mediabunny trim ${start.toFixed(3)}s–${end.toFixed(3)}s out of the source, ${how}, audio dropped${
      blurred ? `, ${blurred}` : ""
    }`,
    // A straight copy is the source's own frames, so the source's own reading of them holds; a
    // re-encode is mediabunny's choice, which this app never makes and so can guarantee nothing of.
    technical: await producedDetail(blob, transcoded ? {} : backend.technical),
  };
}

/** Trims [lo, hi] out of the source video and returns it as an MP4: straight out of the stream when
 * that is what is open, and through ffmpeg.wasm when the bytes are already in the browser, unless
 * ffmpeg would make another picture of them than the player does. */
export async function extractClip(params: ExtractClipParams): Promise<ExtractedMedia> {
  const {
    sourceFile,
    sourceUrl,
    backend,
    sourceName,
    beh,
    lo,
    hi,
    fps,
    width,
    height,
    trim = "precise",
    blur = [],
    onProgress,
    signal,
  } = params;
  throwIfInterrupted(signal);
  // Checked before ffmpeg is even loaded: it works out of a virtual filesystem, so it would need
  // the whole container written into memory first, which for a streamed recording means downloading
  // all of it however few frames were selected.
  //
  // Nor does ffmpeg get a video whose frames are stored turned or mirrored. A blur is placed on what
  // the player shows, which is mediabunny's reading of that instruction. Cutting with mediabunny too
  // leaves no second reading for the blur to miss its target in. The same goes for a file with several
  // video tracks, of which ffmpeg may take another than the one on the player.
  if (backend && (!sourceFile || backend.ownReaderOnly)) return extractOpenClip({ ...params, backend });
  const ext = (/\.[a-z0-9]+$/i.exec(sourceName) ?? [".mp4"])[0];
  const inName = `in${ext}`;
  const outName = "clip.mp4";

  const clipSeconds = (hi - lo + 1) / fps;

  const ff = await ffmpegFor("Encoding snippet", clipSeconds, onProgress);

  let inputBytes: Uint8Array;
  if (sourceFile) {
    onProgress?.("Reading the source video…");
    inputBytes = new Uint8Array(await sourceFile.arrayBuffer());
  } else if (sourceUrl) {
    // ffmpeg needs the whole container, so a streamed source has to be fetched in full here even
    // though playback never downloaded it.
    onProgress?.("Downloading the source video…");
    const resp = await fetch(sourceUrl, { signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching the source video`);
    inputBytes = new Uint8Array(await resp.arrayBuffer());
  } else {
    throw new Error("No source bytes available for ffmpeg");
  }

  throwIfInterrupted(signal);
  await ff.writeFile(inName, inputBytes);
  const args = ffmpegArgs(inName, outName, lo, hi, fps, trim, blur, { width, height });
  const command = `ffmpeg ${args.join(" ")}`;
  console.info(`$ ${command}`);
  // A re-encode runs the frames through a filter, so ffmpeg decodes the source from its start up to
  // the selection before a single frame of the snippet exists, and it has nothing to report for as
  // long as that takes. Naming the step beats leaving a bar at 0% through it.
  const readsUpToSelection = !streamCopies(trim, blur) && lo > 0;
  onProgress?.(readsUpToSelection ? `Decoding the source up to frame ${lo}…` : "Encoding snippet…", 0);
  try {
    await runFfmpeg(ff, args, signal);
    // ffmpeg's last report lands on the final frame's timestamp, which is a frame short of the whole
    // duration. The encode is over once exec returns, so say so rather than stopping just under it.
    onProgress?.("Encoding snippet… 100%", 1);
    const blob = await readMp4(ff, outName, "ffmpeg produced an empty clip; try a different selection");
    const technical = await producedDetail(blob, ffmpegGuarantees(backend, trim, blur));
    return { blob, filename: clipFileName(beh), mime: "video/mp4", encoding: command, technical };
  } finally {
    try {
      await ff.deleteFile(inName);
      await ff.deleteFile(outName);
    } catch {
      // Best-effort cleanup of ffmpeg's virtual filesystem; a leftover temp file is harmless.
    }
  }
}

export interface ExtractFrameParams {
  backend: SleapVideoBackend;
  frameOrder: number[] | null;
  frame: number;
  width: number;
  height: number;
  beh: BehEntities;
  /** Areas blurred into the image, in source pixels. */
  blur?: BlurRegion[];
  /** Stops the extraction before it decodes, when the visitor asks for it (see @brain-bbqs/utils). */
  signal?: AbortSignal;
}

/** Re-decodes one frame and encodes it as a PNG (no pose overlay burned in). */
export async function extractFrame(params: ExtractFrameParams): Promise<ExtractedMedia> {
  const { backend, frameOrder, frame, width, height, beh, blur = [], signal } = params;
  throwIfInterrupted(signal);
  const { canvas, ctx } = canvas2d(width, height);
  const decoded = await backend.getFrame(decodeIndex(frameOrder, frame));
  if (!decoded) throw new Error(`Frame ${frame} could not be decoded`);
  drawVideoFrame(decoded, ctx, width, height);
  paintBlurRegions(ctx, blur, width, height);
  const blob = await canvasPng(canvas, "The browser could not encode the frame as a PNG");
  const blurred = blurSummary(blur);
  return {
    blob,
    filename: frameFileName(beh),
    mime: "image/png",
    encoding: `canvas.toBlob(image/png), decoded frame without pose overlay${blurred ? `, ${blurred}` : ""}`,
    technical: (await pngFormatInfo(blob)) ?? {},
  };
}

export interface ExtractOverlayParams {
  backend: SleapVideoBackend;
  frameOrder: number[] | null;
  pose: PoseModel;
  mode: SelectionKind;
  /** Inclusive source-frame bounds; equal to each other in frame mode. */
  inFrame: number;
  outFrame: number;
  fps: number;
  width: number;
  height: number;
  beh: BehEntities;
  /** Areas blurred into every frame, in source pixels. */
  blur?: BlurRegion[];
  onProgress?: ExtractProgress;
  /** Stops the rendering partway through, when the visitor asks for it (see @brain-bbqs/utils).
   * Read between frames, which is the whole of what this loop is. */
  signal?: AbortSignal;
}

/**
 * Renders the same selection with the pose drawn into the pixels, for looking at without needing a
 * viewer that understands `.slp`. A frame comes out as a PNG; a snippet is drawn frame by frame and
 * encoded by the same ffmpeg.wasm that trims the plain snippet, so both are frame-exact H.264 and
 * neither depends on which codecs the browser itself can encode.
 */
export async function extractOverlay(params: ExtractOverlayParams): Promise<ExtractedMedia> {
  const { backend, frameOrder, pose, mode, inFrame, outFrame, fps, width, height, beh, blur = [], onProgress, signal } = params;
  throwIfInterrupted(signal);
  const { canvas, ctx } = canvas2d(width, height);

  async function renderOverlayFrame(frame: number): Promise<Blob> {
    const decoded = await backend.getFrame(decodeIndex(frameOrder, frame));
    if (!decoded) throw new Error(`Frame ${frame} could not be decoded`);
    ctx.clearRect(0, 0, width, height);
    drawVideoFrame(decoded, ctx, width, height);
    // Before the pose, so the skeleton stays legible on top of the blur rather than being smeared
    // by it, and so no blurred area is left readable under a gap in the drawing.
    paintBlurRegions(ctx, blur, width, height);
    drawPose(ctx, pose.byFrame.get(frame), pose.skeleton, width);
    return canvasPng(canvas, "The browser could not encode the overlay frame as a PNG");
  }

  const blurred = blurSummary(blur);
  if (mode === "frame") {
    onProgress?.(`Drawing the overlay on frame ${inFrame}…`);
    const blob = await renderOverlayFrame(inFrame);
    return {
      blob,
      filename: overlayFileName(beh, mode),
      mime: "image/png",
      encoding: `canvas.toBlob(image/png), decoded frame with the pose overlay drawn in${blurred ? `, ${blurred}` : ""}`,
      technical: (await pngFormatInfo(blob)) ?? {},
    };
  }

  const total = outFrame - inFrame + 1;
  const outName = "overlay.mp4";
  const written: string[] = [];
  const ff = await ffmpegFor("Encoding the overlay snippet", total / fps, onProgress);
  try {
    for (let i = 0; i < total; i++) {
      throwIfInterrupted(signal);
      const png = await renderOverlayFrame(inFrame + i);
      const name = `ov${String(i).padStart(6, "0")}.png`;
      await ff.writeFile(name, new Uint8Array(await png.arrayBuffer()));
      written.push(name);
      onProgress?.(`Drawing the overlay… frame ${i + 1}/${total}`, (i + 1) / total);
    }
    // A PNG sequence rather than a filter over the source: the overlay only exists on these canvases,
    // and image2 input keeps the cut frame-exact without re-deriving the range.
    const args = ["-framerate", fps.toFixed(4), "-start_number", "0", "-i", "ov%06d.png", ...X264_MP4_ARGS, outName];
    const command = `ffmpeg ${args.join(" ")}`;
    console.info(`$ ${command}`);
    onProgress?.("Encoding the overlay snippet…", 0);
    await runFfmpeg(ff, args, signal);
    onProgress?.("Encoding the overlay snippet… 100%", 1);
    const blob = await readMp4(ff, outName, "ffmpeg produced an empty overlay clip");
    // The blur is in the PNG sequence rather than in this command, so it is named alongside it: the
    // encoding line is what the provenance record quotes as how the file was produced.
    return {
      blob,
      filename: overlayFileName(beh, mode),
      mime: "video/mp4",
      encoding: blurred ? `${command} (frames drawn with ${blurred})` : command,
      technical: await producedDetail(blob, ENCODED_PIXEL_FORMAT),
    };
  } finally {
    for (const name of [...written, outName]) {
      try {
        await ff.deleteFile(name);
      } catch {
        // Best-effort cleanup of ffmpeg's virtual filesystem; a leftover temp file is harmless.
      }
    }
  }
}
