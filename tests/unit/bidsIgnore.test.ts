import { describe, expect, it } from "vitest";
import { BIDSIGNORE_PATHS, mergedBidsIgnore } from "../../src/lib/bidsIgnore";

const FRESH = "*_video.*\n*_audiovideo.*\n*_image.*\n*_pose.*\n";

describe("BIDSIGNORE_PATHS", () => {
  it("puts one in each dataset this app writes media into", () => {
    expect(BIDSIGNORE_PATHS).toEqual(["derivatives/clip-extractor/.bidsignore", "sourcedata/rawbids/.bidsignore"]);
  });
});

describe("mergedBidsIgnore", () => {
  it("names every kind of file BIDS does not, where there is none yet", () => {
    expect(mergedBidsIgnore(null)).toBe(FRESH);
  });

  it("keeps what a file already ignores, and adds only what it lacks", () => {
    expect(mergedBidsIgnore("# ours\nextra/\n*_video.*")).toBe("# ours\nextra/\n*_video.*\n*_audiovideo.*\n*_image.*\n*_pose.*\n");
  });

  it("has nothing to write once the file lacks nothing, whatever its line endings", () => {
    expect(mergedBidsIgnore(FRESH)).toBe(null);
    expect(mergedBidsIgnore(FRESH.replace(/\n/g, "\r\n"))).toBe(null);
  });
});
