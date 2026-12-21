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
import { fmtTime } from "./lib/format";
import { defaultSelection, windowHalfSeconds, clamp, DEFAULT_FPS, DEFAULT_WINDOW_HALF_SECONDS } from "./lib/timeline";
import { buildFrameOrder, drawVideoFrame } from "./lib/video";
import { openStreamingBlob, openStreamingUrl } from "./lib/streaming";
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
import { defaultDeliveryMode, fileBrowserUrl, selectionKind, DELIVERY_MODES, type DeliveryMode, type SelectionKind } from "./lib/delivery";
import { behEntities } from "./lib/bidsPath";
import { bytes, errorMessage, isInterruption, throwIfInterrupted } from "@brain-bbqs/utils";
import { bundleFileName, type AssetEntities } from "./lib/extract";
import { tarGzip, type BundleEntry } from "./lib/bundle";
import { PHASE_LABEL, uploadAsset } from "./lib/upload";
import { readExistingDatasetDescriptions } from "./lib/datasetDescription";
import { friendlyError } from "./lib/errors";
import { createSelectionAssembler, type DeliverableFile } from "./ui/selectionAssembler";
import { createTimelineControls } from "./ui/timelineControls";
import { createTransport } from "./ui/transport";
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
// heap alongside it pushes the tab into thrashing. 32 still covers the read-ahead window (see
// ui/transport.ts).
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
    forgetReadAhead();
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
  forgetReadAhead();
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
 * being played (see ui/transport.ts's playbackNote). */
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
// Seeking, playback, the frames read ahead of the playhead and the lighter copy played once the
// player falls behind are wired up in ui/transport.ts. The playhead itself stays in state.cur, since
// the trim track, the address bar and the delivery card all read it; the buttons and keys that drive
// the player are bound further down, with the rest of the page's listeners.

// Shift-held seeking extends the selection to cover the frames scrubbed over (video mode only).
let shiftHeld = false;
let shiftAnchor: number | null = null;

const { seek, stopPlay, togglePlay, playbackNote, dropProxy, forgetReadAhead } = createTransport(els, {
  state,
  sourceGeneration: () => sourceGeneration,
  busy: () => deliveryBusy,
  frameCacheSize: FRAME_CACHE_SIZE,
  selRange,
  shiftHeld: () => shiftHeld,
  growSelection,
  followPlayhead: () => followPlayhead(),
  updateSelUI: () => updateSelUI(),
  renderFrame,
  caption,
  stageStatus,
  log,
});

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

// ============================================================
// The trim track, the overview and the frame fields
// ============================================================
// The track under the player, its three markers, the overview of the whole recording beneath it and
// the three frame fields are wired up in ui/timelineControls.ts. The marks themselves stay in
// state.inF and state.outF, since a delivery, the address bar and playback all read them; what a
// moved mark means for those is selectionChanged, above.

const { view, followPlayhead, updateSelUI, buildRuler, refreshOverview } = createTimelineControls(els, {
  state,
  busy: () => deliveryBusy,
  lastFrame,
  selRange,
  selectionChanged,
  seek,
  stopPlay,
  syncUrl,
  updateDeliveryPreview,
  clearDeliveryOutcomes,
});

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

// Assembling a delivery's files lives in ui/selectionAssembler.ts; this is everything it reads of
// the page, handed over where that code used to sit.
const { assembleSelection } = createSelectionAssembler(els, {
  state,
  sourceGeneration: () => sourceGeneration,
  poseGeneration: () => poseGeneration,
  blurGeneration: () => blurGeneration,
  currentEntities,
  apiRoot: () => currentConfig().api,
  username: () => currentUser?.username ?? null,
  sourceIsMock: () => testInjection?.mockVideoFrames != null || testInjection?.mockVideoLongSeconds != null,
});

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
