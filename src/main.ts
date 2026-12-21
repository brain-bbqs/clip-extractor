import "./style.css";
import * as sio from "@talmolab/sleap-io.js";
// sleap-io.js parses a .slp in a Worker that `importScripts` h5wasm, from jsDelivr unless handed a
// URL. This is the app's own copy of that package (its self-contained IIFE build, WASM embedded),
// emitted as an asset so the worker runs no third-party code. h5wasm's exports map does not list
// the IIFE build, hence the path into node_modules.
import h5wasmScript from "../node_modules/h5wasm/dist/iife/h5wasm.js?url";
import changelog from "../CHANGELOG.md?raw";
import { getElements, SOURCE_KINDS, type SourceKind } from "./ui/elements";
import {
  bindAccountMenu,
  bindDropzone,
  createHumanSubjectsGate,
  getShellElements,
  initThemeToggle,
  initWhatsNew,
  refreshIdentity,
  renderAuthState,
  renderVersion,
} from "@brain-bbqs/ui";
import { fmtTime, rulerLabel } from "./lib/format";
import {
  defaultSelection,
  frameAt,
  fractionOf,
  hourMarks,
  rulerMarks,
  showsWindow,
  windowFor,
  windowHalfFrames,
  windowHalfSeconds,
  clamp,
  DEFAULT_FPS,
  DEFAULT_WINDOW_HALF_SECONDS,
  type TimelineView,
} from "./lib/timeline";
import { buildFrameOrder, decodeIndex, drawVideoFrame } from "./lib/video";
import { openStreamingBlob, openStreamingUrl, StreamingVideoBackend } from "./lib/streaming";
import {
  LAG_TOLERATED,
  LAG_WINDOWS,
  LAG_WINDOW_MS,
  LagMeter,
  PROXY_CACHE_BYTES,
  PROXY_KEYFRAME_SECONDS,
  PROXY_MAX_DIMENSION,
  proxyDimensions,
  proxyWorthwhile,
} from "./lib/proxy";
import { withTimeout } from "./lib/timeout";
import {
  loadTimeoutRefusal,
  remoteFileSize,
  streamsEfficiently,
  unstreamableRefusal,
  wholeFileRefusal,
  ENCODING_HELPER_URL,
  LOAD_TIMEOUT_MS,
  PARAGRAPH,
  WHOLE_FILE_LIMIT_BYTES,
} from "./lib/streamable";
import { setMessage } from "./ui/linkify";
import { drawPose, labelsToPose } from "./lib/pose";
import {
  POSE_FILE_KINDS,
  poseFileKindOf,
  poseSourceMeta,
  poseVideoMismatches,
  poseVideoWarnings,
  type LoadedVideoMeta,
  type MetadataMismatch,
  type PoseFileKind,
  type PoseSourceMeta,
} from "./lib/match";
import { alignDenseFrames, probeNwbSeriesLength } from "./lib/nwb";
import { paintBlurRegions, type BlurRegion } from "./lib/blur";
import {
  containsHumanSubjects,
  EMBER_INSTANCE,
  fetchArchiveUser,
  fetchDraftMetadata,
  listIncomingDandisets,
  resolveConfig,
  type ArchiveConfig,
  type ArchiveUser,
  type IncomingDandiset,
  type OAuthTokenSet,
} from "@brain-bbqs/ember-client";
import { oauth as productionOAuth, sandboxOAuth } from "./lib/oauth";
import { type ArchiveSource } from "./lib/archives";
import { isAssetDownloadUrl, resolveAssetStreamUrl } from "./lib/embargoed";
import { sandboxSettingsStore, settingsStore as productionSettingsStore, THEME_KEY } from "./lib/settings";
import {
  EMBER_SANDBOX_INSTANCE,
  listSandboxIncomingDandisets,
  readSandbox,
  rememberSandboxLogin,
  takeSandboxLogin,
  withSandboxParam,
} from "./lib/sandbox";
import {
  defaultDeliveryMode,
  deliveryDirectories,
  fileBrowserUrl,
  selectionKind,
  DELIVERY_MODES,
  type DeliveryDirectories,
  type DeliveryMode,
  type SelectionKind,
} from "./lib/delivery";
import { behAssetPath, behEntities, sourcedataOriginalFilename, type BehEntities } from "./lib/bidsPath";
import { audioFormatInfo } from "./lib/audioFormat";
import { bytes, errorMessage, isInterruption, throwIfInterrupted, verbatimFilename } from "@brain-bbqs/utils";
import {
  bundleFileName,
  extractClip,
  extractFrame,
  extractOverlay,
  sidecarFileName,
  type AssetEntities,
  type ExtractedMedia,
  type ExtractProgress,
} from "./lib/extract";
import { tarGzip, type BundleEntry } from "./lib/bundle";
import { memoOne } from "./lib/memo";
import { checksumBlob, uploadAsset, type BlobDigest, type UploadPhase } from "./lib/upload";
import {
  audioTechnicalFields,
  buildBehSidecar,
  buildCompanionSidecar,
  buildSourceDatasetEntry,
  imageTechnicalFields,
  toFileDigest,
  videoTechnicalFields,
  type ProvenanceInput,
  type TechnicalDetail,
} from "./lib/provenance";
import { buildGeneratedByEntry } from "./lib/generatedBy";
import {
  mergedDatasetDescriptions,
  readExistingDatasetDescriptions,
  DATASET_DESCRIPTION_PATH,
  DERIVATIVES_DESCRIPTION_PATH,
  SOURCEDATA_DESCRIPTION_PATH,
  type ExistingDatasetDescriptions,
} from "./lib/datasetDescription";
import { friendlyError } from "./lib/errors";
import { saveBlob } from "./ui/download";
import { StageStatus } from "./ui/stageStatus";
import { createBlurTool } from "./ui/blurTool";
import { createBrowsePane } from "./ui/browsePane";
import { readUrlState, stashUrlState, takeStashedUrlState, writeUrlState, type UrlState } from "./lib/urlState";
import {
  fakeIncomingDatasets,
  fromEmberArchiveSource,
  fromEmberSourceUrl,
  readTestInjection,
  synthesizeAudioVideoFile,
  synthesizeLongVideoFile,
  synthesizeVideoFile,
  type TestInjection,
} from "./lib/testInjection";
import { SELECTOR_MODES } from "./lib/types";
import type { PoseInstance, PoseModel, SelectorMode, SleapLabels, SleapVideoBackend, VideoFrameLike } from "./lib/types";

// Injected at build time from package.json's version (see configs/vite.config.ts).
declare const __APP_VERSION__: string;

const els = getElements();
const shell = getShellElements();
// This app always has the header's account menu; getShellElements leaves it null only for an app
// without sign-in.
if (!shell.account) throw new Error("Expected #oauthSigninBtn to exist in the document");
const account = shell.account;

renderVersion(shell.versionIndicator, __APP_VERSION__);
initWhatsNew(els.whatsNew, { changelog });

// ============================================================
// Live smoketest URL params (see lib/testInjection.ts and docs/README.md's "Live Testing" section)
// ============================================================
// Parsed once, at the top of boot, so every render path below can branch on it before its first
// paint rather than faking a state and then correcting it. Null on every ordinary load: `?test` is
// never present outside of somebody deliberately pasting one of these URLs.
const testInjection = readTestInjection(location.search);

/** How many datasets `?test&num_datasets=` asks the destination picker to fake, or null when it was
 * not given — which is every ordinary load. Read in place of the raw field so the "was it given?"
 * question is asked one way rather than four. */
function fakedDatasetCount(): number | null {
  return testInjection?.numDatasets ?? null;
}

/** The same for `?test&remote_listing=`, which fakes the browse pane's whole listing. */
function fakedListingCount(): number | null {
  return testInjection?.remoteListing ?? null;
}

// ============================================================
// `?sandbox`: sign in to, and call, EMBER's sandbox archive instead (see lib/sandbox.ts)
// ============================================================
// Settled before anything reads a token or the archive's address, since every one of them follows
// it: the OAuth client, the stored settings the token lives in, and the instance each config names.
const sandbox = readSandbox(location.search, takeSandboxLogin());
const archiveInstance = sandbox ? EMBER_SANDBOX_INSTANCE : EMBER_INSTANCE;
const oauth = sandbox ? sandboxOAuth : productionOAuth;
const settingsStore = sandbox ? sandboxSettingsStore : productionSettingsStore;
if (sandbox) {
  // A sandbox sign-in comes back to the bare page address (see lib/sandbox.ts's SANDBOX_LOGIN_KEY),
  // so the flag is put back in the bar here, before the callback rewrites it, for every load after.
  const search = withSandboxParam(location.search);
  if (search !== location.search) history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`);
  console.info(`Sandbox mode: signing in to and calling ${archiveInstance.api} instead of production.`);
}

/** What the stage says with nothing loaded and nothing gone wrong, kept from the markup so a fresh
 * attempt can put it back over the last one's refusal. */
const EMPTY_STAGE_DEFAULT = els.emptyStage.textContent;

// The links the app may put in a message. A message can quote a name taken from the `?url=`
// parameter or an error a server wrote, so what is turned into a link is chosen from this list
// rather than from whatever in the text reads like a URL — see ui/linkify.ts.
const APP_LINKS: readonly string[] = [ENCODING_HELPER_URL];

// Load/seek diagnostics go to the browser console — the interface deliberately has no on-page
// log panel.
type LogClass = "err" | "ok" | "warn" | "";
function log(msg: string, cls: LogClass = ""): void {
  if (cls === "err") console.error(msg);
  else if (cls === "warn") console.warn(msg);
  else console.info(msg);
}

// Since the console is the only place the log goes, it is also the only place anything says a video
// is on its way — so the waiting itself is reported on the stage instead (see ui/stageStatus.ts).
const stageStatus = new StageStatus({ root: els.stageBusy, label: els.stageBusyLabel, detail: els.stageBusyDetail });

const ctx2d = els.view.getContext("2d");
if (!ctx2d) throw new Error("Canvas 2D context unavailable");
const ctx: CanvasRenderingContext2D = ctx2d;

// ============================================================
// Theme toggle (mirrors bbqs-uploader): the pre-paint script configs/vite.config.ts injects into
// index.html already applied any stored override before first paint, so the toggle only has to
// flip and persist it. With nothing stored, data-theme is unset and the OS preference applies.
// ============================================================
initThemeToggle(shell.themeToggle, { storageKey: THEME_KEY });

// ============================================================
// State
// ============================================================
interface AppState {
  backend: SleapVideoBackend | null;
  frameOrder: number[] | null;
  totalFrames: number;
  fps: number;
  width: number;
  height: number;
  sourceName: string;
  sourceUrl: string | null;
  sourceFile: File | null;
  /** Where in the archive this video came from, when it was opened out of the browse pane — the
   * dandiset, its path within it, and the blob its bytes are stored as. Null for a locally dropped
   * file or an arbitrary streamed URL, neither of which the archive has any of this for. The path is
   * where a delivery's `sub-`/`ses-` entities come from (see lib/bidsPath.ts's behEntities; one that
   * names none falls back to `sub-unknown`), and the whole of it is what the derivatives
   * `SourceDatasets` records (see lib/provenance.ts's `buildSourceDatasetEntry`). */
  sourceArchive: ArchiveSource | null;
  cur: number;
  inF: number | null;
  outF: number | null;
  playing: boolean;
  speed: number;
  pose: PoseModel | null;
  /** The pose file behind `pose`, when it came from a local file — kept so it can ride along with
   * an upload. Null for one fetched from a URL, whose bytes were never held locally. */
  poseFile: File | null;
  /** Where `pose` was fetched from, when it came from a URL — the other half of poseFile above, and
   * the only half a link can carry. Null for a local file, and whenever `pose` is null. */
  poseUrl: string | null;
  /** Display name of the loaded pose file, including one loaded from a URL, so a later mismatch can
   * name it. Null whenever `pose` is null. */
  poseName: string | null;
  /** Which format `pose` was read from, so the card's notices name the file the reader dropped.
   * Null whenever `pose` is null. */
  poseKind: PoseFileKind | null;
  /** What the loaded pose file says about the video it was labeled against, re-checked whenever a
   * different video is opened underneath it. Null whenever `pose` is null. */
  poseMeta: PoseSourceMeta | null;
  mode: SelectorMode;
  /** Where the trim track sits in the recording. The track covers a window centred here rather than
   * the whole video once the video is long enough for that to matter (see lib/timeline.ts); until
   * then the window is the whole video and this has nothing to do. */
  viewCenter: number;
  /** How much of the recording the trim track covers either side of `viewCenter`. A working
   * preference rather than anything about the loaded video, so it survives opening another one. */
  windowHalf: number;
  /** Areas blurred out of everything extracted from this video, in source pixels. Placed with the
   * blur tool under the player, which the human-subjects gate reveals (see below). */
  blurRegions: BlurRegion[];
  curBitmap: VideoFrameLike | null;
}

/** What the state holds about the open recording while none is open: where it starts, and what
 * `unloadVideo` puts back. A field listed here is reset by Change video with no second edit, and
 * `state` below does not compile until every field of `AppState` is in one of the three lists.
 * `blurRegions` is not here, because the blur tool owns it and clears it itself. */
const EMPTY_SOURCE = Object.freeze({
  backend: null,
  frameOrder: null,
  curBitmap: null,
  totalFrames: 0,
  fps: DEFAULT_FPS,
  width: 0,
  height: 0,
  sourceName: "",
  sourceUrl: null,
  sourceFile: null,
  sourceArchive: null,
  cur: 0,
  inF: null,
  outF: null,
  viewCenter: 0,
}) satisfies Partial<AppState>;

/** The same for the pose file: what `clearPose` puts back. */
const EMPTY_POSE = Object.freeze({
  pose: null,
  poseFile: null,
  poseUrl: null,
  poseName: null,
  poseKind: null,
  poseMeta: null,
}) satisfies Partial<AppState>;

const state: AppState = {
  ...EMPTY_SOURCE,
  ...EMPTY_POSE,
  // What survives both: how the player is being used, not what is loaded into it.
  playing: false,
  speed: 1,
  mode: "video",
  windowHalf: DEFAULT_WINDOW_HALF_SECONDS,
  blurRegions: [],
};

// Bumped by every successful load, so anything derived from the bytes behind the player (or behind
// the pose) can be keyed to the load it came from — two files can share a name, and re-dropping an
// edited one must not look like the same source. See the delivery caches below.
let sourceGeneration = 0;
let poseGeneration = 0;
// Same idea for the blur areas: moving, resizing or removing one changes every pixel an extraction
// would write, so anything already extracted has to be re-made rather than re-used.
let blurGeneration = 0;

// ============================================================
// The address bar (see lib/urlState.ts)
// ============================================================
// The session is written into the query string as it moves, so the address always links back to
// what is on screen: the streamed video and pose file, the marks made in them, and the description
// typed for the delivery. Reading it back is initFromUrl(), at the bottom of this file.

/** What the bar should be showing, as of now. */
function urlState(): UrlState {
  return {
    url: state.sourceUrl,
    pose: state.poseUrl,
    mode: state.mode,
    inF: state.inF,
    outF: state.outF,
    frame: state.backend ? state.cur : null,
    overlay: els.showPose.checked,
    description: els.selectionDescription.value,
  };
}

/** Puts a session in the bar, without adding a history entry: this is one session being adjusted,
 * not a trail of pages to press Back through. Defaults to the one on screen; the restore below
 * passes the link it was opening when that link did not open. */
function writeUrl(next: UrlState = urlState()): void {
  // A test-injection link belongs to its own harness, flags and all — several of them (`frame`,
  // `mode`) collide with this module's params, and re-serializing would strip those and turn every
  // bare `&flag` into `&flag=`. A mock session is not one anybody links back into anyway.
  if (testInjection) return;
  const search = writeUrlState(location.search, next);
  if (search === location.search) return;
  history.replaceState(history.state, "", `${location.pathname}${search}${location.hash}`);
}

// How long the writes are coalesced for. Every seek, every drag of a handle and every keystroke in
// the description moves the session, and browsers do not take an address change per animation frame
// — Safari counts them and throws once a hundred land inside thirty seconds. Trailing-only, so a
// drag, or a stretch of playback, writes once when it comes to rest.
const URL_SYNC_MS = 400;
let urlSyncTimer: ReturnType<typeof setTimeout> | undefined;

/** Schedules a write of the bar. Safe to call from anything that moves the session. */
function syncUrl(): void {
  clearTimeout(urlSyncTimer);
  urlSyncTimer = setTimeout(writeUrl, URL_SYNC_MS);
}

// ============================================================
// Video loading (remote URL + local file)
// ============================================================
/** An opened source plus the local bytes behind it, if any: `file` is null only for a URL that is
 * genuinely being range-streamed, so extraction and the "upload the original too" option can tell
 * "bytes in hand" from "would have to be fetched". */
interface OpenedSource {
  backend: SleapVideoBackend;
  file: File | null;
}

// Decoded frames the backend keeps as ImageBitmaps. Each one costs width*height*4 bytes of
// (non-JS-heap) memory, so at 1080p a 96-frame cache is ~800MB — enough that a large .slp on the
// heap alongside it pushes the tab into thrashing. 32 still covers the read-ahead window below.
const FRAME_CACHE_SIZE = 32;
// What that count was standing in for: the memory those 32 frames take at 1080p. The streaming
// backend is sized to this rather than to the count, so a smaller picture keeps more frames for the
// same memory (see lib/streaming.ts's frameCacheSize) — enough that a short looping range fits in
// the cache whole and plays round without decoding anything twice. The count stays as the floor,
// and as the size of the sleap-io.js fallback backends, which take nothing else.
const FRAME_CACHE_BYTES = 256 * 1024 * 1024;

// Opening a long recording means reading its container index, which for a multi-gigabyte file is
// itself tens of megabytes over the network. That is a wait worth reporting rather than sitting
// through in silence, so the read is logged as it goes, no more often than this.
const INDEX_PROGRESS_MS = 2000;

// How often the same count is refreshed on the stage, where it is the only sign the tab is doing
// anything at all: often enough to read as movement, rarely enough that a fast source is not
// repainting the overlay on every chunk it receives.
const STAGE_PROGRESS_MS = 250;

/** A throttled reporter for how much of `name` has been read while it is being opened. */
function indexProgress(name: string): (bytesRead: number) => void {
  let lastLog = 0;
  let lastPaint = 0;
  return (bytesRead) => {
    const now = Date.now();
    if (now - lastPaint >= STAGE_PROGRESS_MS) {
      lastPaint = now;
      stageStatus.show(`Loading ${name}…`, `${bytes(bytesRead)} read`);
    }
    if (now - lastLog < INDEX_PROGRESS_MS) return;
    lastLog = now;
    log(`Reading ${name}'s index… ${bytes(bytesRead)} so far`);
  };
}

/** Fetches a whole video, saying how far along it is as it goes. The fallback for a URL that could
 * not be range-streamed, which is the longest wait the app has: the entire recording arrives before
 * a single frame can be drawn, so it is the last place that should look like nothing happening.
 *
 * Refused for a file past {@link WHOLE_FILE_LIMIT_BYTES}, both on the length the server declares and
 * on the bytes that actually arrive — a server that declares no length, or a wrong one, would
 * otherwise fill the tab's memory on the strength of a header nobody checked. */
async function fetchWholeVideo(url: string, name: string): Promise<Blob> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching video`);
  const type = resp.headers.get("content-type") || "video/mp4";
  // Only a server that declares the length can be counted down to; without one the count still says
  // the download is moving.
  const total = Number(resp.headers.get("content-length")) || 0;
  const declared = wholeFileRefusal(total || null);
  if (declared) {
    // The headers are in but the body is not, and an abandoned one goes on being received until
    // the collector gets to it — which for the recordings this refuses is the whole problem.
    void resp.body?.cancel();
    throw new Error(declared);
  }
  const body = resp.body;
  if (!body) return resp.blob();
  const reader = body.getReader();
  const chunks: BlobPart[] = [];
  let read = 0;
  let lastPaint = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    read += value.byteLength;
    if (read > WHOLE_FILE_LIMIT_BYTES) {
      await reader.cancel();
      throw new Error(
        `${name} ran past the ${bytes(WHOLE_FILE_LIMIT_BYTES)} limit on a whole-file download, having never declared its size. ` +
          `Please use the Encoding Helper (${ENCODING_HELPER_URL}) to improve the video accessibility.`,
      );
    }
    const now = Date.now();
    if (now - lastPaint < STAGE_PROGRESS_MS) continue;
    lastPaint = now;
    stageStatus.show(`Downloading ${name}…`, total ? `${bytes(read)} of ${bytes(total)}` : `${bytes(read)} so far`);
  }
  return new Blob(chunks, { type });
}

/** Opens bytes already in hand, falling back through sleap-io.js's backends: its MediaBunny one
 * reads the whole file to index it (see lib/streaming.ts), which is slow but not wrong, and its
 * mp4box one covers files MediaBunny will not open at all. */
async function openLocalBackend(file: File, name: string): Promise<SleapVideoBackend> {
  try {
    return await openStreamingBlob(file, {
      cacheSize: FRAME_CACHE_SIZE,
      cacheBytes: FRAME_CACHE_BYTES,
      onIndexProgress: indexProgress(name),
    });
  } catch (e) {
    log(`Streaming open failed (${errorMessage(e)}); indexing the whole file…`, "warn");
  }
  try {
    return await sio.MediaBunnyVideoBackend.fromBlob(file, name, { cacheSize: FRAME_CACHE_SIZE });
  } catch (e) {
    log(`MediaBunny failed (${errorMessage(e)}); trying mp4box…`, "warn");
    const vb = await sio.createVideoBackend(file, { backend: "mp4box" });
    const maybeReady = (vb as { ready?: Promise<unknown> }).ready;
    if (maybeReady) await maybeReady;
    return vb;
  }
}

/**
 * Refuses a remote source that cannot be read a piece at a time before a byte of it is fetched.
 *
 * Only a container known not to stream is checked, and only that check costs a request: a size is
 * asked of the server for it, because a URL — unlike a video picked out of the archive — arrives
 * with nothing but a name. Everything else goes straight to the streaming open, which settles the
 * question by trying it, and falls through to the whole-file guard in {@link fetchWholeVideo} when
 * the answer is no.
 */
async function refuseUnstreamable(url: string, name: string): Promise<void> {
  if (streamsEfficiently(name)) return;
  stageStatus.show(`Checking ${name}…`);
  const size = await remoteFileSize(url);
  const refusal = unstreamableRefusal(name, size);
  if (refusal) throw new Error(refusal);
  log(`${name} cannot be streamed, so all ${bytes(size)} of it will be downloaded first`, "warn");
}

async function openVideoBackend(source: File | string, name: string): Promise<OpenedSource> {
  if (typeof source === "string") {
    await refuseUnstreamable(source, name);
    try {
      const backend = await openStreamingUrl(source, {
        cacheSize: FRAME_CACHE_SIZE,
        cacheBytes: FRAME_CACHE_BYTES,
        onIndexProgress: indexProgress(name),
        // A URL's frames are found by reading the container, and a file whose container does not
        // say where they are leaves reading the file itself as the only way — which over a network
        // is the recording pulled through it whole, silently, for as long as that takes.
        maxIndexBytes: WHOLE_FILE_LIMIT_BYTES,
      });
      return { backend, file: null };
    } catch (e) {
      // What the open failed with is left here rather than carried into the refusal: it is a
      // sentence about container internals, and the refusal is about a file being too large to
      // fetch and where to have it re-encoded.
      log(`Range/stream open failed (${errorMessage(e)}); downloading full file…`, "warn");
      stageStatus.show(`Downloading ${name}…`);
      const blob = await fetchWholeVideo(source, name);
      const file = new File([blob], name, { type: blob.type || "video/mp4" });
      return { backend: await openLocalBackend(file, name), file };
    }
  }
  return { backend: await openLocalBackend(source, name), file: source };
}

/**
 * Where a video that would not open says so.
 *
 * There are two places it can be said, and the one to use is wherever the video was asked for. The
 * stage answers for a URL and a dropped file, which is what the picker above it opened; the browse
 * pane answers for a video picked out of a list, since that list is what is being read at the time
 * and the pane goes on standing whether or not another video is already playing behind it.
 *
 * What must not happen is both at once. Every attempt starts by clearing the pair (see
 * {@link clearLoadMessages}), so a refusal is never read beside the one before it.
 */
type LoadFailureReport = (name: string, message: string) => void;

/** The refusal's first line, the same wherever the rest of it is set out. */
function failureHeadline(name: string): string {
  return `${name} cannot be opened.`;
}

/** Says so on the stage. Only where there is no video on it: with one loaded the stage is the
 * picture, and a line written under it would be written where nobody is looking. */
const stageFailure: LoadFailureReport = (name, message) => {
  if (state.backend) return;
  setMessage(els.emptyStage, `${failureHeadline(name)}${PARAGRAPH}${message}`, APP_LINKS);
  // The load that raised the stage has failed, so syncVideoStep has just taken it back down again.
  // It stays up to hold the refusal: put away with the picker, the answer would go with it.
  els.stage.hidden = false;
};

/** Says so in the browse pane, for a video picked out of it. */
const browseFailure: LoadFailureReport = (name, message) => {
  browsePane.say(`${failureHeadline(name)}${PARAGRAPH}${message}`, "err");
};

/** Takes down whatever the last attempt left behind, on both surfaces. Called as an attempt
 * begins, so the two can never be on screen together. */
function clearLoadMessages(): void {
  browsePane.say("");
  if (!state.backend) els.emptyStage.textContent = EMPTY_STAGE_DEFAULT;
}

async function loadVideo(
  source: File | string,
  name: string,
  url: string | null = null,
  report: LoadFailureReport = stageFailure,
  /** Where in the archive it was opened from, when it was — see AppState.sourceArchive. */
  archive: ArchiveSource | null = null,
): Promise<void> {
  stopPlay();
  clearLoadMessages();
  log(`Loading video: ${name}…`);
  // Raised before the indicator below, which lives on the stage: with nothing loaded the stage is
  // off screen, and a wait reported onto a hidden element is a wait reported nowhere.
  els.stage.hidden = false;
  // Raised before the first await, and lowered once there is a frame on the stage — or an error in
  // the console — so the wait is never unaccounted for.
  stageStatus.show(`Loading ${name}…`);
  try {
    // A file that reaches here already looks like it should play — its container streams, or it
    // arrived as bytes the picker accepted — so nothing beyond this point is expected to run long.
    // A hang inside it (a stalled request, a decoder waiting on a frame that never comes) would
    // otherwise look exactly like an ordinary wait for as long as nobody cuts it off.
    const { backend, file } = await withTimeout(openVideoBackend(source, name), LOAD_TIMEOUT_MS, loadTimeoutRefusal(name));
    // Dropping the reference to the outgoing backend frees neither its decoded frames — ImageBitmaps
    // hold memory the collector does not account for — nor, for a streamed URL, the requests its
    // source still has in flight. Closed only once the replacement is open, so a load that fails
    // leaves the video that was on screen playable.
    state.backend?.close?.();
    state.curBitmap = null;
    state.backend = backend;
    state.frameOrder = await buildFrameOrder(backend);
    const shape = backend.shape ?? [];
    state.height = shape[1] || backend.height || 0;
    state.width = shape[2] || backend.width || 0;
    state.totalFrames = backend.numFrames ?? shape.at(0) ?? 0;
    state.fps = backend.fps || DEFAULT_FPS;
    // A new recording opens at its start, like the playhead below it.
    state.viewCenter = 0;
    state.sourceName = name;
    state.sourceUrl = url;
    state.sourceArchive = archive;
    // loadVideo fully owns source state: this is either the dropped File, the one the stream
    // fallback materialized, or null for a live-streamed URL — never a previous load's leftover.
    state.sourceFile = file;
    sourceGeneration++;
    clearDeliveryOutcomes();
    // A recording opens with a snippet already marked out on it rather than with bare handles and a
    // range that silently means all of it, and with the playhead on that snippet's first frame
    // rather than back at the start of the recording — see resetSelection.
    resetSelection();
    // Blur areas are placed in the pixels of the video that was on screen when they were drawn.
    // Another recording puts something else under them, so they are dropped rather than carried
    // over onto a frame nobody has looked at.
    blurTool.clearRegions();
    prefetched = null;
    prefetchInFlight = false;
    dropProxy();
    els.view.width = state.width;
    els.view.height = state.height;
    els.emptyStage.style.display = "none";
    els.view.style.display = "block";
    els.overlayInfo.style.display = "block";
    enablePlayer(true);
    // The picker has done its job: from here the card is the player.
    syncVideoStep();
    // The radius controls are bounded by the frame, so they only mean anything once one is loaded.
    blurTool.resetRadius();
    log(`Loaded ${state.width}×${state.height}, ${state.totalFrames} frames @ ${state.fps.toFixed(2)} fps`, "ok");
    recheckPose();
    // Forced, since resetSelection has already put state.cur where the playhead belongs and there is
    // no frame on the stage yet to match it; and never as a shift-extend, since nothing was scrubbed
    // over — a key held down while a video loaded is not a gesture on the marks it arrives with.
    await seek(state.cur, true, false);
    updateSelUI();
  } catch (e) {
    log(`Video error: ${errorMessage(e)}`, "err");
    console.error(e);
    // Nothing opened, so the card goes back to being the picker — the refusal below is reported
    // onto it, or onto the stage, which stageFailure raises again for the purpose.
    syncVideoStep();
    // A load that failed has to say so where it was asked for: otherwise the indicator comes down
    // and the page goes back to inviting a file as though nothing had happened.
    // Set through linkify because a refusal names where the file can be re-encoded, and a URL
    // nobody can click is only half an answer.
    report(name, friendlyError(e));
  } finally {
    stageStatus.hide();
  }
}

/** Which half of the merged card is on screen. Until a recording is open the card is the file
 * picker; from then on it is the player, and Change video is the way back to the picker. The
 * delivery card follows the player: nothing can be described, named or sent until there is
 * something to take a selection out of. */
function syncVideoStep(): void {
  const loaded = state.backend !== null;
  els.sourcePicker.hidden = loaded;
  els.srcSeg.hidden = loaded;
  els.loadedSource.hidden = !loaded;
  els.modeSeg.hidden = !loaded;
  els.stage.hidden = !loaded;
  els.playerControls.hidden = !loaded;
  els.deliverCard.hidden = !loaded;
  els.loadedSourceName.textContent = state.sourceName;
  // The name is elided to whatever the row leaves it, so the whole of it — the URL, where it was
  // streamed from one — goes where hovering will show it.
  els.loadedSourceName.title = state.sourceUrl ?? state.sourceName;
  // The overlay switch is part of the picture, so it comes and goes with it.
  syncPoseStepEnabled();
}

/**
 * Closes the recording and puts the picker back.
 *
 * Everything marked in the video goes with it: the snippet, the blur areas placed on its pixels and
 * the description written for the selection all describe a recording that is no longer on screen,
 * and a description carried over onto the next one would travel with a clip it was never about. The
 * pose file is left alone — it is its own step, with its own way back, and it is re-checked against
 * whatever opens next exactly as it would be if it had been dropped in afterwards.
 */
function unloadVideo(): void {
  stopPlay();
  state.backend?.close?.();
  Object.assign(state, EMPTY_SOURCE);
  // Same reasoning as a load: anything derived from the bytes that were behind the player stops
  // describing what is on screen the moment they are gone.
  sourceGeneration++;
  blurTool.clearRegions();
  prefetched = null;
  prefetchInFlight = false;
  dropProxy();
  els.view.style.display = "none";
  els.overlayInfo.style.display = "none";
  els.emptyStage.style.display = "";
  els.emptyStage.textContent = EMPTY_STAGE_DEFAULT;
  els.selectionDescription.value = "";
  clearDeliveryOutcomes();
  enablePlayer(false);
  updateSelUI();
  syncVideoStep();
  // Clears any mismatch the pose file was refused over: it was raised against the video that has
  // just gone, and the next one gets to be judged on its own terms.
  recheckPose();
  renderFrame();
  syncUrl();
}

// ============================================================
// Pose file loading
// ============================================================
/** The open video's own metadata, for comparison against a `.slp`'s. Null when none is open. */
function loadedVideoMeta(): LoadedVideoMeta | null {
  if (!state.backend) return null;
  return { name: state.sourceName, frames: state.totalFrames, width: state.width, height: state.height, fps: state.fps };
}

/** Drops whatever pose file was loaded, leaving the card free to report why. */
function clearPose(): void {
  Object.assign(state, EMPTY_POSE);
  poseGeneration++;
  clearDeliveryOutcomes();
  syncPoseStep();
  // Nothing is loaded, so there is no pair left to caution anyone about.
  els.slpWarning.hidden = true;
  syncUrl();
}

/** The pose card's own version of syncVideoStep: the dropzone until a pose file is read, what was
 * read from then on, with Change pose file as the way back. */
function syncPoseStep(): void {
  const loaded = state.pose !== null;
  els.slpDropzone.hidden = loaded;
  els.slpStatus.hidden = !loaded;
  els.slpNameLabel.textContent = state.poseName ?? "";
  els.slpNameLabel.title = state.poseUrl ?? state.poseName ?? "";
}

/** Says which pose file is loaded and how much of the recording it labels. */
function showPoseLoaded(labeledFrames: number): void {
  els.slpBadge.textContent = `${labeledFrames} frames`;
  els.slpBadge.className = "badge ok";
  els.slpError.hidden = true;
  syncPoseStep();
}

/** A pose that has been read and has passed the check against the open video: every field
 * `clearPose` resets, with nothing missing but whichever of `poseFile` and `poseUrl` it did not come
 * from. */
type LoadedPose = Pick<AppState, keyof typeof EMPTY_POSE> & {
  pose: PoseModel;
  poseName: string;
  poseKind: PoseFileKind;
  poseMeta: PoseSourceMeta;
};

/** Installs `loaded` and brings everything that depends on it up to date. `video` is the open
 * recording, or null when none is open yet, in which case there is no pair to caution anyone about
 * until one is (see `recheckPose`). */
function adoptPose(loaded: LoadedPose, video: LoadedVideoMeta | null): void {
  Object.assign(state, loaded);
  poseGeneration++;
  clearDeliveryOutcomes();
  showPoseLoaded(loaded.pose.byFrame.size);
  // Raised after the load rather than instead of it: the pose is on screen either way.
  if (video) showPoseWarnings(loaded.poseName, video, poseVideoWarnings(loaded.poseMeta, video, loaded.poseKind));
  else els.slpWarning.hidden = true;
  renderFrame();
  syncUrl();
}

/** Fills one of the card's notice blocks with a headline and a line per reason. */
function fillNotice(title: HTMLParagraphElement, list: HTMLUListElement, headline: string, reasons: string[]): void {
  title.textContent = headline;
  list.replaceChildren(
    ...reasons.map((reason) => {
      const li = document.createElement("li");
      li.textContent = reason;
      return li;
    }),
  );
}

/** Puts the card into its refused state: nothing loaded, and the reasons why. */
function showPoseError(headline: string, reasons: string[]): void {
  clearPose();
  fillNotice(els.slpErrorTitle, els.slpErrorList, headline, reasons);
  els.slpError.hidden = false;
  renderFrame();
}

/** Flags differences that did not stop the `.slp` loading — the pose is on screen, and this says
 * what about the pair is worth a second look before anything is extracted from it. */
function showPoseWarnings(name: string, video: LoadedVideoMeta, warnings: string[]): void {
  els.slpWarning.hidden = warnings.length === 0;
  if (!warnings.length) return;
  fillNotice(els.slpWarningTitle, els.slpWarningList, `"${name}" may not be the annotations for "${video.name}".`, warnings);
  for (const w of warnings) log(`SLP/video difference: ${w}`, "warn");
}

/** Refuses a pose file that describes a different recording, naming every field that disagrees: a
 * pose overlaid on the wrong video is wrong in a way that still looks like an annotation. */
function rejectPose(name: string, kind: PoseFileKind, video: LoadedVideoMeta, mismatches: MetadataMismatch[]): void {
  showPoseError(
    `"${name}" does not match "${video.name}".`,
    mismatches.map((m) => `${m.field}: ${m.pose} in the ${kind}, ${m.video} in the video.`),
  );
  log(`SLP mismatch: ${name} does not match ${video.name} (${mismatches.map((m) => m.field.toLowerCase()).join(", ")})`, "err");
}

/** Re-runs the comparison after a video is opened under an already-loaded pose file — the pair can
 * be assembled in either order, and swapping the video out is just as able to break the match. */
function recheckPose(): void {
  // Any notice still on the card was raised against the video that just went away, so both are
  // cleared before the new pairing is judged on its own terms.
  els.slpError.hidden = true;
  els.slpWarning.hidden = true;
  const video = loadedVideoMeta();
  if (!state.poseMeta || !state.poseName || !state.poseKind || !video) return;
  const mismatches = poseVideoMismatches(state.poseMeta, video);
  if (mismatches.length) {
    rejectPose(state.poseName, state.poseKind, video, mismatches);
    return;
  }
  // An `.nwb`'s frame indices can only be trusted against a known video length, so the alignment
  // that could not run at load time runs now. It is a no-op on anything already aligned.
  if (state.pose) {
    const aligned = alignDenseFrames(state.pose, state.poseMeta.seriesLength, video.frames);
    if (aligned !== state.pose) {
      state.pose = aligned;
      poseGeneration++;
      clearDeliveryOutcomes();
      log("NWB pose samples re-indexed onto the video's frames", "warn");
    }
  }
  showPoseWarnings(state.poseName, video, poseVideoWarnings(state.poseMeta, video, state.poseKind));
}

/** Which reader a pose file goes to (see lib/match.ts's `POSE_FILE_EXTENSIONS`). A name that
 * carries none of those extensions, as a pose file named by a URL may, goes to SLEAP's. */
function poseFileKind(name: string): PoseFileKind {
  return poseFileKindOf(name) ?? ".slp";
}

/** An `.nwb`'s bytes, whether it was dropped in or named by a URL. Unlike the `.slp` path — where
 * sleap-io.js streams a remote file over range requests — the whole file is pulled down, because
 * the labels and the pose series length are read from it separately and both readers want the
 * bytes; fetching once and handing the same buffer to each is cheaper than opening it twice. */
async function nwbBytes(source: File | string): Promise<ArrayBuffer> {
  if (source instanceof File) return source.arrayBuffer();
  const res = await fetch(source);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return res.arrayBuffer();
}

async function loadPoseFile(source: File | string, name: string): Promise<void> {
  // A pose file can arrive via the main dropzone or a URL param while the annotations step is still
  // toggled off — reveal the step so the load has somewhere visible to land.
  enablePoseStep();
  const kind = poseFileKind(name);
  log(`Parsing ${POSE_FILE_KINDS[kind].label}: ${name}…`);
  try {
    let labels: SleapLabels;
    // Only ndx-pose predictions have a series to measure, and only they need it: everything else
    // records the video's shape where lib/match.ts can already find it.
    let seriesLength: number | null = null;
    if (kind === ".nwb") {
      const bytes = await nwbBytes(source);
      labels = await sio.loadNwb(bytes);
      seriesLength = await probeNwbSeriesLength(bytes);
    } else {
      // Absolute, because the worker is built from a Blob and would resolve a relative path
      // against its blob: URL.
      const h5wasmUrl = new URL(h5wasmScript, document.baseURI).href;
      labels = await sio.loadSlp(source, { openVideos: false, h5: { h5wasmUrl } });
    }
    const meta = poseSourceMeta(labels, seriesLength);
    const video = loadedVideoMeta();
    // Checked before anything is kept, so a mismatched file never reaches the overlay, the
    // annotations sidecar or an upload. With no video open yet there is nothing to check against;
    // loadVideo() runs the same comparison once one is.
    if (video) {
      const mismatches = poseVideoMismatches(meta, video);
      if (mismatches.length) {
        rejectPose(name, kind, video, mismatches);
        return;
      }
    }
    const parsed = labelsToPose(labels);
    // With no video open the series length has nothing to be dense against, so this waits for
    // recheckPose() to run it once one is.
    const pose = alignDenseFrames(parsed, seriesLength, video?.frames ?? null);
    if (pose !== parsed) log("NWB pose samples re-indexed onto the video's frames", "warn");
    log(`Pose loaded: ${pose.skeleton.nodes.length} nodes, ${pose.tracks.length} tracks, ${pose.byFrame.size} labeled frames`, "ok");
    adoptPose(
      {
        pose,
        poseMeta: meta,
        poseName: name,
        poseKind: kind,
        // Only after a successful parse: a file this app could not read is not one to hand to the
        // archive.
        poseFile: source instanceof File ? source : null,
        poseUrl: source instanceof File ? null : source,
      },
      video,
    );
  } catch (e) {
    // A file that could not be read has to say so on the card too: the console is not where someone
    // dropping a pose file is looking, and a silent failure is indistinguishable from a check that
    // never ran.
    showPoseError(`"${name}" could not be read as ${POSE_FILE_KINDS[kind].expected}.`, [friendlyError(e)]);
    log(`SLP error: ${errorMessage(e)}`, "err");
    console.error(e);
  }
}

// ============================================================
// Rendering
// ============================================================
/** Draws the frame in hand, with the overlay and caption for frame `at`. That is the playhead's
 * frame unless a seek says otherwise: a frame that landed after the playhead had already been sent
 * on is drawn as the frame it is, not captioned as the one it is standing in for. */
function renderFrame(at: number = state.cur): void {
  if (!state.curBitmap) return;
  ctx.clearRect(0, 0, els.view.width, els.view.height);
  drawVideoFrame(state.curBitmap, ctx, state.width, state.height);
  // On the player for the same reason it is in the extraction: what is on screen is what will be
  // written, so a blur area is judged against the pixels it actually hides rather than a ring
  // drawn over an unobscured face.
  paintBlurRegions(ctx, state.blurRegions, state.width, state.height);
  if (state.pose && els.slpToggle.checked && els.showPose.checked)
    drawPose(ctx, state.pose.byFrame.get(at), state.pose.skeleton, state.width);
  els.overlayInfo.textContent = caption(at);
}

/** The line over the picture: which frame this is, and what the player has to say about how it is
 * being played (see playbackNote below). */
function caption(at: number): string {
  const note = playbackNote();
  return `frame ${at} / ${state.totalFrames - 1}  ·  ${fmtTime(at, state.fps)}${note ? `  ·  ${note}` : ""}`;
}

// ============================================================
// Blur tool
// ============================================================
// Circular areas placed over anything that identifies a subject, wired up in ui/blurTool.ts. The
// areas themselves stay in state.blurRegions, since the player draws them, the delivery card reads
// them and every extraction carries them; the tool below owns the rings, the controls, and what
// happens when either is used. Whether it is offered at all is the human-subjects gate's answer,
// further down — or an area already placed, which must stay removable however the destination
// changed underneath it.

const blurTool = createBlurTool(els, {
  regions: () => state.blurRegions,
  setRegions: (regions) => {
    state.blurRegions = regions;
  },
  frame: () => ({ loaded: state.backend !== null, width: state.width, height: state.height }),
  busy: () => deliveryBusy,
  offered: () => humanSubjectsFlagged(),
  // Moving, resizing or removing an area changes every pixel an extraction would write, so anything
  // already extracted has to be re-made rather than re-used.
  markChanged: () => {
    blurGeneration++;
    clearDeliveryOutcomes();
  },
  renderFrame: () => renderFrame(),
  updateDeliveryGate: () => updateDeliveryGate(),
});

// ============================================================
// Transport / seeking
// ============================================================
let seeking = false;
let pendingSeek: number | null = null;

// Read-ahead bookkeeping. Frames are decoded a window at a time, ahead of where the playhead is,
// and one at a time only when no window covers them. The difference is not a small one: a frame
// asked for on its own starts a fresh decoder at the key frame before it and decodes forward from
// there, so it costs anywhere from one decode to a whole group of pictures depending on where in
// the group it sits, while a window is one decoder run in display order with every frame decoded
// once. Ask once per window, and never while a request is outstanding.
//
// Measured on a 1920x1080 clip (software decode), distinct frames rendered per second and the worst
// stall: a window per seek 1.8fps/1900ms, one per window 5.6fps/1000ms. A smaller window is worse,
// not better — 8 frames re-arms so often that a decode is almost always in flight, back down to
// 2.2fps.
//
// Playback reads ahead too, and around the loop: the window is measured in play order, so near the
// end of the marked range it carries on from the range's start, and the wrap lands on frames already
// decoded instead of on a seek back to a key frame. Playback used to be the one place that did not
// read ahead, because sleap-io.js's getFrame() waits on any in-flight range decode before it will
// serve even a cached frame, which made every played frame wait on a whole window. That still holds
// for its backends, which are the fallbacks and keep the old rule; the app's own streaming backend
// serves a frame out of a window still being decoded as soon as that frame lands (see
// lib/streaming.ts), which is exactly what a player wants from a decoder running just ahead of it.
// Asking for played frames one by one instead ran at the decoder's worst case, unevenly — a frame
// period that swung with each frame's place in its group of pictures — and on a phone, where the
// decoder is slower to begin with, that was a stutter.
const PREFETCH_AHEAD = 30;
// Re-arm this far before the window's end, so the next range is in flight before it is needed.
const PREFETCH_MARGIN = 10;
/** The frames last asked for: `count` of them from `from`, in play order, out of `backend`. `loop`
 * is the range play order wraps in when the window was asked for during playback, and null for a
 * window read while scrubbing, which runs in the recording's own order and never wraps. */
let prefetched: { from: number; count: number; loop: [number, number] | null; backend: SleapVideoBackend } | null = null;
let prefetchInFlight = false;

// ---- The lighter copy played once the player falls behind (see lib/proxy.ts) ----
/** The copy of `lo..hi`, opened as a backend of its own: its frame `i` is the recording's `lo + i`,
 * and `frameOrder` is its own decode-order map, as the recording has one. */
interface PlaybackProxy {
  lo: number;
  hi: number;
  backend: StreamingVideoBackend;
  frameOrder: number[] | null;
}
let proxy: PlaybackProxy | null = null;
/** A copy being made: the range it is of, how far along it is, and what gives it up. */
let proxyBuild: { lo: number; hi: number; percent: number; controller: AbortController } | null = null;
/** A range no copy could be made of, so the attempt is not repeated every time playback lags. */
let proxyRefused: { lo: number; hi: number } | null = null;
const lagMeter = new LagMeter(LAG_WINDOW_MS, LAG_TOLERATED, LAG_WINDOWS);
/** Whether the frame on screen is the copy's, so that stopping can put the recording's own back. */
let shownFromProxy = false;

/** Where a frame is decoded from: a backend, the decode-order map to go through, and what to take
 * off the frame number first (the copy's frames start at its range's In). */
interface FrameSource {
  backend: SleapVideoBackend;
  order: number[] | null;
  offset: number;
  copy: boolean;
}

/** The copy, while playback runs over exactly the range it holds. Exactly: frame mode loops the
 * whole recording, over which a copy of the marked range would cover some frames and not others,
 * and one window read ahead cannot straddle two backends. */
function activeProxy(): PlaybackProxy | null {
  if (!state.playing || !proxy) return null;
  const [lo, hi] = loopRange();
  return proxy.lo === lo && proxy.hi === hi ? proxy : null;
}

/** Where `frame` is decoded from: the copy while playback runs over it, the recording otherwise. */
function frameSource(frame: number): FrameSource | null {
  const copy = activeProxy();
  if (copy && frame >= copy.lo && frame <= copy.hi) return { backend: copy.backend, order: copy.frameOrder, offset: copy.lo, copy: true };
  return state.backend ? { backend: state.backend, order: state.frameOrder, offset: 0, copy: false } : null;
}

/** The index `frame` has in `source`. */
function decodeAt(source: FrameSource, frame: number): number {
  return decodeIndex(source.order, frame - source.offset);
}

/** What the caption says about the copy: that one is being made, and how far along it is. Nothing
 * once it plays — smooth playback is its own announcement, and a note that stayed up for the whole
 * loop read as something still going on. */
function playbackNote(): string {
  return proxyBuild ? `preparing a lighter copy for playback… ${proxyBuild.percent}%` : "";
}

/** Playback has fallen behind: make a copy of the loop, if one is worth making and none is in hand
 * or on its way. Only for the streaming backend, which is the one that can re-encode a range, and
 * not while a delivery has the decoder busy with the range already. */
function considerProxy(): void {
  const backend = state.backend;
  if (!(backend instanceof StreamingVideoBackend) || state.mode !== "video" || proxy || proxyBuild || deliveryBusy) return;
  const [lo, hi] = selRange();
  if (proxyRefused && proxyRefused.lo === lo && proxyRefused.hi === hi) return;
  if (!proxyWorthwhile(hi - lo + 1, state.fps)) return;
  void buildProxy(backend, lo, hi);
}

async function buildProxy(backend: StreamingVideoBackend, lo: number, hi: number): Promise<void> {
  const controller = new AbortController();
  const build = { lo, hi, percent: 0, controller };
  proxyBuild = build;
  const generation = sourceGeneration;
  const size = proxyDimensions(state.width, state.height, PROXY_MAX_DIMENSION);
  log(
    `Playback is falling behind the recording; making a lighter ${size.width}×${size.height} copy of frames ${lo}–${hi} to play instead…`,
  );
  try {
    const blob = await backend.renderProxy(lo, hi, {
      ...size,
      keyFrameSeconds: PROXY_KEYFRAME_SECONDS,
      signal: controller.signal,
      onProgress: (fraction) => {
        const percent = Math.floor(fraction * 100);
        if (percent === build.percent) return;
        build.percent = percent;
        // The caption alone: redrawing the whole frame for a figure would cost the player it is
        // already struggling to keep up.
        els.overlayInfo.textContent = caption(state.cur);
      },
    });
    const copy = await openStreamingBlob(blob, { cacheSize: FRAME_CACHE_SIZE, cacheBytes: PROXY_CACHE_BYTES });
    // Given up on, or the recording under it changed, while the copy was being made.
    if (controller.signal.aborted || generation !== sourceGeneration) {
      copy.close();
      return;
    }
    // A copy whose frames do not line up one for one with the range's would play the wrong frame
    // under every number, which is worse than the stutter.
    const frames = hi - lo + 1;
    if (copy.numFrames !== frames) {
      copy.close();
      throw new Error(`the copy holds ${copy.numFrames} frames where the range has ${frames}`);
    }
    proxy = { lo, hi, backend: copy, frameOrder: await buildFrameOrder(copy) };
    log(`Playing frames ${lo}–${hi} from the lighter copy`, "ok");
  } catch (e) {
    if (controller.signal.aborted) return;
    proxyRefused = { lo, hi };
    log(`Could not make a lighter copy of frames ${lo}–${hi} for playback: ${errorMessage(e)}`, "warn");
  } finally {
    if (proxyBuild === build) proxyBuild = null;
    els.overlayInfo.textContent = caption(state.cur);
  }
}

/** Forgets the copy, and gives up one being made: the range it was of, or the recording it was of,
 * has moved on. */
function dropProxy(): void {
  proxyBuild?.controller.abort();
  proxyBuild = null;
  proxy?.backend.close();
  proxy = null;
  proxyRefused = null;
  shownFromProxy = false;
}

/** The stretch playback runs over and loops in. The marked range in snippet mode; the whole
 * recording in frame mode, whose selection is the playhead itself, so penning playback inside a
 * range nothing on screen mentions would look like a stuck player. */
function loopRange(): [number, number] {
  return state.mode === "video" ? selRange() : [0, state.totalFrames - 1];
}

/** Whether the frames read ahead out of `backend` still run comfortably past `target` in the order
 * they were asked for — or hold the whole loop they were asked for in, after which there is nothing
 * left to read ahead of. */
function readAheadCovers(target: number, backend: SleapVideoBackend): boolean {
  if (!prefetched || prefetched.backend !== backend) return false;
  const { from, count, loop } = prefetched;
  let offset = target - from;
  // Behind the window's start is ahead of it again once the loop has wrapped.
  if (loop && offset < 0 && target >= loop[0] && target <= loop[1]) offset += loop[1] - loop[0] + 1;
  if (offset < 0 || offset >= count) return false;
  return offset + PREFETCH_MARGIN < count || (loop !== null && count >= loop[1] - loop[0] + 1);
}

/** Asks `source` for frames `lo..hi` of the recording, in display order. */
function readAhead(source: FrameSource, lo: number, hi: number): Promise<void> {
  if (typeof source.backend.prefetch !== "function") return Promise.resolve();
  // Decode order may be locally reordered (B-frames), so bound the range by min/max.
  const a = decodeAt(source, lo);
  const b = decodeAt(source, hi);
  return source.backend.prefetch(Math.min(a, b), Math.max(a, b));
}

function schedulePrefetch(target: number): void {
  const source = frameSource(target);
  if (!source || typeof source.backend.prefetch !== "function" || prefetchInFlight) return;
  const { backend } = source;
  // See the note above: only the streaming backend serves a frame out of a window still being
  // decoded, so only it reads ahead of a playing head.
  if (state.playing && !(backend instanceof StreamingVideoBackend)) return;
  if (readAheadCovers(target, backend)) return;
  const range = loopRange();
  const loop = state.playing && target >= range[0] && target <= range[1] ? range : null;
  const first = loop ? loop[0] : 0;
  const last = loop ? loop[1] : state.totalFrames - 1;
  // The window itself: this frame and the next PREFETCH_AHEAD after it in play order, which is
  // cut short by the recording's end when not looping and by the loop's own length when it is.
  const count = Math.min(PREFETCH_AHEAD + 1, loop ? last - first + 1 : last - target + 1);
  if (count <= 1) return;
  const headEnd = Math.min(target + count - 1, last);
  // What runs past the loop's end comes back round from its start.
  const wrapped = target + count - 1 - last;
  prefetched = { from: target, count, loop, backend };
  prefetchInFlight = true;
  let window = readAhead(source, target, headEnd);
  if (wrapped > 0) window = window.then(() => readAhead(source, first, first + wrapped - 1));
  window
    .catch(() => {})
    .finally(() => {
      prefetchInFlight = false;
    });
}
// How long a frame may be waited on before the stage says it is being waited on. Long enough that
// the frames served straight from the decoded-frame cache — most of them — never flash anything,
// short enough that a seek into a stretch that has to come over the network says so before the
// player looks stuck on the frame it was already showing.
const FRAME_WAIT_MS = 250;

// Shift-held seeking extends the selection to cover the frames scrubbed over (video mode only).
let shiftHeld = false;
let shiftAnchor: number | null = null;

/** Puts a decoded frame on the stage as frame `at`, from the copy or not as `copy` says.
 *
 * Drawn as the frame it is, and the playhead left where the newest seek put it. A newer seek may
 * well have come in while this frame decoded — during playback, that is every frame that takes
 * longer than a frame period — and pulling the playhead back onto this one meant the next step was
 * taken from behind, so the picture went backwards a frame as often as a frame was late. */
function showFrame(frame: VideoFrameLike, at: number, copy: boolean): void {
  state.curBitmap = frame;
  shownFromProxy = copy;
  // A frame due that reached the screen, which is what the lag meter counts against the frames due.
  if (state.playing) lagMeter.drew();
  renderFrame(at);
}

/** `extend` is what makes a shift-held seek grow the range; a seek the app makes on its own behalf
 * (settling a panned window) passes false, since nothing was scrubbed over to include. */
async function seek(frame: number, force = false, extend = true): Promise<void> {
  frame = clamp(frame | 0, 0, state.totalFrames - 1);
  if (extend && shiftHeld && state.mode === "video") growSelection(frame);
  if (frame === state.cur && !force && state.curBitmap) return;
  state.cur = frame;
  followPlayhead();
  if (seeking) {
    pendingSeek = frame;
    updateSelUI();
    return;
  }
  seeking = true;
  // A frame the cache already holds is served in the time it takes to draw it, and one that has to
  // be decoded off a stream is a network round trip — the same call, with three orders of magnitude
  // between them. Rather than guess which this is, say so only once it has taken long enough to be
  // worth saying (see ui/stageStatus.ts), which leaves ordinary scrubbing untouched.
  stageStatus.showAfter(FRAME_WAIT_MS, "Loading frame…");
  try {
    do {
      const target = pendingSeek == null ? frame : pendingSeek;
      pendingSeek = null;
      const source = frameSource(target);
      if (!source) break;
      try {
        const f = await source.backend.getFrame(decodeAt(source, target));
        if (f) showFrame(f, target, source.copy);
        schedulePrefetch(target);
      } catch (e) {
        log(`Seek error: ${errorMessage(e)}`, "err");
      }
      // A concurrent call to seek() (this is re-entrant: the loop below awaits, and another
      // invocation can run and set pendingSeek during that await) may have queued a newer target
      // while this iteration's getFrame() was in flight — TS's flow analysis only sees this
      // function's own literal assignments and can't account for that, hence the cast.
    } while ((pendingSeek as number | null) !== null);
  } finally {
    stageStatus.hide();
    seeking = false;
  }
  updateSelUI();
}

let rafId: number | null = null;
let lastT = 0;
let accum = 0;
function playLoop(t: number): void {
  if (!state.playing) return;
  if (!lastT) {
    lastT = t;
    lagMeter.reset(t);
  }
  const dt = (t - lastT) / 1000;
  lastT = t;
  accum += dt * state.fps * state.speed;
  // Frames due against frames drawn: a player that cannot keep up gets a lighter copy to play.
  if (lagMeter.check(t, state.fps * state.speed)) considerProxy();
  if (accum >= 1) {
    const step = Math.floor(accum);
    accum -= step;
    let next = state.cur + step;
    // Playback loops over the marked range in snippet mode (see loopRange). Frame mode keeps those
    // marks, so switching back restores them, but ignores them here.
    const [lo, hi] = loopRange();
    // Wrapping on either side, not just the far end: a playhead left ahead of In would otherwise
    // play the whole run-up to the snippet before the first loop brought it inside.
    if (next > hi || next < lo) next = lo;
    void seek(next);
  }
  rafId = requestAnimationFrame(playLoop);
}
function startPlay(): void {
  if (state.playing || !state.backend) return;
  // Start inside the snippet rather than wherever the playhead was left: the handles are dragged
  // without moving it, so pressing play on a fresh range would otherwise begin outside the band.
  if (state.mode === "video") {
    const [lo, hi] = selRange();
    if (state.cur < lo || state.cur > hi) void seek(lo);
  }
  state.playing = true;
  lastT = 0;
  accum = 0;
  // The decoder is set going on the frames ahead now rather than a frame from now: whatever was read
  // ahead while scrubbing ran in the recording's order, and playback's window wraps the loop.
  schedulePrefetch(state.cur);
  // Glyph only, so the label is the button's whole accessible name.
  els.btnPlay.innerHTML = "&#10073;&#10073;";
  els.btnPlay.setAttribute("aria-label", "Pause");
  rafId = requestAnimationFrame(playLoop);
}
function stopPlay(): void {
  const wasPlaying = state.playing;
  state.playing = false;
  if (rafId != null) cancelAnimationFrame(rafId);
  rafId = null;
  els.btnPlay.innerHTML = "&#9654;";
  els.btnPlay.setAttribute("aria-label", "Play");
  // The copy is for the loop. A paused player shows the recording's own frame, at its own size:
  // what is looked at closely, blurred over and extracted is never the copy. Forced, since the
  // playhead has not moved; not a shift-extend, since nothing was scrubbed.
  if (wasPlaying && shownFromProxy && state.backend) void seek(state.cur, true, false);
  else if (state.backend) els.overlayInfo.textContent = caption(state.cur);
}
function togglePlay(): void {
  if (state.playing) stopPlay();
  else startPlay();
}

// ============================================================
// Selection
// ============================================================
/** The index of the recording's last frame; 0 while nothing is loaded. */
function lastFrame(): number {
  return Math.max(0, state.totalFrames - 1);
}

/** The stretch that will be extracted. Both ends are set together or not at all — every route to a
 * range writes both — so the fallbacks below stand for "nothing marked yet", which is the whole
 * recording, rather than for one end of a half-marked one. */
function selRange(): [number, number] {
  const a = state.inF != null ? state.inF : 0;
  const b = state.outF != null ? state.outF : state.totalFrames - 1;
  return [Math.min(a, b), Math.max(a, b)];
}

/** Puts the snippet's ends back where a freshly opened recording starts them — a fifth of the trim
 * track in from each of its ends (see lib/timeline.ts's defaultSelection) — and the playhead on the
 * In it just set. Both the opening range and what "Reset range" goes back to, so the two are the
 * same range and the player is never left in a state no load produces.
 *
 * The playhead comes along because the range is marked out for it. Left at the recording's start it
 * would sit a fifth of the track clear of a band it is not inside, showing a frame outside what
 * would be extracted, and the first press of play would jump away from it again.
 *
 * Silent about the UI and about decoding, since a load is still assembling both when it calls this.
 * Each caller ends with the seek onto state.cur its own moment needs, and the button below funnels
 * through selectionChanged as every other move of the marks does. */
function resetSelection(): void {
  const range = defaultSelection(view(), state.totalFrames);
  state.inF = range?.[0] ?? null;
  state.outF = range?.[1] ?? null;
  // Nothing to bound a snippet in means nothing to park on either: a recording that short is its own
  // first frame.
  state.cur = range?.[0] ?? 0;
}

// ============================================================
// The stretch of the recording the trim track covers
// ============================================================
/** The window's half-width for the loaded source, in frames. */
function halfFrames(): number {
  return windowHalfFrames(state.windowHalf, state.fps);
}
/** What the trim track currently spans: the whole video, or a window inside it once the video is
 * long enough that one track across all of it stops being a control anyone can aim. */
function view(): TimelineView {
  return windowFor(state.totalFrames, state.viewCenter, halfFrames());
}
/** Moves the window, carrying the playhead and the snippet's ends along with it.
 *
 * The markers hold their place on the track while the recording slides underneath, rather than the
 * window sliding over markers pinned to the video: a snippet of the right length can then be pushed
 * across a day to find the moment it belongs to, which is the way a range this short is found in a
 * recording this long. Everything moves by the window's own travel, so a pan that runs into either
 * end of the recording stops the whole assembly together instead of squashing the range against the
 * boundary.
 *
 * Cheap by design: it moves indices and decodes nothing, so it can run on every pointer move of a
 * drag across a day-long recording. The frame the playhead lands on is decoded once, by settleView,
 * when the drag ends. */
function setViewCenter(frame: number): void {
  const from = view().start;
  state.viewCenter = clamp(Math.round(frame), 0, lastFrame());
  const travel = view().start - from;
  if (travel !== 0) shiftMarkers(travel);
  buildRuler();
  updateSelUI();
}

/** Slides the playhead and either marked end by the window's own travel.
 *
 * A mark inside the window can never leave the recording this way: the window is itself clamped to
 * the video, so a mark at some offset into it lands inside wherever the window comes to rest. That
 * is what keeps the playhead exactly where the window left it, and keeps its two drawings — the
 * marker on the track and the hairline on the overview — reading the same frame.
 *
 * The clamp below therefore only ever bites on a mark that was already outside the window, which in
 * practice means an end still sitting on the video's own boundary because nothing has been marked
 * there yet. Such an end stays put while the rest travels, rather than holding the whole group
 * back: bounding the travel by the most constrained mark would freeze the playhead against a window
 * that kept moving, and the two drawings of it would then disagree. */
function shiftMarkers(travel: number): void {
  const last = lastFrame();
  const slide = (frame: number): number => clamp(frame + travel, 0, last);
  state.cur = slide(state.cur);
  if (state.inF != null) state.inF = slide(state.inF);
  if (state.outF != null) state.outF = slide(state.outF);
}

/** Ends a pan of the window. The frames the markers have come to rest on are the snippet now, and
 * the playhead's frame is decoded — one decode for the whole drag, rather than one per pointer
 * move into a recording that is streamed a range request at a time. */
function settleView(): void {
  if (!state.backend) return;
  selectionChanged();
  // Already on state.cur, so only a forced seek will fetch it; and never as a shift-extend, since a
  // pan is not the shift-held scrub that grows a range.
  void seek(state.cur, true, false);
}
/** Keeps a playing head inside the window by paging the window forward, rather than letting
 * playback run out through the edge of a track that then stops showing where it is. */
function followPlayhead(): void {
  const { start, len } = view();
  if (state.cur >= start && state.cur < start + len) return;
  // Landing the playhead on the window's leading edge rather than at its centre: playback carries
  // on into fresh video instead of re-centring, and pages again when it reaches the end.
  state.viewCenter = state.cur + Math.floor(len / 2);
  // The gradations belong to the window, so they move with it; the markers and the overview are
  // redrawn by the updateSelUI() that every seek ends with.
  buildRuler();
}

// Grow the selection to include `target` (used while shift-seeking). Seeds from the shift-press
// frame when nothing is selected yet; only ever extends.
function growSelection(target: number): void {
  let lo: number, hi: number;
  if (state.inF == null && state.outF == null) {
    const anchor = shiftAnchor != null ? shiftAnchor : state.cur;
    lo = Math.min(anchor, target);
    hi = Math.max(anchor, target);
  } else {
    const a = state.inF != null ? state.inF : state.outF!;
    const b = state.outF != null ? state.outF : state.inF!;
    lo = Math.min(a, b, target);
    hi = Math.max(a, b, target);
  }
  if (lo === state.inF && hi === state.outF) return;
  state.inF = lo;
  state.outF = hi;
  selectionChanged();
}

/** Every in/out mutation funnels through here. Kept separate from updateSelUI(), which also runs on
 * every seek during playback, so the delivery card is only recomputed when the range really moves. */
function selectionChanged(): void {
  clearDeliveryOutcomes();
  // The lighter copy is of the range as it was: a moved end means a different loop to copy, which
  // playback will ask for again if it still falls behind.
  dropProxy();
  updateSelUI();
  updateDeliveryGate();
}

/** Refreshes one of the editable readouts, unless it is the field being typed into — overwriting a
 * half-typed frame index mid-keystroke would make the field unusable. Its own commit handler puts it
 * back in step when the entry lands. */
function setFrameField(input: HTMLInputElement, value: number | null): void {
  if (document.activeElement === input) return;
  input.value = value == null ? "" : String(value);
}

/** Places one trim handle and tells assistive technology where it now sits. `unset` marks an end
 * that is only sitting at the video's own boundary because nothing has been marked there yet.
 *
 * A frame outside the stretch the track covers is pinned to the edge it left through and flagged,
 * rather than positioned off the end of a track that does not reach it. The value it reports stays
 * the frame itself: the marker's range is the whole video however little of it is on screen. */
function positionHandle(handle: HTMLElement, frame: number, at: TimelineView, unset: boolean): void {
  const t = fractionOf(at, frame);
  const outside = t < 0 || t > 1;
  handle.style.left = `${clamp(t, 0, 1) * 100}%`;
  handle.classList.toggle("unset", unset);
  handle.classList.toggle("outside", outside);
  handle.setAttribute("aria-valuemax", String(lastFrame()));
  handle.setAttribute("aria-valuenow", String(frame));
  handle.setAttribute("aria-valuetext", outside ? `frame ${frame}, outside the visible range` : `frame ${frame}`);
}

function updateSelUI(): void {
  // Every move of the marks, the playhead, the selector mode or the loaded video ends up here, so
  // this is where the address is kept in step with them.
  syncUrl();
  setFrameField(els.curVal, state.backend ? state.cur : null);
  setFrameField(els.inVal, state.inF);
  setFrameField(els.outVal, state.outF);
  const at = view();
  const [lo, hi] = selRange();
  // The band is hidden by an inline style rather than by `.video-only`, which a live inline display
  // would outrank; the markers beside it carry no inline display, so the class is enough for them.
  const banded = state.mode === "video" && (state.inF != null || state.outF != null);
  els.selfill.style.display = banded ? "block" : "none";
  // Clipped to the track, since either end may sit outside the stretch it covers. The border on a
  // clipped side comes off with it (see #selfill.clip-l/-r): the band stops at the edge of the
  // window there, not at the end of the snippet.
  const a = clamp(fractionOf(at, lo), 0, 1);
  const b = clamp(fractionOf(at, hi), 0, 1);
  els.selfill.style.left = `${a * 100}%`;
  els.selfill.style.width = `${(b - a) * 100}%`;
  els.selfill.classList.toggle("clip-l", fractionOf(at, lo) < 0);
  els.selfill.classList.toggle("clip-r", fractionOf(at, hi) > 1);
  positionHandle(els.inHandle, lo, at, state.inF == null);
  positionHandle(els.outHandle, hi, at, state.outF == null);
  // The playhead draws its own line through the track, so positioning the marker positions both.
  positionHandle(els.playHandle, state.cur, at, false);
  updateOverview(at);
  // Frame mode's output name tracks the current frame, so the preview follows every seek.
  if (!deliveryBusy) {
    updateDeliveryPreview();
    // In frame mode the playhead *is* the selection, so moving it retires an outcome describing
    // where the last frame went. (A snippet's in/out points go through selectionChanged instead.)
    if (state.mode === "frame") clearDeliveryOutcomes();
  }
}

// ============================================================
// Trim track: the two range handles that bound a snippet
// ============================================================
// The playhead keeps the native range input above this track, so scrubbing and trimming never
// compete for the same drag: the top row only ever moves where you are looking, and this one only
// ever moves what will be extracted.

/** Lays out the time gradations under the track. Rebuilt whenever the stretch it covers changes,
 * since the spacing that suits a thirty-second clip is unreadable on a ten-minute one: the step is
 * chosen to land near six labelled divisions whatever the duration, then subdivided into fifths. */
/** How a ruler draws one gradation: which classes its tick and label take, and how close to the
 * right-hand end a label has to be before it aligns inwards rather than centring on its tick.
 *
 * The two rulers below pass different `atEnd` values (0.96 and 0.97). That is preserved rather than
 * unified — see brain-bbqs/clip-extractor#54, which is where the question of whether the difference
 * is deliberate belongs; this only stops the loop from being written twice. */
interface RulerStyle {
  tickClass: string;
  labelClass: string;
  atEnd: number;
}

/** Appends one gradation — always a tick, and a label too when `text` is given — placed at `t`
 * across the ruler.
 *
 * `edgeAt` is the fraction the inward-alignment decision is made on, which is not always `t`: the
 * overview caps its ticks at the right-hand end but still asks whether the mark was past it, so an
 * hour landing beyond the recording reads as an end label rather than a centred one. It defaults to
 * `t`, which is what the trim track wants. */
function appendTick(marks: DocumentFragment, style: RulerStyle, t: number, major: boolean, text: string | null, edgeAt: number = t): void {
  const position = `${t * 100}%`;
  const tick = document.createElement("div");
  tick.className = major ? `${style.tickClass} major` : style.tickClass;
  tick.style.left = position;
  marks.append(tick);
  if (text === null) return;
  const label = document.createElement("span");
  // The outermost labels align inwards; centred, they would hang off the ends of the track.
  const edge = edgeAt < 0.02 ? " at-start" : edgeAt > style.atEnd ? " at-end" : "";
  label.className = `${style.labelClass}${edge}`;
  label.style.left = position;
  label.textContent = text;
  marks.append(label);
}

const SEL_RULER_STYLE: RulerStyle = { tickClass: "sel-tick", labelClass: "sel-tick-label", atEnd: 0.96 };
const OVER_RULER_STYLE: RulerStyle = { tickClass: "over-tick", labelClass: "over-tick-label", atEnd: 0.97 };

function buildRuler(): void {
  els.selRuler.replaceChildren();
  if (!state.backend || state.totalFrames <= 1 || !state.fps) return;
  const at = view();
  const marks = document.createDocumentFragment();
  for (const { frame, seconds, major } of rulerMarks(at, state.fps)) {
    appendTick(marks, SEL_RULER_STYLE, fractionOf(at, frame), major, major ? rulerLabel(seconds) : null);
  }
  els.selRuler.append(marks);
}

// ============================================================
// Overview: the whole recording, under the track that trims part of it
// ============================================================

/** Shows or hides the overview, and lays out its gradations for what it now spans. It arrives with
 * its width control, on the transport row, at the same length of recording: a width means nothing
 * without a window to apply it to, and a window means nothing without a width to set. */
function refreshOverview(): void {
  const windowed = !!state.backend && showsWindow(state.totalFrames, state.fps);
  els.overviewWrap.hidden = !windowed;
  els.windowGroup.hidden = !windowed;
  buildOverviewRuler();
}

/** Lays out the hour gradations under the overview bar. Depends on how wide the bar is, so it is
 * rebuilt on resize as well as on load. */
function buildOverviewRuler(): void {
  els.overRuler.replaceChildren();
  if (els.overviewWrap.hidden) return;
  const marks = document.createDocumentFragment();
  for (const { frame, hour, labelled } of hourMarks(state.totalFrames, state.fps, els.overBar.clientWidth)) {
    const t = frame / Math.max(1, state.totalFrames - 1);
    appendTick(marks, OVER_RULER_STYLE, Math.min(1, t), labelled, labelled ? `${hour}:00` : null, t);
  }
  els.overRuler.append(marks);
}

/** Draws the window, the snippet and the playhead onto the whole recording. */
function updateOverview(at: TimelineView): void {
  if (els.overviewWrap.hidden) return;
  const den = Math.max(1, state.totalFrames - 1);
  const pos = (frame: number) => `${clamp(frame / den, 0, 1) * 100}%`;
  els.overWin.style.left = pos(at.start);
  // Spans the frames it covers, first to last, on the same scale the marks below are placed on: a
  // width taken over the frame count rather than the span between them would leave the band and the
  // playhead inside it disagreeing about where the window ends.
  els.overWin.style.width = `${(Math.max(0, at.len - 1) / den) * 100}%`;
  els.overBar.setAttribute("aria-valuemax", String(den));
  els.overBar.setAttribute("aria-valuenow", String(at.start));
  els.overBar.setAttribute("aria-valuetext", `frames ${at.start} to ${Math.min(den, at.start + at.len - 1)} of ${state.totalFrames}`);
  const marked = state.mode === "video" && (state.inF != null || state.outF != null);
  els.overSel.style.display = marked ? "block" : "none";
  if (marked) {
    const [lo, hi] = selRange();
    els.overSel.style.left = pos(lo);
    els.overSel.style.width = `${((hi - lo) / den) * 100}%`;
  }
  els.overPlay.style.left = pos(state.cur);
}

/** Which frame a page x-coordinate on the overview bar falls on. */
function overFrameAtClientX(clientX: number): number {
  const rect = els.overBar.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  const t = clamp((clientX - rect.left) / rect.width, 0, 1);
  return Math.round(t * lastFrame());
}

// Pressing the bar outside the window sends the window there — the quick way across a recording,
// and it takes the snippet with it, since the window and what it holds travel together. Pressing
// inside it keeps the grab's offset, so the window slides with the pointer instead of jumping its
// centre under it.
let overGrab: number | null = null;
els.overBar.addEventListener("pointerdown", (e) => {
  if (!state.backend) return;
  e.preventDefault();
  els.overBar.setPointerCapture(e.pointerId);
  els.overBar.classList.add("dragging");
  els.overBar.focus();
  stopPlay();
  const at = view();
  const frame = overFrameAtClientX(e.clientX);
  overGrab = frame >= at.start && frame < at.start + at.len ? state.viewCenter - frame : null;
  if (overGrab === null) setViewCenter(frame);
});
els.overBar.addEventListener("pointermove", (e) => {
  if (!els.overBar.hasPointerCapture(e.pointerId)) return;
  setViewCenter(overFrameAtClientX(e.clientX) + (overGrab ?? 0));
});
const releaseOverview = (e: PointerEvent): void => {
  if (!els.overBar.hasPointerCapture(e.pointerId)) return;
  els.overBar.releasePointerCapture(e.pointerId);
  els.overBar.classList.remove("dragging");
  overGrab = null;
  settleView();
};
els.overBar.addEventListener("pointerup", releaseOverview);
els.overBar.addEventListener("pointercancel", releaseOverview);
els.overBar.addEventListener("keydown", (e) => {
  if (!state.backend) return;
  const at = view();
  const last = lastFrame();
  // A minute, an hour, or the whole window: the three distances worth crossing on a bar that spans
  // a recording running for hours.
  const step = e.key === "PageUp" || e.key === "PageDown" ? at.len : Math.round(state.fps * (e.shiftKey ? 3600 : 60));
  const dir =
    e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown"
      ? -1
      : e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp"
        ? 1
        : 0;
  const next = dir ? state.viewCenter + dir * step : e.key === "Home" ? 0 : e.key === "End" ? last : null;
  if (next === null) return;
  e.preventDefault();
  // The window-level shortcut handler would otherwise read the same arrow key as a seek too.
  e.stopPropagation();
  stopPlay();
  setViewCenter(next);
  settleView();
});

// The gradations under the overview are thinned to what the bar is wide enough to hold, so a
// resized window needs them laid out again.
window.addEventListener("resize", buildOverviewRuler);

// How much of the recording the track covers. Re-centred on the playhead rather than kept where it
// was, so the frame being looked at stays on screen at the new scale instead of sliding off it —
// and so no seek is owed, since the playhead cannot end up outside a window centred on it.
wireSeg(els.windowSeg, (value) => {
  state.windowHalf = windowHalfSeconds(Number(value));
  state.viewCenter = state.cur;
  saveSettings();
  refreshOverview();
  buildRuler();
  updateSelUI();
});

/** Which frame a page x-coordinate falls on, across whatever stretch the track covers. */
function frameAtClientX(clientX: number): number {
  const rect = els.selbar.getBoundingClientRect();
  if (rect.width <= 0) return 0;
  return frameAt(view(), (clientX - rect.left) / rect.width, state.totalFrames);
}

/** Writes both ends at once, materializing whichever was still unmarked: once a handle has been
 * dragged the range is a real one, and a band with a "—" at one end of it reads as a bug. */
function setSelection(lo: number, hi: number): void {
  const last = lastFrame();
  const held = (frame: number) => clamp(Math.round(frame), 0, last);
  const nextIn = held(Math.min(lo, hi));
  const nextOut = held(Math.max(lo, hi));
  if (nextIn === state.inF && nextOut === state.outF) return;
  state.inF = nextIn;
  state.outF = nextOut;
  selectionChanged();
}

/** Moves one end to `frame`, stopping at the other rather than crossing it — a handle dragged past
 * its partner collapses the range instead of silently swapping the two.
 *
 * Moving one end also materializes the other, if nothing has been marked there yet, and it does so
 * at the edge of what the timeline covers rather than at the edge of the recording. On a whole-video
 * timeline those are the same frame and this is what it has always done; on a windowed one the
 * video's end is hours past the right of the track, and seeding from it would turn the first drag of
 * a marker into a snippet running from here to the end of the day. */
function moveHandle(which: "in" | "out", frame: number): void {
  const at = view();
  const lo = state.inF ?? at.start;
  const hi = state.outF ?? at.start + at.len - 1;
  if (which === "in") setSelection(Math.min(frame, hi), hi);
  else setSelection(lo, Math.max(frame, lo));
}

/** Wires one marker: `read` is the frame it currently sits on, `move` is what dragging or arrowing it
 * does. All three markers on the track go through here, which is what makes the playhead behave like
 * the trim ends rather than like a second kind of control. */
function wireHandle(handle: HTMLElement, read: () => number, move: (frame: number) => void): void {
  handle.addEventListener("pointerdown", (e) => {
    if (!state.backend) return;
    // Deliberately does not move the handle yet: a press that lands off-centre would jump it, and
    // the first pointermove is close enough behind to feel immediate anyway.
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    handle.focus();
    stopPlay();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    move(frameAtClientX(e.clientX));
  });
  const release = (e: PointerEvent) => {
    if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
    handle.classList.remove("dragging");
  };
  handle.addEventListener("pointerup", release);
  handle.addEventListener("pointercancel", release);
  handle.addEventListener("keydown", (e) => {
    if (!state.backend) return;
    const last = lastFrame();
    const at = read();
    const step = e.shiftKey ? 10 : 1;
    const next =
      e.key === "ArrowLeft" || e.key === "ArrowDown"
        ? at - step
        : e.key === "ArrowRight" || e.key === "ArrowUp"
          ? at + step
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : null;
    if (next === null) return;
    e.preventDefault();
    // The window-level shortcut handler would otherwise read the same arrow key as a seek too.
    e.stopPropagation();
    move(clamp(next, 0, last));
  });
}
wireHandle(
  els.inHandle,
  () => selRange()[0],
  (frame) => moveHandle("in", frame),
);
wireHandle(
  els.outHandle,
  () => selRange()[1],
  (frame) => moveHandle("out", frame),
);
wireHandle(
  els.playHandle,
  () => state.cur,
  (frame) => void seek(frame),
);

// Pressing the bare track moves the playhead there — the thing most often moved, and the only one of
// the three whose meaning does not depend on which mode the selector is in.
els.selbar.addEventListener("pointerdown", (e) => {
  if (!state.backend || e.target !== els.selbar) return;
  stopPlay();
  void seek(frameAtClientX(e.clientX));
});

// Dragging the band between the handles slides the whole range, keeping its length — the usual way
// to move a clip of the right duration onto the right moment.
let bandDrag: { grabbedAt: number; lo: number; hi: number; moved: boolean } | null = null;
els.selfill.addEventListener("pointerdown", (e) => {
  if (!state.backend) return;
  e.preventDefault();
  els.selfill.setPointerCapture(e.pointerId);
  const [lo, hi] = selRange();
  bandDrag = { grabbedAt: frameAtClientX(e.clientX), lo, hi, moved: false };
  stopPlay();
});
els.selfill.addEventListener("pointermove", (e) => {
  if (!bandDrag) return;
  const last = lastFrame();
  // Clamp the shift rather than either end, so sliding into a boundary stops the band there instead
  // of squashing it against the edge.
  const shift = clamp(frameAtClientX(e.clientX) - bandDrag.grabbedAt, -bandDrag.lo, last - bandDrag.hi);
  if (shift !== 0) bandDrag.moved = true;
  setSelection(bandDrag.lo + shift, bandDrag.hi + shift);
});
const releaseBand = (e: PointerEvent): void => {
  if (els.selfill.hasPointerCapture(e.pointerId)) els.selfill.releasePointerCapture(e.pointerId);
  // A press that never became a drag is a press on the track, and a press on the track means the
  // playhead. The band covers the middle of the track from the moment a video opens (see
  // resetSelection), so without this most of a seek control would quietly stop answering clicks.
  if (e.type === "pointerup" && bandDrag && !bandDrag.moved) void seek(bandDrag.grabbedAt);
  bandDrag = null;
};
els.selfill.addEventListener("pointerup", releaseBand);
els.selfill.addEventListener("pointercancel", releaseBand);

// ============================================================
// Frame-index entry
// ============================================================
/** Wires one readout as an entry field: `read` is what it shows, `apply` what a committed index
 * does. Anything unparseable or out of range is clamped or discarded, and the field is written back
 * either way, so what it shows is never a value the player is not actually on. */
function wireFrameField(input: HTMLInputElement, read: () => number | null, apply: (frame: number) => void): void {
  const refresh = (): void => {
    const value = read();
    input.value = value == null ? "" : String(value);
  };
  const commit = (): void => {
    const typed = parseInt(input.value.trim(), 10);
    if (Number.isFinite(typed)) apply(clamp(typed, 0, lastFrame()));
    refresh();
  };
  input.addEventListener("change", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    commit();
  });
  // A field left mid-edit and abandoned goes back to what the player is on.
  input.addEventListener("blur", refresh);
}

wireFrameField(
  els.curVal,
  () => (state.backend ? state.cur : null),
  (frame) => {
    stopPlay();
    void seek(frame);
  },
);
wireFrameField(
  els.inVal,
  () => state.inF,
  (frame) => moveHandle("in", frame),
);
wireFrameField(
  els.outVal,
  () => state.outF,
  (frame) => moveHandle("out", frame),
);

// ============================================================
// Selector mode (video vs frame)
// ============================================================
function setMode(mode: SelectorMode): void {
  state.mode = mode;
  clearDeliveryOutcomes();
  els.playerCard.classList.toggle("mode-frame", mode === "frame");
  // A frame selection is just the current frame, so frame mode hides the in/out controls — but it
  // deliberately leaves state.inF/outF alone. Looking at a single frame is a detour people take in
  // the middle of trimming a snippet, and throwing the range away on the way there means marking it
  // all over again on the way back.
  updateSelUI();
  // The delivery card names what it will produce (MP4 vs PNG), so it follows the selector mode.
  updateDeliveryGate();
}

// ============================================================
// UI wiring
// ============================================================
function enablePlayer(on: boolean): void {
  for (const b of [els.btnPrev, els.btnPlay, els.btnNext, els.btnClearSel]) b.disabled = !on;
  const last = String(lastFrame());
  for (const field of [els.inVal, els.curVal, els.outVal]) {
    field.disabled = !on;
    field.max = last;
  }
  // The markers are divs, so there is no `disabled` to set: aria-disabled carries the state (CSS
  // hides them on it), and dropping them out of the tab order keeps a dead control off the path.
  for (const handle of [els.inHandle, els.outHandle, els.playHandle]) {
    handle.setAttribute("aria-disabled", String(!on));
    handle.tabIndex = on ? 0 : -1;
  }
  refreshOverview();
  buildRuler();
  updateDeliveryGate();
}

// Segmented controls
function wireSeg(segEl: HTMLElement, apply: (value: string) => void): void {
  segEl.querySelectorAll("button").forEach((b) => {
    b.addEventListener("click", () => {
      const value = Object.values(b.dataset)[0];
      selectSeg(segEl, value);
      if (value != null) apply(value);
    });
  });
}

/** The same for a control over a closed set: `apply` is handed only a value `choices` contains, as
 * the set's own type. A `data-*` value the code does not know is not passed on as something the
 * type says cannot exist (tests/unit/elements.test.ts keeps the markup from carrying one). */
function wireChoiceSeg<T extends string>(segEl: HTMLElement, choices: readonly T[], apply: (choice: T) => void): void {
  wireSeg(segEl, (value) => {
    const choice = choices.find((known) => known === value);
    if (choice !== undefined) apply(choice);
  });
}

// Marks the button carrying `value` active — used by wireSeg and by programmatic switches
// (e.g. a ?url= param selecting the EMBER pane). aria-pressed carries the same state to screen
// readers, which otherwise hear an unremarkable row of buttons.
function selectSeg(segEl: HTMLElement, value: string | undefined): void {
  segEl.querySelectorAll("button").forEach((b) => {
    const active = Object.values(b.dataset)[0] === value;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
}

wireChoiceSeg(els.modeSeg, SELECTOR_MODES, setMode);

// Source toggle: local file (dropzone), browse EMBER, or stream a URL.
function setSrcPane(src: SourceKind): void {
  els.localPane.hidden = src !== "local";
  els.browsePane.hidden = src !== "browse";
  els.emberPane.hidden = src !== "ember";
  // Reading the archive costs a bucket listing and a manifest per dataset, so nothing is read until
  // somebody actually opens the pane.
  if (src === "browse" && !browsePane.opened()) void browsePane.refresh();
}
wireChoiceSeg(els.srcSeg, SOURCE_KINDS, setSrcPane);

function loadFromEmberUrl(): void {
  const url = els.emberUrl.value.trim();
  if (!url) return;
  state.sourceFile = null;
  void loadVideo(url, nameFromUrl(url, "video.mp4"), url);
}
els.emberLoadBtn.addEventListener("click", loadFromEmberUrl);
els.emberUrl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") loadFromEmberUrl();
});

// ============================================================
// Browsing EMBER
// ============================================================
// The pane itself is ui/browsePane.ts; what it needs from the rest of the page is below. It reads
// the archive two ways — the public S3 bucket for what is public, the API for what a signed-in
// visitor owns — and neither of those is this file's business; what is, is the sign-in state it
// reads, the player a picked video opens in, and the stage that answers for a video asked for
// anywhere else.

const browsePane = createBrowsePane(els, {
  appLinks: APP_LINKS,
  log,
  // Not tied to the upload destination picker: which dataset is being read is passed per call.
  config: () => resolveConfig({ dandisetId: "", oauthAccessToken: oauthTokens?.accessToken }, archiveInstance),
  // Production's open-data bucket holds none of the sandbox's datasets.
  apiOnly: sandbox,
  signedIn: () => isSignedIn(),
  hasToken: () => oauthTokens !== null,
  ensureFreshToken: () => ensureFreshOAuth(),
  // Resolved once and held here, since the header's avatar and each upload's provenance record want
  // the same account the pane does.
  username: async (cfg) => {
    currentUser ??= await fetchArchiveUser(cfg);
    return currentUser?.username ?? "";
  },
  fakedListingCount,
  clearLoadMessages: () => clearLoadMessages(),
  reportFailure: browseFailure,
  openVideo: (streamUrl, name, assetUrl, archive) => void loadVideo(streamUrl, name, assetUrl, browseFailure, archive),
});

// SLEAP annotations step: hidden until the toggle in the card below is switched on. The overlay
// switch follows both that step and the video, since it belongs to the picture it is drawn on: with
// the step off there is no overlay to show, and with no video there is nothing to show it over.
function syncPoseStepEnabled(): void {
  els.slpCard.hidden = !els.slpToggle.checked;
  els.showPoseRow.hidden = !els.slpToggle.checked || state.backend === null;
}
function enablePoseStep(): void {
  els.slpToggle.checked = true;
  syncPoseStepEnabled();
}
els.btnChangeVideo.addEventListener("click", unloadVideo);
els.btnChangePose.addEventListener("click", () => {
  clearPose();
  // A refusal raised over the file being dropped is not about the empty card it leaves behind.
  els.slpError.hidden = true;
  // The overlay it was drawing goes with it.
  renderFrame();
});
els.slpToggle.addEventListener("change", () => {
  syncPoseStepEnabled();
  // The overlay is only drawn while the step is enabled, so re-render on either flip.
  renderFrame();
});

// Transport buttons
els.btnPlay.addEventListener("click", togglePlay);
els.btnPrev.addEventListener("click", () => {
  stopPlay();
  void seek(state.cur - 1);
});
els.btnNext.addEventListener("click", () => {
  stopPlay();
  void seek(state.cur + 1);
});
wireSeg(els.speedSeg, (v) => {
  state.speed = parseFloat(v);
});
els.btnClearSel.addEventListener("click", () => {
  resetSelection();
  selectionChanged();
  // The marks moved and the playhead moved with them, so the frame on the stage is decoded to match
  // rather than left showing wherever the playhead used to be. Forced, since resetSelection has
  // already written state.cur and an unforced seek onto it would read as a seek to nowhere; and
  // never as a shift-extend, since this is a reset of the marks rather than a scrub across them.
  void seek(state.cur, true, false);
});
els.showPose.addEventListener("change", () => {
  renderFrame();
  // Carried in the address like the rest of the session, so a link opens on the picture that was
  // being talked about rather than on the overlay whoever follows it happens to default to.
  syncUrl();
});

// Track Shift globally (regardless of focus) so shift-seeking extends the range. Anchor at the
// current frame when Shift is first pressed.
window.addEventListener("keydown", (e) => {
  if (e.key === "Shift" && !shiftHeld) {
    shiftHeld = true;
    shiftAnchor = state.cur;
  }
});
window.addEventListener("keyup", (e) => {
  if (e.key === "Shift") {
    shiftHeld = false;
    shiftAnchor = null;
  }
});
window.addEventListener("blur", () => {
  shiftHeld = false;
  shiftAnchor = null;
});

// Keyboard shortcuts. Form fields suppress them, so typing a frame index or a description is never
// also a transport command. The markers on the track handle their own arrow keys and stop those
// events before they reach here.
window.addEventListener("keydown", (e) => {
  const tag = (e.target as HTMLElement).tagName;
  if (tag === "TEXTAREA" || tag === "SELECT" || tag === "INPUT") return;
  if (!state.backend) return;
  if (e.code === "Space") {
    e.preventDefault();
    togglePlay();
  } else if (e.code === "ArrowLeft" || e.code === "ArrowRight") {
    e.preventDefault();
    stopPlay();
    void seek(state.cur + (e.code === "ArrowRight" ? 1 : -1));
  }
});

// ============================================================
// File loading (dropzone mirrors bbqs-uploader's picker)
// ============================================================
function loadDroppedFile(f: File): void {
  if (poseFileKindOf(f.name)) void loadPoseFile(f, f.name);
  else void loadVideo(f, f.name);
}

function loadDroppedFiles(dataTransfer: DataTransfer): void {
  for (const f of dataTransfer.files) loadDroppedFile(f);
}

// Either zone takes a video or a pose file by drop, routed by extension; a click opens that zone's
// own picker. Only the first zone installs the window-level guard against a drop that misses both.
bindDropzone(els.dropzone, {
  onDrop: loadDroppedFiles,
  input: els.videoFile,
  browseButton: els.browseVideoBtn,
  onPick: (files) => void loadVideo(files[0], files[0].name),
});
bindDropzone(els.slpDropzone, {
  onDrop: loadDroppedFiles,
  input: els.slpFile,
  browseButton: els.browseSlpBtn,
  onPick: (files) => void loadPoseFile(files[0], files[0].name),
  guardWindow: false,
});

// ============================================================
// EMBER sign-in + upload destination (mirrors bbqs-uploader)
// ============================================================
// Authorization Code + PKCE against the EMBER archive, then the same "Incoming: " dataset
// discovery the uploader uses: datasets the signed-in user owns whose title carries the BBQS
// staging-dataset prefix and that a BBQS/EMBER admin co-owns (see `listIncomingDandisets`).
let oauthTokens: OAuthTokenSet | null = null;
// The dandiset id restored from a previous session, applied once the dropdown holds the signed-in
// user's incoming datasets (a <select> can't carry a value before its options exist).
let storedDandisetId = "";
// The picker's current option list, kept around so currentConfig() can read the selected
// dataset's embargo status without a second API round-trip.
let currentDatasets: IncomingDandiset[] = [];
// The signed-in account, resolved once for the header avatar and reused to name the uploader in
// each upload's provenance record.
let currentUser: ArchiveUser | null = null;
// The Download/Upload side the visitor picked themselves, in this session or a previous one. Null
// means they have never chosen, and the sign-in state decides (see applyDeliveryMode).
let storedDeliveryMode: DeliveryMode | null = null;

function loadSettings(): void {
  const s = settingsStore.load();
  // Held to one of the offered widths whatever storage held, and reflected in the control either
  // way: it carries no active button of its own, so the default has to be painted onto it here.
  state.windowHalf = windowHalfSeconds(s?.windowHalfSeconds);
  selectSeg(els.windowSeg, String(state.windowHalf));
  if (!s) return;
  if (s.dandisetId) storedDandisetId = s.dandisetId;
  if (s.oauth) oauthTokens = s.oauth;
  if (s.deliveryMode) storedDeliveryMode = s.deliveryMode;
}

function saveSettings(): void {
  // The picker is empty whenever it has no options yet (signed out, or still loading), which is not
  // the same as "no dataset chosen" — keep the last known id instead of blanking it.
  const selected = els.dandisetId.value.trim();
  if (selected) storedDandisetId = selected;
  settingsStore.save({
    dandisetId: storedDandisetId,
    oauth: oauthTokens ?? undefined,
    deliveryMode: storedDeliveryMode ?? undefined,
    windowHalfSeconds: state.windowHalf,
  });
}

function currentConfig(): ArchiveConfig {
  const selected = currentDatasets.find((d) => d.identifier === els.dandisetId.value);
  return resolveConfig(
    {
      dandisetId: els.dandisetId.value,
      oauthAccessToken: oauthTokens?.accessToken,
      embargoed: selected?.embargoed,
    },
    archiveInstance,
  );
}

/**
 * Whether every auth-dependent render should read as signed in — real tokens, or a live-smoketest
 * stand-in. `?test&signed_out` forces this false regardless of a real stored token, without touching
 * that token: it is a render-time override, not a sign-out. `?test&num_datasets=` forces it true so
 * the destination picker, the delivery toggle and the human-subjects gate can be previewed without a
 * real sign-in; `signed_out` wins if both are somehow given, since a request to look signed out is
 * the more conservative one to honor.
 */
function isSignedIn(): boolean {
  if (testInjection?.signedOut) return false;
  if (fakedDatasetCount() !== null) return true;
  return oauthTokens !== null;
}

function renderAuthUI(): void {
  const signedIn = isSignedIn();
  // Also retires the pre-paint script's stand-in attribute (see configs/vite.config.ts).
  renderAuthState(account, signedIn);
  // Upload is the only thing the delivery toggle leads to, and there is nowhere to upload to while
  // signed out — so the choice is not offered at all rather than offered and then refused.
  els.deliverToggleRow.hidden = !signedIn;
}

// Refreshes the access token first if it's near expiry, so the config used for the request that
// follows always carries a live token instead of one that's about to be rejected.
async function ensureFreshOAuth(): Promise<void> {
  if (!oauthTokens) return;
  const current = oauthTokens;
  const fresh = await oauth.ensureFreshToken(current).catch(() => current);
  if (fresh !== current) {
    oauthTokens = fresh;
    saveSettings();
  }
}

// The destination picker has three mutually exclusive views: a plain-text status message (signed
// out, loading, no datasets, error), plain text naming the one dataset there's nothing to choose
// between, or a dropdown when there's an actual choice to make.
function showDandisetView(view: "message" | "single" | "dropdown"): void {
  els.dandisetMessage.hidden = view !== "message";
  els.dandisetSingle.hidden = view !== "single";
  els.dandisetId.hidden = view !== "dropdown";
  updateDeliveryGate();
}

function setDandisetPlaceholder(text: string): void {
  els.dandisetMessage.textContent = text;
  showDandisetView("message");
}

function showDandisetSingle(dataset: IncomingDandiset): void {
  showDandisetView("single");
  const idCode = document.createElement("code");
  idCode.textContent = dataset.identifier;
  els.dandisetSingleText.replaceChildren("Uploading directly to EMBER Dandiset ", idCode, `, "${dataset.title}"`);
}

function applyDatasetList(datasets: IncomingDandiset[], unverified = 0): void {
  currentDatasets = datasets;
  if (!datasets.length) {
    // "Nothing to offer" has two very different causes: the admin check answered no (or the user
    // genuinely owns no incoming datasets), or it never answered at all. Telling someone to ask
    // an admin for access when the service is simply unreachable sends them after the wrong bug.
    setDandisetPlaceholder(
      unverified > 0
        ? "Could not verify your incoming datasets with the BBQS/EMBER admin service; datasets that cannot be verified are never offered. See the browser console for details."
        : "You have not been added to any direct-upload datasets; please reach out to EMBER/BBQS admins to request this.",
    );
    return;
  }
  // Dropdown mode always ranks options by ascending integer id, oldest dandiset first, regardless
  // of the order the archive returned them in.
  const ordered = datasets.length > 1 ? [...datasets].sort((a, b) => Number(a.identifier) - Number(b.identifier)) : datasets;
  els.dandisetId.replaceChildren(
    ...ordered.map((d) => {
      const opt = document.createElement("option");
      opt.value = d.identifier;
      opt.textContent = `(${d.identifier}) ${d.title}`;
      return opt;
    }),
  );
  const match = ordered.find((d) => d.identifier === storedDandisetId);
  const selected = match ?? ordered[0];
  // The select stays populated even while hidden (single-dataset view) so currentConfig() keeps
  // reading a real dandiset id from it.
  els.dandisetId.value = selected.identifier;
  if (datasets.length === 1) showDandisetSingle(selected);
  else showDandisetView("dropdown");
}

function updateViewDatasetLink(): void {
  const cfg = currentConfig();
  els.viewDatasetLink.hidden = !cfg.dandisetId;
  if (cfg.dandisetId) els.viewDatasetLink.href = `${cfg.web}/dandiset/${cfg.dandisetId}/draft`;
}

async function refreshDandisetOptions(): Promise<void> {
  if (!isSignedIn()) {
    currentDatasets = [];
    setDandisetPlaceholder("Please sign in to see your incoming datasets.");
    updateViewDatasetLink();
    applyDeliveryMode();
    browsePane.syncToAuth();
    return;
  }
  // `?test&num_datasets=` fakes the destination list in place of the real listIncomingDandisets
  // call — the one EMBER API round trip a live smoketest must never make, since there is no real
  // sign-in behind it. Everything downstream of applyDatasetList (the embargo warning, the
  // human-subjects gate, the delivery toggle) is real code reading these fakes like any other list.
  const fakedDatasets = fakedDatasetCount();
  if (fakedDatasets !== null && testInjection) {
    currentUser = { username: "test-user", name: "Live Smoketest" };
    account.oauthUsername.textContent = currentUser.name;
    applyDatasetList(fakeIncomingDatasets(fakedDatasets, testInjection.embargoed, testInjection.humanSubjects));
    updateViewDatasetLink();
    applyDeliveryMode();
    void refreshHumanSubjectsGate();
    browsePane.syncToAuth();
    return;
  }
  await ensureFreshOAuth();
  // Deliberately not awaited: the dataset listing below is the slow part visitors are waiting on,
  // and the header avatar can fill in whenever the identity call lands.
  const cfg = currentConfig();
  void refreshIdentity(account, () => fetchArchiveUser(cfg)).then((user) => {
    currentUser = user;
  });
  setDandisetPlaceholder("Loading your incoming datasets…");
  try {
    // The admin-check service answers for production's datasets, so the sandbox offers every
    // "Incoming: " dataset the account owns there instead (see lib/sandbox.ts).
    const { datasets, unverified } = sandbox
      ? await listSandboxIncomingDandisets(currentConfig())
      : await listIncomingDandisets(currentConfig());
    applyDatasetList(datasets, unverified);
  } catch (e) {
    log(`Could not load your datasets: ${errorMessage(e)}`, "err");
    currentDatasets = [];
    setDandisetPlaceholder("Could not load your datasets");
  }
  saveSettings();
  updateViewDatasetLink();
  applyDeliveryMode();
  void refreshHumanSubjectsGate();
  browsePane.syncToAuth();
}

/** Finishes a sign-in that is landing on this load: the redirect back from the archive's authorize
 * page arrives as an ordinary page load carrying a `code`. Kept apart from the dataset listing that
 * follows it, so that anything needing only a token can wait for only the token (see
 * streamUrlFor, which opens a link naming an embargoed asset). */
async function resumeSignIn(): Promise<void> {
  const callbackTokens = await oauth.handleRedirectCallback().catch((e) => {
    log(`OAuth sign-in callback failed: ${errorMessage(e)}`, "err");
    return null;
  });
  if (callbackTokens) {
    oauthTokens = callbackTokens;
    saveSettings();
    renderAuthUI();
  }
}

async function initEmberAuth(): Promise<void> {
  await signInReady;
  await refreshDandisetOptions();
}

bindAccountMenu(account, {
  onSignIn: () => {
    // The archive can only return to the bare page address (see lib/oauth.ts's redirect URI), so the session in the
    // bar is held here for the load that comes back — signing in to upload a clip is no way to lose
    // the clip. Written out first, since a keystroke or a nudge of a handle may still be coalesced.
    writeUrl();
    stashUrlState(location.search);
    void oauth.startLogin((url) => {
      if (sandbox) rememberSandboxLogin(url);
      window.location.assign(url);
    });
  },
  onSignOut: () => {
    const tokens = oauthTokens;
    oauthTokens = null;
    currentUser = null;
    saveSettings();
    renderAuthUI();
    if (tokens) void oauth.revokeToken(tokens);
    void refreshDandisetOptions();
  },
});
els.dandisetId.addEventListener("change", () => {
  // The completion line names a dataset, so it does not survive a change of destination.
  clearDeliveryOutcomes();
  updateDeliveryGate();
  updateViewDatasetLink();
  saveSettings();
  // Whether the warning applies is a property of the dataset, so it is re-read for the new one.
  void refreshHumanSubjectsGate();
});

// ============================================================
// Delivery: save the extracted selection, or upload it to EMBER
// ============================================================
// Extraction runs on demand, when either button is pressed, so what leaves the page always matches
// the selection currently on screen — there is no stale "extracted" artifact to invalidate.
//
// Both routes assemble the same set of files (see assembleSelection): Upload registers each one as
// an asset in the destination dataset, Export packs the same tree into a single `.tar.gz`. So an exported
// bundle is not a lesser copy of an upload — unpacked, it is the upload.

// Guards both actions while an extraction or upload is in flight.
let deliveryBusy = false;
// The running delivery's own interrupt (see @brain-bbqs/utils), tripped by the Stop button beside
// whichever action is running. A selection dragged a few seconds too far reads exactly like any
// other until the encode is under way, so the way out of one has to be there while it runs.
let deliveryAbort: AbortController | null = null;
// The status line the running delivery is reporting on. Held rather than derived from `deliveryMode`:
// the Export/Upload toggle stays live while a delivery runs, so the pane on screen is not necessarily
// the route that is running, and a "Stopping…" on the other one would be a line about nothing.
let runningDeliveryStatus: HTMLElement | null = null;
// Which side is on screen. Read by the human-subjects gate below, whose warning is about a
// destination and so has nothing to say while the selection is being saved to a computer instead.
let deliveryMode: DeliveryMode = "download";
// What the visitor last chose for "include the original content", so the blur tool can force it off
// — a blurred selection must not travel beside an unblurred original — and hand the choice back
// once the blur areas are gone.
let includeOriginal = els.uploadOriginal.checked;
// True from the press of Upload until that upload either fails or is retired by a change to what it
// sent. While it is set the button is gone rather than merely disabled: the upload is either still
// running or already done, and in neither case is pressing it again the thing to do.
let uploadSubmitted = false;

function setDeliveryMode(mode: DeliveryMode): void {
  deliveryMode = mode;
  els.downloadPane.hidden = mode !== "download";
  els.uploadPane.hidden = mode !== "upload";
  renderHumanSubjectsBanner();
  updateDeliveryGate();
}

/** Shows the side the visitor last picked — including across a refresh, which is why the choice is
 * persisted rather than kept in memory. With no choice on record, Upload leads whenever it is
 * actually usable (signed in, with at least one incoming dataset) and Download leads otherwise,
 * since there would be nowhere to upload to.
 *
 * Signing out forces Download without touching the stored choice: the toggle is off screen then
 * (see renderAuthUI), so Upload would otherwise be stuck on with no way back — and signing in again
 * still lands on the side that was picked. */
function applyDeliveryMode(): void {
  const mode = !isSignedIn() ? "download" : (storedDeliveryMode ?? defaultDeliveryMode(currentDatasets.length));
  selectSeg(els.deliverSeg, mode);
  setDeliveryMode(mode);
}

wireChoiceSeg(els.deliverSeg, DELIVERY_MODES, (mode) => {
  storedDeliveryMode = mode;
  setDeliveryMode(storedDeliveryMode);
  saveSettings();
});

// Both buttons wait on a description, so the gate is re-read as it is typed rather than on blur.
els.selectionDescription.addEventListener("input", () => {
  updateDeliveryGate();
  syncUrl();
});
els.uploadOriginal.addEventListener("change", () => {
  // Only when the switch is the visitor's to set: the blur tool turns it off and disables it, and
  // that is not a preference to remember.
  if (!els.uploadOriginal.disabled) includeOriginal = els.uploadOriginal.checked;
});

// ============================================================
// Human-subjects gate (mirrors bbqs-uploader)
// ============================================================
// A dataset holding recordings of people is flagged by admins in its draft description (see
// `containsHumanSubjects`). Picking one as the upload destination raises the same warning the uploader
// raises, holds the Upload button until it is confirmed, and brings out the blur tool above — which
// is what makes the "properly de-identified" the warning asks for something that can be done here.

// Whether the selected dataset's draft description carries the marker phrase. The gate keeps the
// dandiset ids already confirmed this session, so flipping between datasets does not demand
// re-confirming one already confirmed, and redraws the blur tool and the delivery gate whenever its
// banner changes (its "I confirm" click included). The counter guards the fetch, so a slow answer
// cannot apply to a newer selection.
let humanSubjectsRequired = false;
let humanSubjectsRefreshSeq = 0;
const humanSubjectsGate = createHumanSubjectsGate(
  {
    banner: els.humanSubjectsBanner,
    unconfirmed: els.humanSubjectsUnconfirmed,
    confirmBtn: els.humanSubjectsConfirmBtn,
    confirmed: els.humanSubjectsConfirmed,
  },
  () => {
    // The blur tool arrives with the warning, and leaves with it unless something has been blurred.
    blurTool.render();
    updateDeliveryGate();
  },
);

/** True while a flagged dataset is actually in play: signed in, on the Upload side, with a dataset
 * picked. Saving a selection to a computer sends nothing anywhere, so the warning about what may be
 * uploaded to that dataset has nothing to say about it. */
function humanSubjectsFlagged(): boolean {
  return humanSubjectsRequired && isSignedIn() && deliveryMode === "upload" && els.dandisetId.value !== "";
}

/** True while that dataset's warning has not been confirmed for this session. */
function humanSubjectsUnconfirmed(): boolean {
  return humanSubjectsFlagged() && humanSubjectsGate.isBlocking(els.dandisetId.value);
}

/** Hidden for an ordinary dataset, the full warning with its "I confirm" for an unconfirmed flagged
 * one, or a slimmed "confirmed" notice once confirmed. */
function renderHumanSubjectsBanner(): void {
  humanSubjectsGate.render(els.dandisetId.value, humanSubjectsFlagged());
}

/**
 * Re-resolves whether the selected dataset needs the gate, by reading the marker phrase out of its
 * draft description. While the fetch is in flight the banner is hidden and the gate open; if the
 * fetch fails the gate deliberately stays open too — the marker is a best-effort convention, and
 * holding every upload on a transient metadata hiccup would be worse — with a warning left in the
 * console.
 */
async function refreshHumanSubjectsGate(): Promise<void> {
  const seq = ++humanSubjectsRefreshSeq;
  humanSubjectsRequired = false;
  renderHumanSubjectsBanner();
  // The fake datasets from `?test&num_datasets=&human_subjects` have no real draft description to
  // read the marker phrase out of, so the flag they were built with is applied directly instead of
  // asking fetchDraftMetadata about an id that does not exist.
  if (fakedDatasetCount() !== null && testInjection) {
    humanSubjectsRequired = testInjection.humanSubjects;
    renderHumanSubjectsBanner();
    return;
  }
  const cfg = currentConfig();
  if (!cfg.dandisetId || !oauthTokens) return;
  try {
    const metadata = await fetchDraftMetadata(cfg);
    if (seq !== humanSubjectsRefreshSeq) return;
    humanSubjectsRequired = containsHumanSubjects(metadata);
  } catch (e) {
    if (seq !== humanSubjectsRefreshSeq) return;
    log(`Could not check the selected dataset for human-subjects data: ${errorMessage(e)}`, "warn");
  }
  renderHumanSubjectsBanner();
}

/** The three outcomes a finished delivery leaves behind: it worked, it failed, or the visitor stopped
 * it. The one list behind both the type the setters take and the test in `showsOutcome`. */
const OUTCOME_CLASSES = ["ok", "err", "stopped"] as const;

/** What a status line can be saying: a caption about what to do next (no class), or one of those
 * outcomes. */
type StatusClass = "" | (typeof OUTCOME_CLASSES)[number];

/** The class every status line carries, plus whichever outcome class it is showing. */
function applyHintClass(el: HTMLElement, cls: StatusClass): void {
  el.className = cls ? `hint ${cls}` : "hint";
}

function setStatus(el: HTMLElement, message: string, cls: StatusClass = ""): void {
  el.textContent = message;
  applyHintClass(el, cls);
}

/** Same, followed by a link — so an outcome can hand over somewhere to go next. */
function setStatusLink(el: HTMLElement, message: string, href: string, linkText: string, cls: StatusClass = ""): void {
  const link = document.createElement("a");
  try {
    const url = new URL(href, window.location.origin);
    link.href = url.protocol === "http:" || url.protocol === "https:" ? url.toString() : "about:blank";
  } catch {
    link.href = "about:blank";
  }
  link.target = "_blank";
  link.rel = "noopener";
  link.textContent = linkText;
  el.replaceChildren(message, link);
  applyHintClass(el, cls);
}

/** True while a status line is showing a finished delivery's outcome — where the bundle was saved,
 * where the upload landed, or why one failed — rather than a caption about what to do next. Those
 * are the only lines worth keeping: everything else is recomputed on any UI change. */
function showsOutcome(el: HTMLElement): boolean {
  return OUTCOME_CLASSES.some((cls) => el.classList.contains(cls));
}

/** Retires both routes' outcome lines, once what they described has stopped being true: a different
 * selection, a different source, a different destination, or another delivery starting. Merely
 * looking at the other pane is not one of those, which is why the panes do not clear them. */
function clearDeliveryOutcomes(): void {
  // Nothing to retire is the common case — this runs on every seek in frame mode — so it costs a
  // couple of reads rather than a whole re-derivation of the card.
  if (!uploadSubmitted && !showsOutcome(els.downloadStatus) && !showsOutcome(els.uploadStatus)) return;
  for (const el of [els.downloadStatus, els.uploadStatus]) if (showsOutcome(el)) setStatus(el, "");
  setUploadProgress(null);
  // Whatever went up no longer describes what is on screen, so offering to send it again does.
  uploadSubmitted = false;
  updateDeliveryGate();
}

/** Same, with a file name set in the monospace `code` style so it stands out from the prose. */
function setStatusNaming(el: HTMLElement, before: string, filename: string, after: string, cls: StatusClass = ""): void {
  const code = document.createElement("code");
  code.textContent = filename;
  el.replaceChildren(before, code, after);
  applyHintClass(el, cls);
}

/** Drives the single progress bar in the upload pane; null hides it. */
function setUploadProgress(fraction: number | null, done = false): void {
  els.uploadProgress.hidden = fraction === null;
  els.uploadProgressFill.style.width = `${clamp((fraction ?? 0) * 100, 0, 100).toFixed(1)}%`;
  els.uploadProgressFill.className = done ? "progress-fill ok" : "progress-fill";
}

/** In frame mode the current frame is always a valid selection; a snippet needs at least one of the
 * in/out points marked, since with neither the range silently means "the entire video" — which is
 * not something to hand off under the name of a clip. A load marks both (see resetSelection), so
 * this now only refuses a recording too short to bound a snippet in at all. */
function hasSelection(): boolean {
  return state.mode === "frame" || state.inF !== null || state.outF !== null;
}

/** The copy in the delivery card that names whichever kind of selection the selector is on. */
function updateDeliveryCopy(kind: SelectionKind): void {
  els.downloadHint.textContent = `Exports the selected ${kind} to your computer, packed with everything an upload would have carried.`;
  // A textarea honours line breaks in its placeholder, so the two sentences get a line each, with a
  // blank one between them.
  els.selectionDescription.placeholder = `What event does this ${kind} showcase?\n\nNote anything that went wrong in it, or any other details you want to share along with the clip.`;
}

/** The "include the original content" switch, and the note explaining the case where it is on offer
 * but withheld: a blurred selection must not travel beside an original that still holds the pixels
 * the blur was placed over. The switch is held off and disabled rather than hidden there, so it is
 * clear the original is being withheld and why. A source with no local bytes to send simply does
 * not raise the row at all. */
function updateOriginalContentRow(): void {
  // Original content can only ride along when its bytes are already in the browser; a range-streamed
  // URL is remote-hosted already, and re-fetching a whole video to push it back is not worth it.
  const canSendOriginal = state.sourceFile !== null || state.poseFile !== null;
  const blurred = state.blurRegions.length > 0;
  els.uploadOriginalRow.hidden = !canSendOriginal;
  els.uploadOriginal.disabled = blurred;
  els.uploadOriginal.checked = !blurred && includeOriginal;
  els.blurOriginalNote.hidden = !blurred || !canSendOriginal;
}

/** Stop only exists while there is something to stop, and goes insensitive once pressed: the
 * interrupt has been asked for, and the steps under way take until their next checkpoint to notice
 * it. Both panes carry one, since either route can be the one running. */
function updateStopButtons(): void {
  const interrupted = deliveryAbort?.signal.aborted ?? false;
  for (const stop of [els.btnStopDownload, els.btnStopUpload]) {
    stop.hidden = !deliveryBusy;
    stop.disabled = interrupted;
  }
}

// Enablement, the embargo warning, and both panes' copy, all derived from the current video,
// selection, selector mode, and destination.
function updateDeliveryGate(): void {
  const cfg = currentConfig();
  const hasVideo = state.backend !== null;
  const notEmbargoed = cfg.embargoed === false;
  const kind = selectionKind(state.mode);
  const selected = hasSelection();
  // Required on both routes: a clip nobody described is one nobody can act on once it is in the
  // archive, and the description is the one thing only the person making it can supply.
  const described = els.selectionDescription.value.trim() !== "";
  const unconfirmed = humanSubjectsUnconfirmed();
  els.dandisetEmbargoError.hidden = !notEmbargoed;
  els.btnDownload.disabled = deliveryBusy || !hasVideo || !selected || !described;
  els.btnUpload.disabled = deliveryBusy || !hasVideo || !selected || !described || !cfg.dandisetId || notEmbargoed || unconfirmed;
  els.btnUpload.hidden = uploadSubmitted;
  updateStopButtons();
  // A delivery reads the video and the pose as it runs, so neither can be closed out from under it.
  els.btnChangeVideo.disabled = deliveryBusy;
  els.btnChangePose.disabled = deliveryBusy;
  updateDeliveryCopy(kind);
  updateOriginalContentRow();
  if (deliveryBusy) return;
  updateDeliveryPreview();
  // Only ever says why the button is unavailable; a ready button needs no caption.
  const blocked = !hasVideo
    ? "Load a video to extract a selection."
    : !selected
      ? "Drag the In and Out handles under the player to select a snippet."
      : !described
        ? `Describe the ${kind} above before exporting or uploading.`
        : "";
  // A finished delivery's own line outranks these captions until it is retired.
  if (!showsOutcome(els.downloadStatus)) setStatus(els.downloadStatus, blocked);
  if (!showsOutcome(els.uploadStatus)) {
    const destination = !cfg.dandisetId
      ? "Pick an upload destination above."
      : unconfirmed
        ? "Confirm the human-subjects notice above."
        : "";
    setStatus(els.uploadStatus, blocked || destination);
  }
}

/** The entities identifying whatever the selector currently points at, shared by every file the next
 * delivery writes (and by the bundle that holds them) — `beh` (subject, session, and this delivery's
 * own `recording-<label>` stamp, see lib/bidsPath.ts) is stamped fresh from `now`, since only the
 * actual moment of delivery should end up in a file name, not whenever a preview happened to redraw. */
function currentEntities(now: Date): AssetEntities {
  const [lo, hi] = state.mode === "frame" ? [state.cur, state.cur] : selRange();
  const mode = selectionKind(state.mode);
  return { sourceName: state.sourceName, mode, inFrame: lo, outFrame: hi, beh: behEntities(now, state.sourceArchive?.path ?? null) };
}

/** Names the file the Export button is about to produce — the name alone, since it already spells out
 * the frame or the frame range. Refreshed on every seek too, frame mode's output following the
 * current frame, hence the long-lived child element rather than rebuilt markup. A preview only, so
 * its own `recording-<label>` stamp is whatever moment it happened to redraw at — the actual
 * delivery restamps it at the instant Export or Upload is pressed. */
function updateDeliveryPreview(): void {
  const show = state.backend !== null && hasSelection();
  els.downloadPreview.hidden = !show;
  if (!show) return;
  els.downloadPreviewName.textContent = bundleFileName(state.sourceArchive?.dandisetId ?? null);
}

/** Starts a delivery and hands back the interrupt it runs under. Each route holds that signal
 * locally: its unwind still needs it after `endDelivery` has dropped the controller. */
function beginDelivery(): AbortSignal {
  // A fresh interrupt per delivery, dropped again once it is over: an aborted one left in place
  // would stop the next delivery before it had drawn a single frame.
  const abort = new AbortController();
  setRunningDelivery(abort);
  return abort.signal;
}

/** Ends the running delivery, however it went. */
function endDelivery(): void {
  setRunningDelivery(null);
}

/** The one place the page learns that a delivery has started (its interrupt) or is over (null). */
function setRunningDelivery(abort: AbortController | null): void {
  const busy = abort !== null;
  deliveryBusy = busy;
  // Starting a delivery retires the last one's line, so the two are never on screen together.
  if (busy) clearDeliveryOutcomes();
  deliveryAbort = abort;
  if (!busy) runningDeliveryStatus = null;
  updateDeliveryGate();
  // An extraction reads the blur areas as it runs, so the tool is held still until it is finished.
  blurTool.render();
}

/** Stops the running delivery. What is under way carries on until its next checkpoint — an
 * in-flight part finishes, an overlay frame is drawn — so the line says the interrupt has been asked
 * for rather than that it has landed; the outcome is written by whichever route unwinds. */
function interruptDelivery(): void {
  if (!deliveryAbort || deliveryAbort.signal.aborted) return;
  deliveryAbort.abort();
  if (runningDeliveryStatus) setStatus(runningDeliveryStatus, "Stopping…");
  updateDeliveryGate();
}

els.btnStopDownload.addEventListener("click", interruptDelivery);
els.btnStopUpload.addEventListener("click", interruptDelivery);

/** Extracts the selection `entities` names: an MP4 snippet, or a single PNG frame. Driven by the
 * entities rather than by live state, so scrubbing on while an extraction runs cannot move what is
 * being extracted out from under the name it is being written as. */
async function extractSelection(
  backend: SleapVideoBackend,
  entities: AssetEntities,
  blur: BlurRegion[],
  onProgress: ExtractProgress,
  signal: AbortSignal,
): Promise<ExtractedMedia> {
  if (entities.mode === "frame") {
    onProgress(`Encoding frame ${entities.inFrame}…`);
    return extractFrame({
      backend,
      frameOrder: state.frameOrder,
      frame: entities.inFrame,
      width: state.width,
      height: state.height,
      beh: entities.beh,
      blur,
      signal,
    });
  }
  return extractClip({
    sourceFile: state.sourceFile,
    sourceUrl: state.sourceUrl,
    // Only the streaming backend can cut a selection out of a source it never downloaded; the
    // sleap-io.js fallbacks hold no such thing, and fall through to ffmpeg as before.
    backend: backend instanceof StreamingVideoBackend ? backend : null,
    sourceName: entities.sourceName,
    beh: entities.beh,
    lo: entities.inFrame,
    hi: entities.outFrame,
    fps: state.fps,
    blur,
    onProgress,
    signal,
  });
}

/** One file of an assembled selection, ready for either route. */
interface DeliverableFile {
  blob: Blob;
  /** Where it lands: its asset path in the destination dataset, and the very same path inside a
   * saved bundle. */
  path: string;
  contentType: string;
  /** How the progress line names it. */
  label: string;
  /** The dandi-etag it is stored under, hashed once by the assembly step so that both the upload
   * and the provenance record quote the same value without hashing it twice. */
  digest: BlobDigest;
}

/** Hands one assembled file to whichever route asked for it. */
type DeliverFile = (file: DeliverableFile) => Promise<void>;

/** BEP047's own picture keys for whichever of a snippet or a still frame is being described — a
 * frame has no duration or frame rate to report, so it takes the shorter set (see
 * lib/provenance.ts). `detail` is whatever was read off the file itself. */
function pictureTechnicalFields(kind: SelectionKind, frameCount: number, detail: TechnicalDetail) {
  return kind === "frame"
    ? imageTechnicalFields(state.width, state.height, detail)
    : videoTechnicalFields(state.fps, state.width, state.height, frameCount, detail);
}

/** An extracted file together with the digest it will be stored under — cached as a pair, since
 * whatever is worth not encoding twice is worth not hashing twice either. */
interface ChecksummedMedia {
  media: ExtractedMedia;
  digest: BlobDigest;
}

// What makes a second delivery of a selection cheap: saving a bundle and then uploading it re-uses
// the files the save produced rather than re-encoding an overlay frame by frame and re-hashing a
// multi-gigabyte source. Each slot is keyed by everything its value was derived from, so a new
// selection, video or `.slp` simply fails to match and the work is done again.
const extractOnce = memoOne<ChecksummedMedia>();
const overlayOnce = memoOne<ChecksummedMedia>();
const sourceDigestOnce = memoOne<BlobDigest>();
const annotationDigestOnce = memoOne<BlobDigest>();

/** What an extraction was made from: which load of which video, which frames of it, and what was
 * blurred out of them. */
function selectionKey(entities: AssetEntities): string {
  return `source-${sourceGeneration}|${entities.mode}|${entities.inFrame}|${entities.outFrame}|blur-${blurGeneration}`;
}

const PHASE_LABEL: Record<UploadPhase, string> = { checksum: "Checksumming", upload: "Uploading", register: "Registering" };

function reportUploadStep(label: string, step: string, fraction: number): void {
  setStatus(els.uploadStatus, `${step} ${label}… ${(fraction * 100).toFixed(0)}%`);
  setUploadProgress(fraction);
}

/** Uploads one assembled file, under the digest it was already hashed to. */
async function uploadOne(cfg: ArchiveConfig, file: DeliverableFile, signal: AbortSignal): Promise<void> {
  log(`Uploading ${file.label} to ${file.path} (${bytes(file.blob.size)})…`);
  await uploadAsset(cfg, {
    blob: file.blob,
    path: file.path,
    contentType: file.contentType,
    digest: file.digest,
    // Silent once Stop has been pressed: the part still in flight must not paint over the line
    // saying the upload was asked to stop.
    onPhase: (phase, fraction) => {
      if (!signal.aborted) reportUploadStep(file.label, PHASE_LABEL[phase], fraction);
    },
    signal,
  });
  log(`Uploaded ${file.path}`, "ok");
}

/**
 * Renders the selection with the pose drawn into the pixels, so it can be looked at without a viewer
 * that understands `.slp`. Does nothing when no annotations are loaded, since there would be nothing
 * to draw. Deliberately not tied to the "include the original content" toggle: this is a view of the
 * selection, not a copy of a source.
 */
async function deliverOverlay(
  deliver: DeliverFile,
  directory: string,
  mediaPath: string,
  entities: AssetEntities,
  backend: SleapVideoBackend,
  blur: BlurRegion[],
  onProgress: ExtractProgress,
  signal: AbortSignal,
): Promise<void> {
  const pose = els.slpToggle.checked ? state.pose : null;
  if (!pose) return;
  const label = "the pose overlay";
  // Drawing an overlay is the slowest thing this app does — every frame decoded, drawn and encoded
  // — so a second delivery of the same selection and the same pose re-uses the one already drawn.
  const { media, digest } = await overlayOnce(`${selectionKey(entities)}|pose-${poseGeneration}`, async () => {
    const media = await extractOverlay({
      backend,
      frameOrder: state.frameOrder,
      pose,
      mode: entities.mode,
      inFrame: entities.inFrame,
      outFrame: entities.outFrame,
      fps: state.fps,
      width: state.width,
      height: state.height,
      beh: entities.beh,
      blur,
      onProgress,
      signal,
    });
    return { media, digest: await checksumFor(media.blob, label, onProgress, signal) };
  });
  const path = behAssetPath(directory, media.filename);
  await deliver({ blob: media.blob, path, contentType: media.mime, label, digest });

  // Its own light BEP047 sidecar (see lib/provenance.ts's buildCompanionSidecar) rather than the
  // plain clip's full record: it is a rendering of that clip, not a second source of truth about it,
  // so `Sources` is enough to tie the two together.
  const technical = pictureTechnicalFields(entities.mode, entities.outFrame - entities.inFrame + 1, media.technical);
  const sidecar = buildCompanionSidecar({
    description: "The selection with the pose overlay drawn into the pixels.",
    technical,
    sources: [mediaPath],
    checksum: toFileDigest(digest),
  });
  const sidecarPath = behAssetPath(directory, sidecarFileName(entities.beh, entities.mode, "overlay"));
  await deliverJson(deliver, sidecarPath, "the pose overlay's sidecar", sidecar, onProgress, signal);
}

/** Checksums the source video, and hands it over when the toggle asks for it. The checksum is taken
 * either way: recording which video a clip came from is only useful if that video can be identified
 * again later — and `sourceDigestOnce` holds it for whatever asks next, so nothing is handed back
 * from here. */
async function deliverOriginalVideo(
  deliver: DeliverFile,
  directory: string,
  beh: BehEntities,
  onProgress: ExtractProgress,
  signal: AbortSignal,
): Promise<void> {
  const original = state.sourceFile;
  if (!original) return;
  const label = "the original video";
  // Keyed to the load rather than the selection: the same bytes hash to the same digest however
  // many selections are cut out of them, and this is the hash that can take minutes.
  const originalDigest = await sourceDigestOnce(`source-${sourceGeneration}`, () => checksumFor(original, label, onProgress, signal));
  if (!els.uploadOriginal.checked) return;
  // Whether the source carries sound decides both what this copy is called and what its sidecar can
  // say about it. BEP047 names an audio-bearing recording `_audiovideo` where a silent one is
  // `_video`, and this copy is the only file a delivery writes that can be either: everything
  // extracted from it drops audio on the way out (see lib/ffmpeg.ts), so the derivative stays
  // `_video` whatever the source held. Read off the file itself rather than assumed from its
  // container or its name (see lib/audioFormat.ts); one that cannot be opened at all reads as silent.
  const audio = await audioFormatInfo(original);
  // BEP047 entity-shaped, like everything else this app writes — not the name it arrived with — but
  // with no disambiguator at all (see lib/bidsPath.ts's own header comment and
  // `sourcedataOriginalFilename`): re-delivering the same source is expected to overwrite this copy,
  // not duplicate it.
  const originalName = sourcedataOriginalFilename(beh, original.name, audio !== null);
  const originalPath = behAssetPath(directory, originalName);
  await deliver({
    blob: original,
    path: originalPath,
    contentType: original.type || "video/mp4",
    label,
    digest: originalDigest,
  });

  // The technical properties of the source itself — already read off its own container when it was
  // loaded (see loadVideo), not re-derived here — so the raw file sitting in `sourcedata` carries the
  // same kind of sidecar a BEP047 media file does, without needing a probing library of its own.
  // Codec, its RFC 6381 string, pixel format and bit depth are only known when the streaming backend
  // itself named them; the sleap-io.js fallback backends never expose any of this to this app, so
  // nothing is claimed rather than guessed. A `?test&mock_video` preview is the one exception: its
  // synthesized clip is really VP8 (see lib/testInjection.ts's synthesizeVideoFile), an implementation
  // detail of the mock rather than anything worth previewing — the values below are h264's own typical
  // ones instead, which is what a real delivery's own source almost always reports, spelled the way
  // that source would be read back (mediabunny names H.264 `"avc"`).
  const isMockVideo = testInjection?.mockVideoFrames != null || testInjection?.mockVideoLongSeconds != null;
  const sourceDetail: TechnicalDetail = isMockVideo
    ? { codec: "avc", codecRFC6381: "avc1.42E01E", pixelFormat: "yuv420p", bitDepth: 8 }
    : state.backend instanceof StreamingVideoBackend
      ? state.backend.technical
      : {};
  await deliverSidecar(deliver, directory, originalName, onProgress, signal, {
    description: "The source video this selection was clipped from.",
    technical: {
      ...videoTechnicalFields(state.fps, state.width, state.height, state.totalFrames, sourceDetail),
      ...audioTechnicalFields(audio),
    },
    sources: [],
    checksum: toFileDigest(originalDigest),
  });
}

/** Same for a loaded pose file (`.slp` or `.nwb`): it rides along on the same toggle and is
 * checksummed either way. Placed in `derivatives/` alongside the extract, not `sourcedata/`: it is
 * itself the output of a pose estimation pipeline run over the source video, not the raw recording.
 *
 * It travels without a sidecar of its own. Both formats are self-describing — a `.slp` and an `.nwb`
 * each carry their own skeleton, their own frame indices and their own provenance inside the file —
 * so a companion `.json` naming the format and pointing back at the video would only restate what
 * opening the file says better. The video and image assets this app produces still get theirs: those
 * are BEP047 media files, where the sidecar is where the technical keys are defined to live. */
async function deliverAnnotationFile(
  deliver: DeliverFile,
  directory: string,
  onProgress: ExtractProgress,
  signal: AbortSignal,
): Promise<void> {
  const poseFile = state.poseFile;
  if (!poseFile) return;
  const label = "the annotations";
  const digest = await annotationDigestOnce(`pose-${poseGeneration}`, () => checksumFor(poseFile, label, onProgress, signal));
  if (!els.uploadOriginal.checked) return;
  const path = behAssetPath(directory, verbatimFilename(poseFile.name));
  await deliver({ blob: poseFile, path, contentType: poseFile.type || "application/octet-stream", label, digest });
}

/** Writes a companion sidecar beside an already-delivered file: same base name, `.json` in place of
 * its extension. For the copy of the source video, which is not itself a BEP047 media file this app
 * produced — see lib/provenance.ts's buildCompanionSidecar. The pose file gets none, for the reason
 * `deliverAnnotationFile` gives. */
async function deliverSidecar(
  deliver: DeliverFile,
  directory: string,
  filename: string,
  onProgress: ExtractProgress,
  signal: AbortSignal,
  input: Parameters<typeof buildCompanionSidecar>[0],
): Promise<void> {
  const sidecarName = `${verbatimFilename(filename).replace(/\.[^./]+$/, "")}.json`;
  const sidecarPath = behAssetPath(directory, sidecarName);
  await deliverJson(deliver, sidecarPath, `${filename}'s sidecar`, buildCompanionSidecar(input), onProgress, signal);
}

/** Serializes `doc` and hands it to `deliver` as a JSON asset at `path`, hashing it on the way like
 * every other file. Every JSON a delivery writes — the extract's own sidecar, the companions', and
 * the three `dataset_description.json` files — goes out through here, so all of them are written
 * with the same two-space indentation and the same content type. */
async function deliverJson(
  deliver: DeliverFile,
  path: string,
  label: string,
  doc: unknown,
  onProgress: ExtractProgress,
  signal: AbortSignal,
): Promise<void> {
  const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
  await deliver({ blob, path, contentType: "application/json", label, digest: await checksumFor(blob, label, onProgress, signal) });
}

/** Hashes one file for delivery, reporting progress on whichever route's status line is listening.
 * Hashing a multi-gigabyte original is the longest single step a delivery has, so it takes the
 * interrupt too rather than running to the end of the file whatever the visitor asked for. */
function checksumFor(blob: Blob, label: string, onProgress: ExtractProgress, signal: AbortSignal): Promise<BlobDigest> {
  return checksumBlob(
    blob,
    (fraction) => onProgress(`${PHASE_LABEL.checksum} ${label}… ${(fraction * 100).toFixed(0)}%`, fraction),
    signal,
  );
}

interface AssembleParams {
  /** Captured by the caller: `state.backend` is mutable, so a load mid-delivery must not swap what
   * these steps are reading frames from. */
  backend: SleapVideoBackend;
  /** Runs once after extraction, before the first file is handed over — where the upload route
   * refreshes its token, so a long encode cannot age it out mid-transfer. */
  onReady?: () => Promise<void>;
  /** Reads whichever of the three `dataset_description.json` files (see lib/datasetDescription.ts)
   * already exist at the destination, so this delivery's `GeneratedBy` entry folds into them rather
   * than replacing whatever another pipeline already recorded there. Omitted for a saved bundle,
   * which has no archive to read one from — its three files are always written fresh. */
  existingDescriptions?: () => Promise<ExistingDatasetDescriptions>;
  deliver: DeliverFile;
  onProgress: ExtractProgress;
  /** The running delivery's interrupt (see @brain-bbqs/utils): handed to every step, and read again
   * between them, so Stop lands within one file rather than at the end of the whole tree. */
  signal: AbortSignal;
}

interface AssembledSelection {
  directories: DeliveryDirectories;
  createdAt: Date;
}

/**
 * Extracts the current selection and hands every file it produces to `deliver`, in the order they
 * are meant to land: the selection itself, its pose overlay and their sidecars, the original
 * content, then the three `dataset_description.json` files this delivery's `GeneratedBy` entry
 * belongs in. Both routes come through here, which is what makes a saved bundle hold exactly what an
 * upload would have written.
 */
async function assembleSelection(params: AssembleParams): Promise<AssembledSelection> {
  const { backend, onProgress, signal } = params;
  // Every file goes out through here, so one check covers every handover: whatever has just been
  // extracted, hashed or drawn is dropped rather than saved or sent once Stop has been pressed.
  const deliver: DeliverFile = async (file) => {
    throwIfInterrupted(signal);
    await params.deliver(file);
  };
  // One instant for the whole delivery: it becomes the `recording-<label>` entity every file shares,
  // and the save route stamps its bundle's entries with it.
  const createdAt = new Date();
  const entities = currentEntities(createdAt);
  const { mode: kind, inFrame: lo, outFrame: hi, beh } = entities;
  // Copied, not referenced: every file this delivery writes has to be blurred the same way, and the
  // areas on screen are editable until the moment the controls are disabled.
  const blur = state.blurRegions.map((region) => ({ ...region }));
  // Re-used when this selection has already been extracted — saving a bundle and then uploading it
  // encodes nothing the second time round.
  const { media, digest: mediaDigest } = await extractOnce(selectionKey(entities), async () => {
    const media = await extractSelection(backend, entities, blur, onProgress, signal);
    return { media, digest: await checksumFor(media.blob, `the ${kind}`, onProgress, signal) };
  });
  await params.onReady?.();
  const directories = deliveryDirectories(beh);

  // The extracted selection goes first: it is the point of the delivery, and the original — which
  // can be orders of magnitude larger — is a recommended companion, not a prerequisite for it.
  const mediaPath = behAssetPath(directories.derivatives, media.filename);
  await deliver({ blob: media.blob, path: mediaPath, contentType: media.mime, label: `the ${kind}`, digest: mediaDigest });

  await deliverOverlay(deliver, directories.derivatives, mediaPath, entities, backend, blur, onProgress, signal);
  await deliverOriginalVideo(deliver, directories.sourcedata, beh, onProgress, signal);
  await deliverAnnotationFile(deliver, directories.derivatives, onProgress, signal);

  const provenanceInput: ProvenanceInput = { description: els.selectionDescription.value };

  // The sidecar the extracted clip/frame itself carries: the description typed for this delivery,
  // the file's checksums and BEP047's own technical keys (see lib/provenance.ts). Its `GeneratedBy`
  // entry goes into the `dataset_description.json` files below instead.
  const technical = pictureTechnicalFields(kind, hi - lo + 1, media.technical);
  const sidecar = buildBehSidecar(provenanceInput, technical, toFileDigest(mediaDigest));
  const sidecarPath = behAssetPath(directories.derivatives, sidecarFileName(beh, kind));
  // The one file that is never re-used: it names this delivery's own instant, so it differs even
  // when everything it describes was carried over from the last one.
  await deliverJson(deliver, sidecarPath, "the sidecar record", sidecar, onProgress, signal);

  // Every `dataset_description.json` this delivery's tool identity belongs in — the dataset root's
  // own, the derivatives pipeline's, and sourcedata/rawbids's own (so that subtree validates as a
  // complete raw BIDS dataset by itself) — folded in rather than overwritten (see
  // lib/datasetDescription.ts). A bundle has no archive to read existing ones from, so it always
  // writes them fresh; unpacked into a dataset that already has its own, a person reconciles them by
  // hand, same as any other file a bundle might collide with.
  throwIfInterrupted(signal);
  const existing = (await params.existingDescriptions?.()) ?? { root: null, derivatives: null, sourcedata: null };
  const generatedByEntry = buildGeneratedByEntry();
  const sourceDataset = buildSourceDatasetEntry(currentConfig().api, state.sourceArchive);
  // Read off the module-level identity, which is set whichever route is used: a visitor can be
  // signed in while using Export, and deserves the same credit in `Authors` there.
  const descriptions = mergedDatasetDescriptions(existing, generatedByEntry, sourceDataset, kind, currentUser?.username ?? null);
  for (const [path, doc] of [
    [DATASET_DESCRIPTION_PATH, descriptions.root],
    [DERIVATIVES_DESCRIPTION_PATH, descriptions.derivatives],
    [SOURCEDATA_DESCRIPTION_PATH, descriptions.sourcedata],
  ] as const) {
    await deliverJson(deliver, path, path, doc, onProgress, signal);
  }

  return { directories, createdAt };
}

/** Exports the selection as a `.tar.gz` holding the same files, at the same paths, an upload would
 * have written — so what is on disk can be unpacked, read, or handed to someone else without having
 * to reconstruct what the archive would have seen. */
async function runDownload(): Promise<void> {
  const backend = state.backend;
  if (!backend) return;
  // The interrupt this delivery runs under, held locally: the unwind below still needs it after the
  // flag — and the controller with it — has been dropped.
  const signal = beginDelivery();
  runningDeliveryStatus = els.downloadStatus;
  try {
    const bundled: BundleEntry[] = [];
    const { createdAt } = await assembleSelection({
      backend,
      signal,
      // Silent once Stop has been pressed, so the step that has not noticed yet cannot paint over
      // the line saying it was asked to stop.
      onProgress: (message) => {
        if (!signal.aborted) setStatus(els.downloadStatus, message);
      },
      // Every file is hashed on its way in even though nothing is being uploaded: the sidecar
      // inside the bundle quotes the same digests an upload would have registered, so a selection
      // saved now and uploaded later is identifiable as the same bytes.
      deliver: (file) => {
        bundled.push({ path: file.path, blob: file.blob });
        return Promise.resolve();
      },
    });
    throwIfInterrupted(signal);
    setStatus(els.downloadStatus, "Packing the bundle…");
    const bundle = await tarGzip(bundled, createdAt);
    // The last checkpoint: a bundle packed but never handed to the browser is one nothing has to be
    // told about, where a download that starts cannot be called back.
    throwIfInterrupted(signal);
    const filename = bundleFileName(state.sourceArchive?.dandisetId ?? null);
    saveBlob(bundle, filename);
    endDelivery();
    setStatusNaming(els.downloadStatus, "Exported ", filename, ` (${bundled.length} files, ${bytes(bundle.size)})`, "ok");
    log(`Exported ${filename} (${bundled.length} files, ${bytes(bundle.size)})`, "ok");
  } catch (e) {
    endDelivery();
    // A stopped export is not a failed one: nothing was written anywhere, and the card goes back to
    // where it was so the selection can be adjusted and exported again.
    if (isInterruption(e)) {
      setStatus(els.downloadStatus, "Export stopped. Adjust the selection and try again.", "stopped");
      log("Export stopped.", "warn");
      return;
    }
    setStatus(els.downloadStatus, friendlyError(e), "err");
    log(`Export failed: ${friendlyError(e)}`, "err");
    console.error(e);
  }
}

async function runUpload(): Promise<void> {
  const backend = state.backend;
  if (!backend) return;
  // See runDownload: the interrupt this delivery runs under, held past the point the flag is dropped.
  const signal = beginDelivery();
  // Set after beginDelivery, which retires the previous delivery — and would otherwise retire this
  // one's flag with it.
  uploadSubmitted = true;
  updateDeliveryGate();
  setUploadProgress(0);
  runningDeliveryStatus = els.uploadStatus;
  // What a stop would leave behind. Registered assets are not withdrawn — the bytes are in the
  // dataset the moment the archive validates them — so the count is what the outcome line reports.
  let registered = 0;
  try {
    const { directories } = await assembleSelection({
      backend,
      signal,
      onReady: async () => {
        // Refresh the token before the first request rather than mid-transfer, where an expiry would
        // strand a half-finished multipart upload.
        await ensureFreshOAuth();
        const cfg = currentConfig();
        if (!cfg.dandisetId) throw new Error("Pick an upload destination first.");
        // The `dataset_description.json` files credit the uploader in `Authors`, so resolve the
        // account here if the header's own lookup has not landed (or was never made) yet.
        currentUser ??= await fetchArchiveUser(cfg).catch(() => null);
      },
      existingDescriptions: () => readExistingDatasetDescriptions(currentConfig()),
      // Silent once Stop has been pressed, for the same reason the save route's is.
      onProgress: (message, fraction) => {
        if (signal.aborted) return;
        setStatus(els.uploadStatus, message);
        setUploadProgress(fraction ?? 0);
      },
      deliver: async (file) => {
        await uploadOne(currentConfig(), file, signal);
        registered++;
      },
    });

    const cfg = currentConfig();
    endDelivery();
    setUploadProgress(1, true);
    // Deliberately terse: uploadOne() has already logged every asset path to the console, and the
    // link goes straight to this upload's own derivatives directory in the archive's file browser.
    setStatusLink(
      els.uploadStatus,
      "Upload complete - ",
      fileBrowserUrl(cfg.web, cfg.dandisetId, directories.derivatives),
      "click here to view and share",
      "ok",
    );
    log(`Upload complete: ${directories.derivatives}/`, "ok");
  } catch (e) {
    // Back on offer: an upload that failed, or one the visitor stopped, is worth pressing again.
    uploadSubmitted = false;
    endDelivery();
    setUploadProgress(null);
    if (isInterruption(e)) {
      // Whatever had already gone up stays there, under this delivery's own `recording-` stamp; the
      // next upload is stamped afresh, so it lands beside them rather than replacing them.
      const left =
        registered === 0
          ? "Nothing reached the dataset."
          : `${registered} file${registered === 1 ? "" : "s"} had already gone up and stay in the dataset, in a directory of their own.`;
      setStatus(els.uploadStatus, `Upload stopped. ${left} Adjust the selection and upload again.`, "stopped");
      log(`Upload stopped after ${registered} file(s).`, "warn");
      return;
    }
    setStatus(els.uploadStatus, `Upload failed: ${friendlyError(e)}`, "err");
    log(`Upload failed: ${friendlyError(e)}`, "err");
    console.error(e);
  }
}

els.btnDownload.addEventListener("click", () => void runDownload());
els.btnUpload.addEventListener("click", () => void runUpload());

loadSettings();
renderAuthUI();
// Applied before the archive is consulted so a restored choice is the first thing painted, rather
// than the default briefly winning and being corrected once the dataset listing lands.
applyDeliveryMode();
// Started here and awaited in both directions: by the dataset listing, which needs whichever token
// this load ends up holding, and by a link being opened below against an archive asset.
const signInReady = resumeSignIn();
void initEmberAuth();

/**
 * The address a remote video's bytes are read from, which is not always the address a link names.
 *
 * The archive's own asset URL is what a link carries (see lib/embargoed.ts), but its bytes sit
 * behind a redirect — and for an embargoed file, behind a signature the archive only issues to a
 * signed-in token. So a signed-in visitor makes the same exchange the browse pane makes when a row
 * is picked, and streams from the bucket the archive points at. Anything else, and any exchange
 * that fails, is opened at the address given: that is what a URL param has always done, and a
 * failure then reports itself on the stage rather than here.
 */
async function streamUrlFor(url: string): Promise<string> {
  if (!isAssetDownloadUrl(currentConfig(), url)) return url;
  // Waited on rather than read straight off: this load may be the one a sign-in is landing on, and
  // a link shared out of the browse pane is very often one only a signed-in visitor can open.
  await signInReady;
  if (!oauthTokens) return url;
  try {
    await ensureFreshOAuth();
    return await resolveAssetStreamUrl(currentConfig(), url);
  } catch (e) {
    // The address is logged as an argument rather than interpolated into the message: it comes off
    // the query string, and console.warn reads its first argument as a format string.
    console.warn("Could not ask EMBER where this asset is streamed from; opening the address as given:", url, e);
    return url;
  }
}

/** A file name for a URL: its last path segment, or `fallback` where that names nothing — the
 * archive's asset endpoints end in `/download/`, which is not a file name. */
function nameFromUrl(url: string, fallback: string): string {
  const last = url.split("?")[0].split("#")[0].split("/").filter(Boolean).pop() ?? "";
  return /\.[a-z0-9]{2,5}$/i.test(last) ? last : fallback;
}

/** Puts a link's marks back on the video it just opened. Held to the video's own bounds, like every
 * other way a frame is set here, so a link made against a longer recording lands at the end of this
 * one rather than off it. */
async function applyUrlMarks(link: UrlState): Promise<void> {
  if (!state.backend) return;
  const last = lastFrame();
  const held = (frame: number | null): number | null => (frame === null ? null : clamp(frame, 0, last));
  const lo = held(link.inF);
  const hi = held(link.outF);
  // A link naming no marks at all is a link to the video and nothing more — the older `?url=`
  // spelling is exactly that — so it keeps the range the load already marked out rather than
  // stripping it back off again.
  if (lo !== null || hi !== null) {
    // Ends the wrong way round are put back in order rather than refused: which is In and which is
    // Out is what the two numbers say, not which of them a hand-written link put first.
    state.inF = lo !== null && hi !== null ? Math.min(lo, hi) : lo;
    state.outF = lo !== null && hi !== null ? Math.max(lo, hi) : hi;
  }
  if (link.mode === "frame") {
    selectSeg(els.modeSeg, "frame");
    setMode("frame");
  }
  selectionChanged();
  // A hand-written link can name marks and no playhead. Landing on the start of the range it names
  // keeps it looking like a link the app wrote, rather than leaving the playhead a fifth into a
  // track whose band has just moved somewhere else (see resetSelection).
  const frame = held(link.frame) ?? (lo !== null || hi !== null ? selRange()[0] : null);
  // Forced, because the frame a link names can be the one the load already opened on, which would
  // otherwise be a seek to where the player already is.
  if (frame !== null) await seek(frame, true);
}

/**
 * Opens whatever the address describes: the streamed video and pose file, the marks made in them,
 * and the description typed for the delivery (see lib/urlState.ts).
 *
 * `?url=` and `?pose=` on their own are the older, hand-written spelling of the same thing (`?slp=`
 * older still) and still mean what they always did — a video and a pose file, with nothing marked.
 */
async function initFromUrl(): Promise<void> {
  // Read before anything below can rewrite it, and before the first coalesced write lands.
  const held = takeStashedUrlState();
  const inBar = readUrlState(location.search);
  // An address with no video in it and a session held from a sign-in means this is the load that
  // came back from the archive's authorize page, which can only return to the bare page address:
  // the session that was left behind is picked back up here.
  const link = inBar.url ? inBar : held ? readUrlState(held) : inBar;
  if (link.description) {
    els.selectionDescription.value = link.description;
    updateDeliveryGate();
  }
  // Set before the video, so the first frame is drawn the way the link asks for. On its own this
  // changes nothing on screen: with no pose loaded there is no overlay and no switch to see. It is
  // what the switch reads once one arrives — including a local pose file dropped in beside a link
  // to a streamed recording, which is the pairing a link cannot carry by itself.
  els.showPose.checked = link.overlay;
  if (link.url) {
    // A remote URL is the EMBER-stream path — reflect it in the source toggle.
    selectSeg(els.srcSeg, "ember");
    setSrcPane("ember");
    els.emberUrl.value = link.url;
    await loadVideo(await streamUrlFor(link.url), nameFromUrl(link.url, "video.mp4"), link.url);
    // Before the pose file, which is the slower half of a link and has nothing to do with where the
    // marks go.
    await applyUrlMarks(link);
  }
  if (link.pose) await loadPoseFile(link.pose, nameFromUrl(link.pose, "labels.slp"));
  // Whatever was restored is now the session, so the bar says so — it may have come out of the
  // sign-in stash rather than out of the bar itself. A video that did not open leaves the link
  // there all the same: a reload is then another go at it rather than the end of it.
  writeUrl(state.sourceUrl ? urlState() : link);
}

// ============================================================
// `?test&mock_video`/`&mock_slp` — see lib/testInjection.ts
// ============================================================
// The single highest-value injection: most of the others are only interesting once a video is on
// screen, and this is the only one that puts one there without a local file or a real stream.

/** `mock_ready`'s own step: marks a selection and types a description, the two things Export/Upload
 * gate on (see updateDeliveryGate), so the mock video lands directly on a saveable state — the whole
 * point of the injection being to preview real Export/Upload *output* without doing that by hand each
 * time. `&snippet` marks a real range instead of the default `&frame`'s still frame — frame mode
 * needs no ffmpeg.wasm (and so no CDN) to extract, which is why it is the default, but a snippet is
 * worth previewing live too (`extracted`'s own `VideoCodec`/etc, an overlay if `mock_slp` is given).
 *
 * Both land on real, deliberately mid-clip indices rather than the whole recording or the frame it
 * opened on (see lib/testInjection.ts's `MOCK_READY_FRAME`/`MOCK_READY_RANGE`, and `&frame=<n>` /
 * `&snippet=<lo>-<hi>` to name others). Held to this video's own bounds the same way `applyUrlMarks`
 * holds a hand-written link's, so a short `mock_video=<n>` still lands somewhere real rather than
 * past the end. The frame case has to move the playhead, not just the marks: frame mode extracts
 * whatever `state.cur` points at (see `currentEntities`). */
async function applyMockReady(injection: TestInjection): Promise<void> {
  const last = lastFrame();
  const held = (frame: number): number => clamp(frame, 0, last);
  if (injection.mockReadyMode === "snippet") {
    state.inF = held(injection.mockReadyRange.lo);
    state.outF = held(injection.mockReadyRange.hi);
    selectionChanged();
    // Parked on the range's own start, the way a load parks it on the range it marks out, so the
    // picture on screen is inside what would be extracted. Never extending the marks that were just
    // set, whatever a key held during the load might otherwise have meant.
    await seek(state.inF, true, false);
  } else {
    selectSeg(els.modeSeg, "frame");
    setMode("frame");
    await seek(held(injection.mockReadyFrame), true, false);
  }
  els.selectionDescription.value = "Mock description, from a ?test&mock_ready live-test link.";
  updateDeliveryGate();
}

/** Loads a synthesized clip exactly as if it had been dropped onto the picker, so every real load
 * path (frame decode, timeline, delivery panes) runs against it unmodified. `mock_video_long` takes
 * the sparse, fast-to-build path instead (see `synthesizeLongVideoFile`) — the two are mutually
 * exclusive, since both stand in for the same drop. `&from_ember` gives the mock video a fixed,
 * BIDS-entity-shaped source path/URL instead (see lib/testInjection.ts's `fromEmberArchiveSource`
 * and `fromEmberSourceUrl`),
 * previewing the more advanced metadata an archive-sourced delivery carries — a real `URL` in
 * `SourceDatasets`, a known subject/session in the derivatives path — rather than the `sub-unknown`,
 * no-URL fallback `&from_local` (the default, and still the common "dropped locally" case) previews. */
async function applyMockVideo(): Promise<void> {
  if (testInjection?.mockVideoFrames != null) {
    const file = testInjection.mockAudio
      ? await synthesizeAudioVideoFile(testInjection.mockVideoFrames)
      : await synthesizeVideoFile(testInjection.mockVideoFrames);
    await loadVideo(
      file,
      file.name,
      fromEmberSourceUrl(testInjection, file.name),
      undefined,
      fromEmberArchiveSource(testInjection, file.name),
    );
    if (testInjection.mockSlp) applyMockPose();
    if (testInjection.mockReady) await applyMockReady(testInjection);
    return;
  }
  if (testInjection?.mockVideoLongSeconds != null) {
    const file = await synthesizeLongVideoFile(testInjection.mockVideoLongSeconds);
    await loadVideo(
      file,
      file.name,
      fromEmberSourceUrl(testInjection, file.name),
      undefined,
      fromEmberArchiveSource(testInjection, file.name),
    );
    if (testInjection.mockReady) await applyMockReady(testInjection);
  }
}

/**
 * Synthesizes a pose model over the mock video and runs it through the real match-checking code
 * (`poseVideoMismatches`/`poseVideoWarnings`) rather than a fake DOM overlay, so the SLEAP card, the
 * pose overlay and — with `&mismatch` — the mismatch refusal all behave exactly as they would for a
 * real `.slp`. Building the HDF5 bytes of an actual `.slp` in-page is not worth doing for a preview:
 * this constructs the same in-memory `PoseModel`/`PoseSourceMeta` shapes `loadPoseFile` would have
 * derived from one, and hands them to the same downstream code.
 */
function applyMockPose(): void {
  if (!state.backend) return;
  enablePoseStep();
  const nodes = ["nose", "left_ear", "right_ear", "tail_base"];
  const edges: [number, number][] = [
    [0, 1],
    [0, 2],
    [0, 3],
  ];
  const byFrame = new Map<number, PoseInstance[]>();
  for (let f = 0; f < state.totalFrames; f++) {
    // A pose that visibly walks across the frame, so a screenshot at any point in the clip shows
    // something moving rather than four dots frozen in one spot.
    const t = state.totalFrames > 1 ? f / (state.totalFrames - 1) : 0;
    const cx = state.width * (0.15 + 0.7 * t);
    const cy = state.height * 0.5;
    byFrame.set(f, [
      {
        track: 0,
        kind: "predicted",
        score: 0.9,
        points: [
          { x: cx, y: cy - 10, score: 0.9 },
          { x: cx - 8, y: cy - 4, score: 0.9 },
          { x: cx + 8, y: cy - 4, score: 0.9 },
          { x: cx, y: cy + 12, score: 0.9 },
        ],
      },
    ]);
  }
  const pose: PoseModel = { skeleton: { name: "test-injection-skeleton", nodes, edges }, tracks: ["mock_animal"], byFrame };
  const name = "test-injection-mock.slp";
  const video = loadedVideoMeta();
  if (!video) return;
  const meta: PoseSourceMeta = testInjection?.mismatch
    ? {
        filename: "a-different-recording.mp4",
        frames: state.totalFrames + 500,
        width: state.width * 3,
        height: state.height * 3,
        fps: state.fps,
        maxLabeledFrame: state.totalFrames - 1,
        videoCount: 1,
        seriesLength: null,
      }
    : {
        filename: video.name,
        frames: video.frames,
        width: video.width,
        height: video.height,
        fps: video.fps,
        maxLabeledFrame: state.totalFrames - 1,
        videoCount: 1,
        seriesLength: null,
      };
  const mismatches = poseVideoMismatches(meta, video);
  if (mismatches.length) {
    rejectPose(name, ".slp", video, mismatches);
    return;
  }
  adoptPose({ pose, poseFile: null, poseUrl: null, poseMeta: meta, poseName: name, poseKind: ".slp" }, video);
}

// `?test&remote_listing=N` fakes what the browse pane would show, but the pane itself is only ever
// opened by hand — so on its own the fake listing would sit unseen behind the local-file dropzone.
// Switching to it here is what makes the URL alone the whole smoketest.
if (fakedListingCount() !== null) {
  selectSeg(els.srcSeg, "browse");
  setSrcPane("browse");
}

void initFromUrl().then(() => void applyMockVideo());

log("Ready. Load a local video or stream one from EMBER to begin.");
