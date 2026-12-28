import { apiFetch, type ArchiveConfig } from "@brain-bbqs/ember-client";

// The species the archive's datasets use, offered beside the ones index.html lists as a fallback. The
// archive's own dataset search is what this listing is for, and it is not part of its documented API,
// so nothing may depend on it answering: it only ever saves somebody some typing.

/** A species as the archive writes one: the Latin name, which is what gets recorded, and an everyday
 * one where it has it. */
export interface Species {
  latin: string;
  common: string;
}

/** What the archive calls a species nobody identified. */
const UNIDENTIFIED = "unidentified";

/** Reads `Mus musculus - House mouse`, or just `Mus musculus`; null for an entry that names no species. */
function parseSpecies(entry: unknown): Species | null {
  if (typeof entry !== "string") return null;
  const [latin, ...common] = entry.split(" - ").map((part) => part.trim());
  if (!latin || latin.toLowerCase() === UNIDENTIFIED) return null;
  return { latin, common: common.join(" - ") };
}

/** Every species in the datasets the account can see, or in the public ones without a sign-in. Listed
 * once each, by the entry that has an everyday name where one does. */
export async function listArchiveSpecies(cfg: ArchiveConfig): Promise<Species[]> {
  const body = await apiFetch<{ results?: unknown }>(cfg, "/search/species/");
  const byName = new Map<string, Species>();
  for (const entry of Array.isArray(body?.results) ? body.results : []) {
    const species = parseSpecies(entry);
    if (species && !byName.get(species.latin.toLowerCase())?.common) byName.set(species.latin.toLowerCase(), species);
  }
  return [...byName.values()];
}
