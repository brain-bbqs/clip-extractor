// Reading and writing the three `dataset_description.json` files one delivery touches: the dataset
// root's own (BIDS's modality-agnostic file, `DatasetType: "raw"`), `derivatives/clip-extractor/`'s
// (BIDS derivatives requires every pipeline to have one), and `sourcedata/rawbids/`'s (its own
// `DatasetType: "raw"`, so that subtree validates independently; see lib/bidsPath.ts). All three
// are fixed, dataset-level files rather than per-delivery ones: unlike everything else this app
// writes, a second delivery does not get a second copy of any of them; it folds its own
// `GeneratedBy` entry (BEP028) into whichever is already there, crediting the signed-in archive
// account as an `Author` too, when there is one, and cross-linking the root and the derivatives file
// to each other via `DatasetLinks`. It only ever adds: nothing a file already says is changed, and one
// that already says all of this is not written again.

import { apiFetch, type ArchiveConfig } from "@brain-bbqs/ember-client";
import { findExistingAsset } from "./upload";
import { DERIVATIVES_PIPELINE, SOURCEDATA_RAWBIDS } from "./bidsPath";
import type { SelectionKind } from "./delivery";
import {
  freshDerivativesDescription,
  freshRootDescription,
  freshSourcedataDescription,
  isJsonObject,
  mergeAuthor,
  mergeDatasetLinks,
  mergeGeneratedBy,
  mergeSourceDataset,
  type DatasetDescription,
  type GeneratedByEntry,
  type SourceDatasetEntry,
} from "./generatedBy";

export const DATASET_DESCRIPTION_PATH = "dataset_description.json";
export const DERIVATIVES_DESCRIPTION_PATH = `derivatives/${DERIVATIVES_PIPELINE}/dataset_description.json`;
export const SOURCEDATA_DESCRIPTION_PATH = `sourcedata/${SOURCEDATA_RAWBIDS}/dataset_description.json`;

// The three `DatasetLinks` aliases `mergedDatasetDescriptions` below writes: the study root's own
// `clip` and `source`, naming the derivatives pipeline's directory and sourcedata/rawbids/ directly
// (no `../../` needed: both sit right under the root), and the derivatives file's own `raw`, naming
// its way back to sourcedata/rawbids/ relative from two levels down (`derivatives/clip-extractor/`),
// the same way any other BIDS-relative path in this app is written.
export const DERIVATIVES_DIRECTORY = `derivatives/${DERIVATIVES_PIPELINE}`;
const SOURCEDATA_DIRECTORY = `sourcedata/${SOURCEDATA_RAWBIDS}`;
const SOURCEDATA_DIRECTORY_FROM_DERIVATIVES = `../../${SOURCEDATA_DIRECTORY}`;

/** The three `dataset_description.json` files, wherever a delivery finds them: null for any that is
 * not registered in the dandiset yet. */
export interface ExistingDatasetDescriptions {
  root: DatasetDescription | null;
  derivatives: DatasetDescription | null;
  sourcedata: DatasetDescription | null;
}

/** The text of the file at `path` in the destination dandiset, or null when there is none. */
export async function readExistingText(cfg: ArchiveConfig, path: string): Promise<string | null> {
  const asset = await findExistingAsset(cfg, path);
  if (!asset) return null;
  // The asset's own bytes, not its metadata: `findExistingAsset` only confirms the path is taken.
  const resp = await fetch(`${cfg.api}/assets/${asset.asset_id}/download/`, {
    headers: cfg.accessToken ? { Authorization: `Bearer ${cfg.accessToken}` } : {},
  });
  if (!resp.ok) throw new Error(`Could not read the existing ${path} (HTTP ${resp.status}).`);
  try {
    // Decoded strictly rather than with `resp.text()`, which swaps every byte that is not UTF-8 for
    // U+FFFD without a word: the merged file would then go back up with an accented name destroyed.
    return new TextDecoder("utf-8", { fatal: true }).decode(await resp.arrayBuffer());
  } catch (e) {
    throw new Error(`Could not read the existing ${path}: it is not valid UTF-8.`, { cause: e });
  }
}

async function readDatasetDescription(cfg: ArchiveConfig, path: string): Promise<DatasetDescription | null> {
  const text = await readExistingText(cfg, path);
  if (text === null) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (e) {
    throw new Error(`Could not read the existing ${path}: it is not valid JSON.`, { cause: e });
  }
  if (!isJsonObject(doc)) throw new Error(`Could not read the existing ${path}: it does not hold a JSON object.`);
  return doc as DatasetDescription;
}

/** How a dandiset is laid out, as far as adding BIDS files to it goes. */
export type DatasetLayout = "bids" | "empty" | "other";

/** Whether a dandiset is a BIDS dataset, which is what a `dataset_description.json` naming a
 * `BIDSVersion` at its root says, or still empty. Anything else is laid out some other way, and the
 * files this app writes would leave it half one and half the other. */
export async function readDatasetLayout(cfg: ArchiveConfig): Promise<DatasetLayout> {
  const description: Partial<DatasetDescription> | null = await readDatasetDescription(cfg, DATASET_DESCRIPTION_PATH);
  if (typeof description?.BIDSVersion === "string") return "bids";
  if (description) return "other";
  const page = await apiFetch<{ results?: unknown[] }>(
    cfg,
    `/dandisets/${cfg.dandisetId}/versions/draft/assets/?metadata=false&page_size=1`,
  );
  return page?.results?.length ? "other" : "empty";
}

/** Reads whichever of the three files the destination dandiset already holds. Left to genuinely fail
 * on a network or parse error, rather than treating that the same as "not registered yet": folding
 * this delivery's entry into a *wrongly assumed empty* file would silently erase whatever another
 * pipeline had already recorded there. */
export async function readExistingDatasetDescriptions(cfg: ArchiveConfig): Promise<ExistingDatasetDescriptions> {
  const [root, derivatives, sourcedata] = await Promise.all([
    readDatasetDescription(cfg, DATASET_DESCRIPTION_PATH),
    readDatasetDescription(cfg, DERIVATIVES_DESCRIPTION_PATH),
    readDatasetDescription(cfg, SOURCEDATA_DESCRIPTION_PATH),
  ]);
  return { root, derivatives, sourcedata };
}

/** Folds this delivery's `GeneratedBy` entry into all three files, creating any one fresh only when
 * `existing` says nothing is registered there yet, named after `mode` alone, and carrying no
 * timestamp, so the name the first delivery leaves behind still fits everything added to the same
 * dataset afterwards (see lib/generatedBy.ts's `studyName`). `sourceDataset` folds into the
 * derivatives file's own `SourceDatasets` (see `mergeSourceDataset`) when this delivery's video has a
 * real `URL` to name: one entry per distinct such video this tool version has ever run against,
 * accumulated across deliveries rather than fixed at whichever delivery created the file; null (a
 * locally dropped file) leaves `SourceDatasets` untouched. `username` credits the signed-in archive
 * account on all three too (see `mergeAuthor`); null for a local Export or an anonymous upload, which
 * leaves `Authors` as it was found rather than inventing an entry. All three also get their own
 * `DatasetLinks` aliases (see `mergeDatasetLinks`):
 * `clip` and `source` on the root, naming the derivatives directory and sourcedata/rawbids/ directly,
 * and `raw` on the derivatives file, naming its way back to sourcedata/rawbids/, so any of the three
 * can be followed from either of the others without spelling its path out, unless a file's own
 * `DatasetLinks` already says something else, which is then kept.
 *
 * A file that already holds everything this delivery would add comes back as the very object
 * `existing` holds, so comparing the two by identity says whether there is anything to write. */
export function mergedDatasetDescriptions(
  existing: ExistingDatasetDescriptions,
  entry: GeneratedByEntry,
  sourceDataset: SourceDatasetEntry | null,
  mode: SelectionKind,
  username: string | null,
): { root: DatasetDescription; derivatives: DatasetDescription; sourcedata: DatasetDescription } {
  return {
    root: mergeDatasetLinks(
      mergeDatasetLinks(
        mergeAuthor(mergeGeneratedBy(existing.root, entry, freshRootDescription(mode)), username),
        "clip",
        DERIVATIVES_DIRECTORY,
      ),
      "source",
      SOURCEDATA_DIRECTORY,
    ),
    derivatives: mergeSourceDataset(
      mergeDatasetLinks(
        mergeAuthor(mergeGeneratedBy(existing.derivatives, entry, freshDerivativesDescription(mode)), username),
        "raw",
        SOURCEDATA_DIRECTORY_FROM_DERIVATIVES,
      ),
      sourceDataset,
    ),
    sourcedata: mergeAuthor(mergeGeneratedBy(existing.sourcedata, entry, freshSourcedataDescription(mode)), username),
  };
}
