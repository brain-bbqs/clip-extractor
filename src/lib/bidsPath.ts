// The BEP047 layout this app writes into: an extracted behavioral recording lands under
// sub-<label>/[ses-<label>/]beh/, once as a derivative (derivatives/clip-extractor/) and, when the
// source travels along too, once more under sourcedata/rawbids/; see
// https://github.com/bids-standard/bids-specification/pull/2231 ("BEP047: Audio/video recordings
// for behavioral experiments") for the entity vocabulary (`sub`, `ses`, `recording`, and the
// `_audio`/`_video`/`_audiovideo`/`_image` suffixes) this module builds names out of.
//
// `sourcedata/` itself is not validated against BIDS naming at all (the spec explicitly leaves it
// free-form) but `rawbids/` underneath it is deliberately built as a complete, independently valid
// `DatasetType: "raw"` BIDS dataset of its own (its own `dataset_description.json`, entity-named
// files throughout), so that running a validator directly on `sourcedata/rawbids/`, not just on the
// dandiset as a whole, passes. That is the point of the name: the *raw*, *BIDS*-shaped copy of what
// this app read the selection out of, sitting in the place `sourcedata/` is for.
//
// BEP047 has no entity for "which delivery is this", so every file of a delivery's derivatives shares a
// `recording-<label>` made of the delivery's own instant: an entity the BEP does allow there, where a
// folder per delivery, or entities of this app's own, would not be valid. The files sit directly in
// `beh/`, where the shared label is what lists one delivery's files together.
//
// The `sourcedata` copy carries no such label. A known subject (named by the source video's own
// path or, failing that, by the visitor) makes it the one true copy of that recording, which
// re-delivering is expected to overwrite, not duplicate; and `sub-unknown` says nothing that would tell
// two locally dropped files apart either.
//
// A saved bundle's own filename carries none of this: no subject, no stamp, nothing BIDS defines.
// It is a download rather than a file inside the tree it holds, and stops existing the moment it is
// unpacked, so it is named for the dandiset it belongs to instead (see lib/extract.ts's
// `bundleFileName`).
//
// The pose-overlay rendering is told apart from the plain clip by `acq-overlay`. BIDS derivatives have
// `desc-<label>` for that, but not on a BEP047 suffix.

import { foldDiacritics, sanitizeSegment, type SanitizeSegmentOptions } from "@brain-bbqs/utils";

/** Whitespace becomes `+`, keeping word boundaries legible in a name that cannot hold spaces, and
 * `+` itself survives because this app generates it, in the `range-<in>+<out>` entity of an
 * extracted snippet's name (see lib/extract.ts); replacing it would corrupt that entity. */
const SEGMENT_OPTIONS: SanitizeSegmentOptions = { whitespaceAs: "+", extraAllowed: "+" };

/** Every asset this app writes into a dandiset's derivatives sits under this pipeline name. */
export const DERIVATIVES_PIPELINE = "clip-extractor";

/** A BIDS entity *label* is `[0-9a-zA-Z]+`: no punctuation at all, unlike an ordinary path
 * segment (see `sanitizeSegment` with SEGMENT_OPTIONS, which keeps `._+-`). Accents fold to their base
 * letter first, so "café" reads as "cafe" rather than losing the character outright. */
export function bidsLabel(value: string, fallback: string): string {
  const collapsed = foldDiacritics(value).replace(/[^A-Za-z0-9]+/g, "");
  return collapsed || fallback;
}

export interface BehEntities {
  sub: string;
  ses: string | null;
  /** This delivery's own instant, digits only: what tells its files from another delivery's. */
  recording: string;
}

/** Parses `sub-<label>[/ses-<label>]` off the front of an archive-relative path, e.g. `sub-1/mice.mp4`
 * or `sub-01/ses-02/beh/whatever.mp4`. Both fields are null when the path does not start that way:
 * a locally dropped file or an arbitrary streamed URL, neither of which the archive has a path for. */
export function parseSourceSubjectSession(sourcePath: string | null): { sub: string | null; ses: string | null } {
  if (!sourcePath) return { sub: null, ses: null };
  const segments = sourcePath.split("/");
  const subMatch = /^sub-([A-Za-z0-9]+)$/.exec(segments[0] ?? "");
  if (!subMatch) return { sub: null, ses: null };
  const sesMatch = /^ses-([A-Za-z0-9]+)$/.exec(segments[1] ?? "");
  return { sub: subMatch[1], ses: sesMatch ? sesMatch[1] : null };
}

/** A compact, sortable `recording-<label>` value: this delivery's own instant, digits only (no `-`,
 * `:`, `.` or `Z`, none of which a BIDS label may hold). What is left is the UTC instant to the
 * millisecond; no sidecar repeats it. */
export function recordingLabel(now: Date): string {
  return now.toISOString().replace(/[^0-9]/g, "");
}

/** The label of the subject nobody named. */
const UNKNOWN_SUBJECT = "unknown";

/** The `sub-` label a subject ID typed by hand comes down to, or null when it names nobody: nothing
 * legal is left of it, or it says `unknown`, which is how the files of an unnamed subject are already
 * called. The prefix is optional in what is typed, since the names it ends up in carry it. */
export function typedSubjectLabel(typed: string): string | null {
  const label = bidsLabel(typed.trim().replace(/^sub-/i, ""), UNKNOWN_SUBJECT);
  return label.toLowerCase() === UNKNOWN_SUBJECT ? null : label;
}

/** The subject/session/delivery entities every file of one delivery shares, derived from wherever
 * the source video's own path names a subject, then from the subject ID the visitor typed, falling
 * back to `sub-unknown` so the tree this app writes is always well-formed even for a video dropped
 * straight from disk. The path always wins: it says which subject the archive itself holds the
 * recording under. */
export function behEntities(now: Date, sourcePath: string | null, typedSubject = ""): BehEntities {
  const parsed = parseSourceSubjectSession(sourcePath);
  const sub = parsed.sub ?? typedSubjectLabel(typedSubject);
  return {
    sub: sub ?? UNKNOWN_SUBJECT,
    ses: parsed.ses ? bidsLabel(parsed.ses, "") || null : null,
    recording: recordingLabel(now),
  };
}

function subjectSessionSegments(e: BehEntities): string[] {
  return e.ses ? [`sub-${e.sub}`, `ses-${e.ses}`] : [`sub-${e.sub}`];
}

/** Every asset this app writes into `sourcedata/` sits under this raw-BIDS-copy pipeline name. */
export const SOURCEDATA_RAWBIDS = "rawbids";

/** Where the original source content sits, mirroring the dataset's own subject/session layout:
 * `sourcedata/rawbids/sub-<label>/[ses-<label>/]beh`. */
export function sourcedataDirectory(e: BehEntities): string {
  return ["sourcedata", SOURCEDATA_RAWBIDS, ...subjectSessionSegments(e), "beh"].join("/");
}

/** The original source video's own name under `sourcedata/rawbids/`, BEP047 entity-shaped like
 * everything else this app writes, but with no disambiguating entity at all: re-delivering the same
 * subject/session's source is expected to overwrite this copy, not duplicate it (see this module's
 * own header comment), and that holds for the `sub-unknown` fallback too, not just a known
 * subject/session: nothing else identifies one locally dropped file from another either, so this is
 * not a case `sourcedata` tries to disambiguate at all. Keeps the original file's own extension:
 * the bytes are the recording's own, and BEP047 not listing a `.mov` among its containers does not make
 * them another file (see lib/bidsIgnore.ts).
 *
 * `hasAudio` picks the suffix: BEP047 distinguishes a silent recording (`_video`) from one carrying
 * sound (`_audiovideo`), and the source copy is the only file this app writes that can be either,
 * since everything it produces itself drops audio on the way out (see lib/ffmpeg.ts). Read off the
 * file rather than assumed; see lib/audioFormat.ts. */
export function sourcedataOriginalFilename(e: BehEntities, originalName: string, hasAudio: boolean): string {
  const dot = originalName.lastIndexOf(".");
  const ext = dot > 0 ? originalName.slice(dot + 1).toLowerCase() : "mp4";
  return `${subjectSessionSegments(e).join("_")}_${hasAudio ? "audiovideo" : "video"}.${ext}`;
}

/** Where this app's own output sits: `derivatives/clip-extractor/sub-<label>/[ses-<label>/]beh`, which
 * every delivery for the subject shares. */
export function derivativesDirectory(e: BehEntities): string {
  return ["derivatives", DERIVATIVES_PIPELINE, ...subjectSessionSegments(e), "beh"].join("/");
}

export interface BehFilenameParts {
  /** Which rendering of the same selection this is: `overlay` for the pose-drawn one; omitted for the
   * plain extracted clip, which is the delivery's primary output. */
  acq?: string;
  /** What the file holds: BEP047's `video`/`audio`/`audiovideo`/`image`, or `pose` for a pose file,
   * which BEP047 has no suffix for (see lib/bidsIgnore.ts). */
  suffix: string;
  ext: string;
}

/** `sub-<label>[_ses-<label>][_acq-<label>]_recording-<label>_<suffix>.<ext>`, the entities in the order
 * BIDS puts them in. */
export function behFilename(e: BehEntities, parts: BehFilenameParts): string {
  const bits = subjectSessionSegments(e);
  if (parts.acq) bits.push(`acq-${parts.acq}`);
  bits.push(`recording-${e.recording}`, parts.suffix);
  return `${bits.join("_")}.${parts.ext}`;
}

/** The JSON sidecar for a BEP047 media file: same name, `.json` in place of the media extension. */
export function behSidecarName(e: BehEntities, parts: Omit<BehFilenameParts, "ext">): string {
  return behFilename(e, { ...parts, ext: "json" });
}

/** Joins a directory and an already-legal filename into an asset path, sanitizing only the
 * directory segments: the filenames above are built from BIDS labels already, so nothing in them
 * needs to change. */
export function behAssetPath(directory: string, filename: string): string {
  return directory
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== "." && s !== "..")
    .map((s) => sanitizeSegment(s, "_", SEGMENT_OPTIONS))
    .concat(filename)
    .join("/");
}

/** The BIDS URI of a file in `derivatives/clip-extractor/`, for a sidecar beside it to name it by. That is
 * a dataset of its own, so a path from the study root would not resolve inside it. */
export function derivativesUri(path: string): string {
  return `bids::${path.slice(`derivatives/${DERIVATIVES_PIPELINE}/`.length)}`;
}
