// The `.bidsignore` files that keep a validator quiet about what this app writes that BIDS has no name
// for: the BEP047 suffixes, until a released BIDS holds them, and pose files, which no BIDS names.

import { DERIVATIVES_PIPELINE, SOURCEDATA_RAWBIDS } from "./bidsPath";

/** One in each of the two datasets this app writes such files into, since a validator reads only the one
 * at the root of the dataset it is given. The study root holds none of them directly. */
export const BIDSIGNORE_PATHS = [
  `derivatives/${DERIVATIVES_PIPELINE}/.bidsignore`,
  `sourcedata/${SOURCEDATA_RAWBIDS}/.bidsignore`,
] as const;

const PATTERNS = ["*_video.*", "*_audiovideo.*", "*_image.*", "*_pose.*"];

/** What a `.bidsignore` has to hold, keeping every line `existing` already has, or null when that lacks
 * nothing. */
export function mergedBidsIgnore(existing: string | null): string | null {
  const present = new Set((existing ?? "").split(/\r?\n/).map((line) => line.trim()));
  const missing = PATTERNS.filter((pattern) => !present.has(pattern));
  if (!missing.length) return null;
  const kept = existing && !existing.endsWith("\n") ? `${existing}\n` : (existing ?? "");
  return `${kept}${missing.join("\n")}\n`;
}
