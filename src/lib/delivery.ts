import { derivativesDirectory, sourcedataDirectory, type BehEntities } from "./bidsPath";

// Where an extracted selection goes: saved to the visitor's own computer, or uploaded into the
// EMBER dandiset picked in the bottom card. These are also the `data-deliver` values of
// `#deliverSeg`'s buttons and the stored setting; tests/unit/elements.test.ts holds the list and the
// markup together.
export const DELIVERY_MODES = ["download", "upload"] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

/** What a single delivery carries, a trimmed range or one still frame, with what follows from each:
 * the BEP047 suffix and extension of the file it becomes (see lib/bidsPath.ts), and the word a
 * dataset named after it opens with (see lib/generatedBy.ts). One row per kind, so a new kind is one
 * row here and nothing that reads the table compiles until it has all three. */
export const SELECTION_KINDS = {
  snippet: { suffix: "video", ext: "mp4", label: "Snippet" },
  frame: { suffix: "image", ext: "png", label: "Frame" },
} as const;

export type SelectionKind = keyof typeof SELECTION_KINDS;

/** The kind each position of the player's selector stands for (lib/types.ts's `SelectorMode`). The
 * player calls a range "video", which is the one name the two do not share. Keyed by the selector's
 * own values rather than importing its type, which would have this module and lib/types.ts import
 * each other; a position without a row here does not compile where `selectionKind` is called. */
const KIND_OF_SELECTOR = { video: "snippet", frame: "frame" } as const satisfies Record<string, SelectionKind>;

export function selectionKind(mode: keyof typeof KIND_OF_SELECTOR): SelectionKind {
  return KIND_OF_SELECTOR[mode];
}

/**
 * The two directories one delivery writes into, per BEP047 (see lib/bidsPath.ts): the app's own
 * output as a `derivatives/clip-extractor/` entry, and — when the source travels along too — the
 * original it was cut from as `sourcedata/`. A saved bundle holds the exact same two directories,
 * one level inside the `.tar.gz`, so unpacking it reproduces the very tree an upload would have
 * written into the dandiset.
 */
export interface DeliveryDirectories {
  derivatives: string;
  sourcedata: string;
}

export function deliveryDirectories(entities: BehEntities): DeliveryDirectories {
  return { derivatives: derivativesDirectory(entities), sourcedata: sourcedataDirectory(entities) };
}

/** A deep link into the archive's file browser, opened straight at an upload's own directory rather
 * than the dandiset's landing page. Mirrors the route the archive web app itself uses:
 * `/dandiset/<id>/<version>/files?location=<path>` (dandi/dandi-archive web/src/router). */
export function fileBrowserUrl(web: string, dandisetId: string, directory: string): string {
  return `${web}/dandiset/${dandisetId}/draft/files?location=${encodeURIComponent(directory)}`;
}

/** Upload is the default whenever it is actually usable — signed in with at least one incoming
 * dataset to upload to; otherwise there is nothing to upload to and Download leads instead. */
export function defaultDeliveryMode(availableDatasets: number): DeliveryMode {
  return availableDatasets > 0 ? "upload" : "download";
}
