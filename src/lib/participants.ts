// The participants table: BIDS's own list of who is in a dataset, one row per subject, with the sex and
// species the visitor gave for each. Like the three `dataset_description.json` files (see
// lib/datasetDescription.ts) it belongs to the dataset rather than to one delivery, so an upload folds
// its subject into the table that is already there: nobody else's row, column or value is touched.
//
// It sits with this app's own output, in `derivatives/clip-extractor/`, because that is the one BIDS
// dataset a delivery writes which always holds the subject it is about. The BIDS validator reports an
// error (PARTICIPANT_ID_MISMATCH) for a table beside no `sub-*` folder at all, which rules out the
// dataset root (the subjects sit inside its nested datasets, never beside its own files) and
// `sourcedata/rawbids/` (left empty whenever the original does not travel along). It reports the same
// error for a `sub-*` folder with no row, so the folders earlier deliveries left behind are listed too,
// with nothing claimed about them.

import { apiFetch, ApiError, nextPagePath, type ArchiveConfig } from "@brain-bbqs/ember-client";
import { DERIVATIVES_DIRECTORY, readExistingAsset } from "./datasetDescription";

/** The one place that says which dataset keeps the table; see above for why this one. */
const PARTICIPANTS_DIRECTORY = DERIVATIVES_DIRECTORY;

export const PARTICIPANTS_TABLE_PATH = `${PARTICIPANTS_DIRECTORY}/participants.tsv`;
export const PARTICIPANTS_COLUMNS_PATH = `${PARTICIPANTS_DIRECTORY}/participants.json`;

/** The sexes on offer, by the value the table holds: BIDS's own three, spelled the way its examples
 * do. tests/unit/elements.test.ts holds `#subjectSex`'s options to them. */
export const SEX_LEVELS = { F: "Female", M: "Male", O: "Other" } as const;
export type Sex = keyof typeof SEX_LEVELS;

/** What the visitor said about the subject of a delivery. Null is a field left blank. */
export interface ParticipantDetails {
  sex: Sex | null;
  species: string | null;
}

/** BIDS's own spelling of a value nobody gave. */
const NOT_GIVEN = "n/a";

/** What `participants.json` says about each column this app writes. */
const COLUMN_DESCRIPTIONS = {
  participant_id: { Description: "Unique identifier of the participant" },
  species: { Description: "Latin binomial name of the species, from the NCBI Taxonomy" },
  sex: { Description: "Phenotypical sex of the participant", Levels: SEX_LEVELS },
};

/** What an upload's destination already holds: the two files as they were read, null for one that is
 * not there, and every `sub-*` folder beside them. */
export interface ExistingParticipants {
  table: string | null;
  columns: Record<string, unknown> | null;
  subjects: string[];
}

/** What a delivery starts from when there is nothing to read, which is every export. */
export const NO_PARTICIPANTS: ExistingParticipants = { table: null, columns: null, subjects: [] };

/** Folder pages read before the listing gives up, at the page size below. */
const MAX_FOLDER_PAGES = 20;
const FOLDER_PAGE_SIZE = 1000;

interface FolderEntry {
  path: string;
  /** Null for a folder. */
  asset: unknown;
}

/** The `sub-*` folders that already sit beside the table. */
async function listSubjectFolders(cfg: ArchiveConfig): Promise<string[]> {
  const prefix = `${PARTICIPANTS_DIRECTORY}/`;
  const subjects: string[] = [];
  let url: string | null =
    `/dandisets/${cfg.dandisetId}/versions/draft/assets/paths/?path_prefix=${encodeURIComponent(prefix)}&page_size=${FOLDER_PAGE_SIZE}`;
  try {
    for (let pages = 0; url && pages < MAX_FOLDER_PAGES; pages++) {
      const page: { results?: FolderEntry[]; next?: string | null } = (await apiFetch(cfg, url)) ?? {};
      for (const { path, asset } of page.results ?? []) {
        if (!asset && path.startsWith(`${prefix}sub-`)) subjects.push(path.slice(prefix.length));
      }
      url = nextPagePath(cfg, page.next);
    }
  } catch (e) {
    // The archive's answer for a folder that does not exist, which is one with no subjects in it.
    if (e instanceof ApiError && e.status === 404) return [];
    throw e;
  }
  return subjects;
}

/** Reads what the destination dandiset already says about its participants. A failed read throws, for
 * the reason `readExistingDatasetDescriptions` gives: taking it for "nothing there yet" would replace a
 * whole table with one row.
 *
 * `details` is what this delivery has to record. With nothing to record and no table to keep complete
 * nothing will be written either, so nothing else is read: an upload with blank fields must not fail
 * over an answer it has no use for. */
export async function readExistingParticipants(cfg: ArchiveConfig, details: ParticipantDetails | null): Promise<ExistingParticipants> {
  const table = await readExistingAsset(cfg, PARTICIPANTS_TABLE_PATH).then((resp) => resp && resp.text());
  if (table === null && !details) return NO_PARTICIPANTS;
  const [columns, subjects] = await Promise.all([
    readExistingAsset(cfg, PARTICIPANTS_COLUMNS_PATH).then((resp) => resp && (resp.json() as Promise<Record<string, unknown>>)),
    listSubjectFolders(cfg),
  ]);
  return { table, columns, subjects };
}

function isNotGiven(cell: string): boolean {
  return ["", NOT_GIVEN].includes(cell.trim().toLowerCase());
}

/** Whether two values of `column` say the same thing. BIDS takes each sex under several spellings
 * (`F`, `f`, `Female`…), all told apart by their first letter, and a species in any case. */
function saysTheSame(column: string, a: string, b: string): boolean {
  const [x, y] = [a, b].map((value) => value.trim().toLowerCase());
  return column === "sex" ? x.charAt(0) === y.charAt(0) : x === y;
}

/** The lines of a table as cells, whatever line ending it uses and with or without the byte-order mark
 * a spreadsheet puts in front. A line cut short of its last cells gets them back, spelled out. */
function parseTable(text: string): { header: string[]; rows: string[][] } {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const [header = [], ...rows] = lines.filter((line) => line !== "").map((line) => line.split("\t"));
  for (const row of rows) while (row.length < header.length) row.push(NOT_GIVEN);
  return { header, rows };
}

export interface MergedParticipants {
  /** The new `participants.tsv`; null when the one already there needs no change. */
  table: string | null;
  /** The new `participants.json`, on the same terms. */
  columns: Record<string, unknown> | null;
  /** What was left as it was found although this delivery says otherwise. */
  warnings: string[];
}

/** Folds one delivery's subject into the participants files. `details` is what the visitor said about
 * it, null for nothing. Only blanks are ever filled in: a value already on record was put there by
 * somebody looking at the whole dataset, so one that disagrees is reported rather than replaced. */
export function mergedParticipants(
  existing: ExistingParticipants,
  participantId: string,
  details: ParticipantDetails | null,
): MergedParticipants {
  const { header, rows } = existing.table === null ? { header: Object.keys(COLUMN_DESCRIPTIONS), rows: [] } : parseTable(existing.table);
  const findColumn = (name: string): number => header.findIndex((cell) => cell.trim() === name);
  const idColumn = findColumn("participant_id");
  if (idColumn === -1 || rows.some((row) => row.length > header.length)) {
    const warning = `${PARTICIPANTS_TABLE_PATH} is not laid out as a participants table, so it was left alone and ${participantId} was not added.`;
    return { table: null, columns: null, warnings: [warning] };
  }

  const warnings: string[] = [];
  let changed = existing.table === null;
  const ensureColumn = (name: string): number => {
    const found = findColumn(name);
    if (found !== -1) return found;
    for (const row of rows) row.push(NOT_GIVEN);
    return header.push(name) - 1;
  };
  const findRow = (id: string): string[] | undefined => rows.find((row) => row[idColumn].trim() === id);

  for (const id of new Set([...existing.subjects, participantId])) {
    if (findRow(id)) continue;
    // Written even with nothing to say in it: BIDS reads a table with no species column as one of
    // people.
    ensureColumn("species");
    ensureColumn("sex");
    rows.push(header.map((_, i) => (i === idColumn ? id : NOT_GIVEN)));
    changed = true;
  }

  const row = findRow(participantId)!;
  for (const [column, value] of [
    // A cell cannot hold the characters that separate one from the next.
    ["species", (details?.species ?? "").replace(/[\t\r\n]+/g, " ").trim()],
    ["sex", details?.sex ?? ""],
  ] as const) {
    if (isNotGiven(value)) continue;
    const at = ensureColumn(column);
    if (isNotGiven(row[at])) {
      row[at] = value;
      changed = true;
    } else if (!saysTheSame(column, row[at], value)) {
      warnings.push(`${PARTICIPANTS_TABLE_PATH} already records another ${column} for ${participantId}; the recorded one was kept.`);
    }
  }

  const described = existing.columns ?? {};
  const undescribed = Object.entries(COLUMN_DESCRIPTIONS).filter(([name]) => findColumn(name) !== -1 && !(name in described));
  return {
    table: changed ? [header, ...rows].map((cells) => `${cells.join("\t")}\n`).join("") : null,
    columns: undescribed.length ? { ...described, ...Object.fromEntries(undescribed) } : null,
    warnings,
  };
}
