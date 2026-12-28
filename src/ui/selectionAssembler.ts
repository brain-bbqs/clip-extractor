import type { ClipExtractorElements } from "./elements";
import { throwIfInterrupted, verbatimFilename } from "@brain-bbqs/utils";
import { audioFormatInfo } from "../lib/audioFormat";
import { behAssetPath, derivativesUri, sourcedataOriginalFilename, type BehEntities } from "../lib/bidsPath";
import type { ArchiveSource } from "../lib/archives";
import { BIDSIGNORE_PATHS, mergedBidsIgnore } from "../lib/bidsIgnore";
import type { BlurRegion } from "../lib/blur";
import {
  mergedDatasetDescriptions,
  DATASET_DESCRIPTION_PATH,
  DERIVATIVES_DESCRIPTION_PATH,
  SOURCEDATA_DESCRIPTION_PATH,
  type ExistingDatasetDescriptions,
} from "../lib/datasetDescription";
import { deliveryDirectories, type DeliveryDirectories, type SelectionKind } from "../lib/delivery";
import {
  extractClip,
  extractFrame,
  extractOverlay,
  mediaFileName,
  overlayFileName,
  poseFileName,
  sidecarFileName,
  type AssetEntities,
  type ExtractedMedia,
  type ExtractProgress,
} from "../lib/extract";
import { buildGeneratedByEntry } from "../lib/generatedBy";
import { memoOne } from "../lib/memo";
import {
  mergedParticipants,
  NO_PARTICIPANTS,
  PARTICIPANTS_COLUMNS_PATH,
  PARTICIPANTS_TABLE_PATH,
  type ExistingParticipants,
  type ParticipantDetails,
} from "../lib/participants";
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
} from "../lib/provenance";
import { StreamingVideoBackend } from "../lib/streaming";
import type { PoseModel, SleapVideoBackend } from "../lib/types";
import { checksumBlob, PHASE_LABEL, type BlobDigest } from "../lib/upload";

// Turns the current selection into the files a delivery writes and hands each one to whichever route
// asked for it: the selection itself, its pose overlay, the original content, and the sidecars, the
// participants table and the dataset descriptions that describe them. Both routes come through here,
// which is what makes a saved bundle hold exactly what an upload would have written, apart from a
// `dataset_description.json` the destination already has and that gains nothing: the upload leaves that
// one out, the bundle never does. What the files are made from stays in the host's own state, since the
// player, the pose card and the blur tool each own part of it, so everything here reads it through the
// host as each step runs.

/** What the assembly reads of the page's state. The host hands over the one object its own code
 * reads and writes, so a value read here after a long encode is as current as it is there. */
export interface AssemblyState {
  backend: SleapVideoBackend | null;
  frameOrder: number[] | null;
  totalFrames: number;
  fps: number;
  width: number;
  height: number;
  sourceFile: File | null;
  sourceUrl: string | null;
  sourceArchive: ArchiveSource | null;
  pose: PoseModel | null;
  poseFile: File | null;
  blurRegions: BlurRegion[];
}

/** What the assembly needs from the page around it. */
export interface SelectionAssemblerHost {
  state: Readonly<AssemblyState>;
  /** Counters the host bumps on every load of a video, every load of a pose file and every change to
   * the blur areas. An earlier extraction is re-used only while the ones it was made under still
   * stand. */
  sourceGeneration: () => number;
  poseGeneration: () => number;
  blurGeneration: () => number;
  /** The entities of whatever the selector points at now, stamped with `now`. */
  currentEntities: (now: Date) => AssetEntities;
  /** What the visitor gave about the subject those entities name, or null when they gave nothing. */
  subjectDetails: () => ParticipantDetails | null;
  /** The archive's API root, which names the dataset a source video came out of. */
  apiRoot: () => string;
  /** The signed-in account, credited in the dataset descriptions; null when nobody is signed in. */
  username: () => string | null;
  /** Whether the open video is a `?test` mock rather than a real recording. */
  sourceIsMock: () => boolean;
}

export interface SelectionAssembler {
  assembleSelection: (params: AssembleParams) => Promise<AssembledSelection>;
}

/** One file of an assembled selection, ready for either route. */
export interface DeliverableFile {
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
export type DeliverFile = (file: DeliverableFile) => Promise<void>;

export interface AssembleParams {
  /** Captured by the caller: `state.backend` is mutable, so a load mid-delivery must not swap what
   * these steps are reading frames from. */
  backend: SleapVideoBackend;
  /** Runs once after extraction, before the first file is handed over, where the upload route
   * refreshes its token, so a long encode cannot age it out mid-transfer, and makes sure it can read
   * the destination's own `dataset_description.json` files. */
  onReady?: () => Promise<void>;
  /** Reads whichever of the three `dataset_description.json` files (see lib/datasetDescription.ts)
   * already exist at the destination, so this delivery's `GeneratedBy` entry folds into them rather
   * than replacing whatever another pipeline already recorded there. Omitted for a saved bundle,
   * which has no archive to read one from: its three files are always written fresh. */
  existingDescriptions?: () => Promise<ExistingDatasetDescriptions>;
  /** The same for the participants table (see lib/participants.ts), told what this delivery has to
   * record in it. */
  existingParticipants?: (details: ParticipantDetails | null) => Promise<ExistingParticipants>;
  /** Reads the `.bidsignore` already at a path there (see lib/bidsIgnore.ts), or null; omitted likewise. */
  existingBidsIgnore?: (path: string) => Promise<string | null>;
  deliver: DeliverFile;
  onProgress: ExtractProgress;
  /** The running delivery's interrupt (see @brain-bbqs/utils): handed to every step, and read again
   * between them, so Stop lands within one file rather than at the end of the whole tree. */
  signal: AbortSignal;
}

export interface AssembledSelection {
  directories: DeliveryDirectories;
  createdAt: Date;
  /** What the delivery left as it found it although the visitor said otherwise, for the outcome line to
   * say: they are the one who can tell which is right. Always empty for a saved bundle, which has
   * nothing already there to disagree with. */
  warnings: string[];
}

/**
 * Returns the one thing the two delivery routes drive the assembly by. Called once at boot: the
 * extractions it re-uses between a save and an upload are held here, for the life of the page.
 */
export function createSelectionAssembler(els: ClipExtractorElements, host: SelectionAssemblerHost): SelectionAssembler {
  const { state } = host;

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
      lo: entities.inFrame,
      hi: entities.outFrame,
      fps: state.fps,
      width: state.width,
      height: state.height,
      blur,
      onProgress,
      signal,
    });
  }

  /** BEP047's own picture keys for whichever of a snippet or a still frame is being described: a
   * frame has no duration or frame rate to report, so it takes the shorter set (see
   * lib/provenance.ts). `detail` is whatever was read off the file itself. */
  function pictureTechnicalFields(kind: SelectionKind, frameCount: number, detail: TechnicalDetail) {
    return kind === "frame"
      ? imageTechnicalFields(state.width, state.height, detail)
      : videoTechnicalFields(state.fps, state.width, state.height, frameCount, detail);
  }

  /** An extracted file together with the digest it will be stored under, cached as a pair, since
   * whatever is worth not encoding twice is worth not hashing twice either. */
  interface ChecksummedMedia {
    media: ExtractedMedia;
    digest: BlobDigest;
  }

  // What makes a second delivery of a selection cheap: saving a bundle and then uploading it re-uses
  // the files the save produced rather than re-encoding an overlay frame by frame and re-hashing a
  // multi-gigabyte source. Each slot is keyed by everything its value was derived from, so a new
  // selection, video or `.slp` simply fails to match and the work is done again. What a file is called
  // is not part of its value: the subject may have been named in between, and the delivery's own stamp
  // always differs, so each delivery names its files afresh.
  const extractOnce = memoOne<ChecksummedMedia>();
  const overlayOnce = memoOne<ChecksummedMedia>();
  const sourceDigestOnce = memoOne<BlobDigest>();
  const annotationDigestOnce = memoOne<BlobDigest>();

  /** What an extraction was made from: which load of which video, which frames of it, and what was
   * blurred out of them. */
  function selectionKey(entities: AssetEntities): string {
    return `source-${host.sourceGeneration()}|${entities.mode}|${entities.inFrame}|${entities.outFrame}|blur-${host.blurGeneration()}`;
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
    // Drawing an overlay is the slowest thing this app does (every frame decoded, drawn and encoded)
    // so a second delivery of the same selection and the same pose re-uses the one already drawn.
    const { media, digest } = await overlayOnce(`${selectionKey(entities)}|pose-${host.poseGeneration()}`, async () => {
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
        blur,
        onProgress,
        signal,
      });
      return { media, digest: await checksumFor(media.blob, label, onProgress, signal) };
    });
    const path = behAssetPath(directory, overlayFileName(entities.beh, entities.mode));
    await deliver({ blob: media.blob, path, contentType: media.mime, label, digest });

    // Its own light BEP047 sidecar (see lib/provenance.ts's buildCompanionSidecar) rather than the
    // plain clip's full record: it is a rendering of that clip, not a second source of truth about it,
    // so `Sources` is enough to tie the two together.
    const technical = pictureTechnicalFields(entities.mode, entities.outFrame - entities.inFrame + 1, media.technical);
    const sidecar = buildCompanionSidecar({
      description: "The selection with the pose overlay drawn into the pixels.",
      technical,
      sources: [derivativesUri(mediaPath)],
      checksum: toFileDigest(digest),
    });
    const sidecarPath = behAssetPath(directory, sidecarFileName(entities.beh, entities.mode, "overlay"));
    await deliverJson(deliver, sidecarPath, "the pose overlay's sidecar", sidecar, onProgress, signal);
  }

  /** Checksums the source video, and hands it over when the toggle asks for it. The checksum is taken
   * either way: recording which video a clip came from is only useful if that video can be identified
   * again later, and `sourceDigestOnce` holds it for whatever asks next, so nothing is handed back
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
    const originalDigest = await sourceDigestOnce(`source-${host.sourceGeneration()}`, () =>
      checksumFor(original, label, onProgress, signal),
    );
    if (!els.uploadOriginal.checked) return;
    // Whether the source carries sound decides both what this copy is called and what its sidecar can
    // say about it. BEP047 names an audio-bearing recording `_audiovideo` where a silent one is
    // `_video`, and this copy is the only file a delivery writes that can be either: everything
    // extracted from it drops audio on the way out (see lib/ffmpeg.ts), so the derivative stays
    // `_video` whatever the source held. Read off the file itself rather than assumed from its
    // container or its name (see lib/audioFormat.ts); one that cannot be opened at all reads as silent.
    const audio = await audioFormatInfo(original);
    // BEP047 entity-shaped, like everything else this app writes, not the name it arrived with, but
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

    // The technical properties of the source itself, already read off its own container when it was
    // loaded (see main.ts's loadVideo), not re-derived here, so the raw file sitting in `sourcedata` carries the
    // same kind of sidecar a BEP047 media file does, without needing a probing library of its own.
    // Codec, its RFC 6381 string, pixel format and bit depth are only known when the streaming backend
    // itself named them; the sleap-io.js fallback backends never expose any of this to this app, so
    // nothing is claimed rather than guessed. A `?test&mock_video` preview is the one exception: its
    // synthesized clip is really VP8 (see lib/testInjection.ts's synthesizeVideoFile), an implementation
    // detail of the mock rather than anything worth previewing; the values below are h264's own typical
    // ones instead, which is what a real delivery's own source almost always reports, spelled the way
    // that source would be read back (mediabunny names H.264 `"avc"`).
    const sourceDetail: TechnicalDetail = host.sourceIsMock()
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
   * It travels without a sidecar of its own. Both formats are self-describing (a `.slp` and an `.nwb`
   * each carry their own skeleton, their own frame indices and their own provenance inside the file)
   * so a companion `.json` naming the format and pointing back at the video would only restate what
   * opening the file says better. The video and image assets this app produces still get theirs: those
   * are BEP047 media files, where the sidecar is where the technical keys are defined to live. */
  async function deliverAnnotationFile(
    deliver: DeliverFile,
    directory: string,
    beh: BehEntities,
    onProgress: ExtractProgress,
    signal: AbortSignal,
  ): Promise<void> {
    const poseFile = state.poseFile;
    if (!poseFile) return;
    const label = "the annotations";
    const digest = await annotationDigestOnce(`pose-${host.poseGeneration()}`, () => checksumFor(poseFile, label, onProgress, signal));
    if (!els.uploadOriginal.checked) return;
    const path = behAssetPath(directory, poseFileName(beh, poseFile.name));
    await deliver({ blob: poseFile, path, contentType: poseFile.type || "application/octet-stream", label, digest });
  }

  /** Writes a companion sidecar beside an already-delivered file: same base name, `.json` in place of
   * its extension. For the copy of the source video, which is not itself a BEP047 media file this app
   * produced; see lib/provenance.ts's buildCompanionSidecar. The pose file gets none, for the reason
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
   * every other file. Every JSON a delivery writes (the extract's own sidecar, the companions',
   * `participants.json` and the three `dataset_description.json` files) goes out through here, so all
   * of them are written with the same two-space indentation and the same content type. */
  async function deliverJson(
    deliver: DeliverFile,
    path: string,
    label: string,
    doc: unknown,
    onProgress: ExtractProgress,
    signal: AbortSignal,
  ): Promise<void> {
    await deliverText(deliver, path, label, JSON.stringify(doc, null, 2), "application/json", onProgress, signal);
  }

  /** Hands `text` to `deliver` as an asset at `path`, hashing it on the way like every other file. */
  async function deliverText(
    deliver: DeliverFile,
    path: string,
    label: string,
    text: string,
    contentType: string,
    onProgress: ExtractProgress,
    signal: AbortSignal,
  ): Promise<void> {
    const blob = new Blob([text], { type: contentType });
    await deliver({ blob, path, contentType, label, digest: await checksumFor(blob, label, onProgress, signal) });
  }

  /** Lists this delivery's subject in the dataset's participants table (see lib/participants.ts), once
   * there is something to say about it. A dataset that keeps such a table gets a row for a subject
   * nothing was said about as well, since it has to name every subject it holds files of. Hands back
   * what the table was left saying otherwise. */
  async function deliverParticipants(
    deliver: DeliverFile,
    participantId: string,
    details: ParticipantDetails | null,
    existing: ExistingParticipants,
    onProgress: ExtractProgress,
    signal: AbortSignal,
  ): Promise<string[]> {
    if (!details && existing.table === null) return [];
    const { table, columns, warnings } = mergedParticipants(existing, participantId, details);
    if (table !== null) {
      await deliverText(deliver, PARTICIPANTS_TABLE_PATH, "the participants table", table, "text/tab-separated-values", onProgress, signal);
    }
    if (columns) await deliverJson(deliver, PARTICIPANTS_COLUMNS_PATH, "the participants table's columns", columns, onProgress, signal);
    return warnings;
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

  /** Writes the files that make the destination a BIDS dataset: the `dataset_description.json` files and
   * the `.bidsignore` ones. Ahead of any media, so that a delivery stopped partway leaves a dataset the
   * next one can still go into (see `readDatasetLayout`). */
  async function deliverDatasetFiles(params: AssembleParams, deliver: DeliverFile, kind: SelectionKind): Promise<void> {
    const { onProgress, signal } = params;
    // Every `dataset_description.json` this delivery's tool identity belongs in: the dataset root's
    // own, the derivatives pipeline's, and sourcedata/rawbids's own (so that subtree validates as a
    // complete raw BIDS dataset by itself), folded in rather than overwritten (see
    // lib/datasetDescription.ts). One that is already there and has nothing to gain is left alone, so
    // the destination keeps its own copy rather than getting a rewritten one. A bundle has no archive
    // to read existing ones from, so it always writes them fresh; unpacked into a dataset that already has its own, a person reconciles them by
    // hand, same as any other file a bundle might collide with.
    throwIfInterrupted(signal);
    const existing = (await params.existingDescriptions?.()) ?? { root: null, derivatives: null, sourcedata: null };
    const sourceDataset = buildSourceDatasetEntry(host.apiRoot(), state.sourceArchive);
    // The host's signed-in identity, which is set whichever route is used: a visitor can be signed in
    // while using Export, and deserves the same credit in `Authors` there.
    const descriptions = mergedDatasetDescriptions(existing, buildGeneratedByEntry(), sourceDataset, kind, host.username());
    for (const [path, found, doc] of [
      [DATASET_DESCRIPTION_PATH, existing.root, descriptions.root],
      [DERIVATIVES_DESCRIPTION_PATH, existing.derivatives, descriptions.derivatives],
      [SOURCEDATA_DESCRIPTION_PATH, existing.sourcedata, descriptions.sourcedata],
    ] as const) {
      if (doc === found) continue;
      await deliverJson(deliver, path, path, doc, onProgress, signal);
    }
    for (const path of BIDSIGNORE_PATHS) {
      const text = mergedBidsIgnore((await params.existingBidsIgnore?.(path)) ?? null);
      if (text === null) continue;
      const blob = new Blob([text], { type: "text/plain" });
      await deliver({ blob, path, contentType: "text/plain", label: path, digest: await checksumFor(blob, path, onProgress, signal) });
    }
  }

  /**
   * Extracts the current selection and hands every file it produces to `deliver`, in the order they
   * are meant to land: the dataset-level files, the selection itself, its pose overlay and their
   * sidecars, the original content, then the participants table. Both routes come through here, which
   * is what makes a saved bundle hold exactly what an upload would have written, apart from a
   * dataset-level file the destination already has and that gains nothing.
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
    const entities = host.currentEntities(createdAt);
    const { mode: kind, inFrame: lo, outFrame: hi, beh } = entities;
    const subjectDetails = host.subjectDetails();
    // Copied, not referenced: every file this delivery writes has to be blurred the same way, and the
    // areas on screen are editable until the moment the controls are disabled.
    const blur = state.blurRegions.map((region) => ({ ...region }));
    // Re-used when this selection has already been extracted: saving a bundle and then uploading it
    // encodes nothing the second time round.
    const { media, digest: mediaDigest } = await extractOnce(selectionKey(entities), async () => {
      const media = await extractSelection(backend, entities, blur, onProgress, signal);
      return { media, digest: await checksumFor(media.blob, `the ${kind}`, onProgress, signal) };
    });
    await params.onReady?.();
    const directories = deliveryDirectories(beh);

    // Added to rather than replaced, so read first; and before anything goes out, so that a table that
    // cannot be read stops the delivery while there is still nothing to clean up. Written last, once
    // the folder it has a row for is there.
    throwIfInterrupted(signal);
    const participants = (await params.existingParticipants?.(subjectDetails)) ?? NO_PARTICIPANTS;

    await deliverDatasetFiles(params, deliver, kind);

    // Of the media, the extracted selection goes first: it is the point of the delivery, and the original, which
    // can be orders of magnitude larger, is a recommended companion, not a prerequisite for it.
    const mediaPath = behAssetPath(directories.derivatives, mediaFileName(beh, kind));
    await deliver({ blob: media.blob, path: mediaPath, contentType: media.mime, label: `the ${kind}`, digest: mediaDigest });

    await deliverOverlay(deliver, directories.derivatives, mediaPath, entities, backend, blur, onProgress, signal);
    await deliverOriginalVideo(deliver, directories.sourcedata, beh, onProgress, signal);
    await deliverAnnotationFile(deliver, directories.derivatives, beh, onProgress, signal);

    const provenanceInput: ProvenanceInput = { description: els.selectionDescription.value };

    // The sidecar the extracted clip/frame itself carries: the description typed for this delivery,
    // the file's checksums and BEP047's own technical keys (see lib/provenance.ts). Its `GeneratedBy`
    // entry goes into the `dataset_description.json` files instead (see `deliverDatasetFiles`).
    const technical = pictureTechnicalFields(kind, hi - lo + 1, media.technical);
    const sidecar = buildBehSidecar(provenanceInput, technical, toFileDigest(mediaDigest));
    const sidecarPath = behAssetPath(directories.derivatives, sidecarFileName(beh, kind));
    // The one file that is never re-used: it names this delivery's own instant, so it differs even
    // when everything it describes was carried over from the last one.
    await deliverJson(deliver, sidecarPath, "the sidecar record", sidecar, onProgress, signal);

    const warnings = await deliverParticipants(deliver, `sub-${beh.sub}`, subjectDetails, participants, onProgress, signal);

    return { directories, createdAt, warnings };
  }

  return { assembleSelection };
}
