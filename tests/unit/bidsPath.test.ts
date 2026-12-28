import { describe, expect, it } from "vitest";
import {
  bidsLabel,
  behAssetPath,
  behEntities,
  behFilename,
  behSidecarName,
  derivativesDirectory,
  derivativesUri,
  parseSourceSubjectSession,
  recordingLabel,
  sourcedataDirectory,
  sourcedataOriginalFilename,
  typedSubjectLabel,
  type BehEntities,
} from "../../src/lib/bidsPath";

describe("bidsLabel", () => {
  it("keeps an already-legal label untouched", () => {
    expect(bidsLabel("mice1", "x")).toBe("mice1");
  });

  it("strips everything but letters and digits", () => {
    expect(bidsLabel("mo-use_1", "x")).toBe("mouse1");
  });

  it("folds an accent into its base letter instead of dropping it entirely", () => {
    expect(bidsLabel("naïve", "x")).toBe("naive");
  });

  it("falls back when nothing legal is left", () => {
    expect(bidsLabel("___", "fallback")).toBe("fallback");
  });
});

describe("parseSourceSubjectSession", () => {
  it("reads the subject off the front of an archive path", () => {
    expect(parseSourceSubjectSession("sub-1/mice.mp4")).toEqual({ sub: "1", ses: null });
  });

  it("reads a session too, when there is one", () => {
    expect(parseSourceSubjectSession("sub-01/ses-02/beh/whatever.mp4")).toEqual({ sub: "01", ses: "02" });
  });

  it("returns both null for a path that does not start with sub-", () => {
    expect(parseSourceSubjectSession("mice.mp4")).toEqual({ sub: null, ses: null });
  });

  it("returns both null for no path at all (a local drop or an arbitrary URL)", () => {
    expect(parseSourceSubjectSession(null)).toEqual({ sub: null, ses: null });
  });

  it("does not read a second path segment as a session unless it is one", () => {
    expect(parseSourceSubjectSession("sub-1/mice.mp4/extra")).toEqual({ sub: "1", ses: null });
  });
});

describe("recordingLabel", () => {
  it("is digits only, from the instant given", () => {
    expect(recordingLabel(new Date("2026-08-10T01:23:56.482Z"))).toBe("20260810012356482");
  });

  it("gives two different instants two different recording labels", () => {
    expect(recordingLabel(new Date("2026-08-10T01:23:56.000Z"))).not.toBe(recordingLabel(new Date("2026-08-10T01:23:57.000Z")));
  });
});

describe("typedSubjectLabel", () => {
  it.each([
    ["M01", "M01"],
    ["sub-M01", "M01"],
    ["Sub-M01", "M01"],
    ["  mouse 1 ", "mouse1"],
    ["mo-use_1", "mouse1"],
    ["Zoë", "Zoe"],
  ])("reduces %j to %j", (typed, label) => {
    expect(typedSubjectLabel(typed)).toBe(label);
  });

  // `unknown` is what the files of a subject nobody named are called, so typing it names nobody.
  it.each(["", "   ", "sub-", "---", "sub-_", "unknown", "sub-Unknown"])("takes %j for no subject at all", (typed) => {
    expect(typedSubjectLabel(typed)).toBeNull();
  });
});

describe("behEntities", () => {
  it("takes sub/ses from the source path when it names one", () => {
    const e = behEntities(new Date("2026-08-10T01:23:56.482Z"), "sub-01/ses-02/beh/whatever.mp4");
    expect(e).toEqual({
      sub: "01",
      ses: "02",
      recording: "20260810012356482",
    });
  });

  it("falls back to sub-unknown, with no session, for a path that names neither", () => {
    expect(behEntities(new Date("2026-08-10T01:23:56.482Z"), null)).toEqual({
      sub: "unknown",
      ses: null,
      recording: "20260810012356482",
    });
  });

  it("takes a typed subject for a path that names none, and files everything under it", () => {
    const e = behEntities(new Date("2026-08-10T01:23:56.482Z"), null, "sub-mouse 1");
    expect(e).toMatchObject({ sub: "mouse1", ses: null });
    expect(derivativesDirectory(e)).toBe("derivatives/clip-extractor/sub-mouse1/beh");
    expect(sourcedataDirectory(e)).toBe("sourcedata/rawbids/sub-mouse1/beh");
    expect(behEntities(new Date(), "videos/mice.mp4", "M02")).toMatchObject({ sub: "M02" });
  });

  it("keeps the path's own subject over a typed one", () => {
    expect(behEntities(new Date(), "sub-01/ses-02/beh/whatever.mp4", "M02")).toMatchObject({ sub: "01", ses: "02" });
  });

  it("falls back to sub-unknown for a typed value that names nobody", () => {
    expect(behEntities(new Date(), null, "---")).toMatchObject({ sub: "unknown" });
  });
});

const unknownBeh: BehEntities = {
  sub: "unknown",
  ses: null,
  recording: "20260810012356482",
};
const knownBeh: BehEntities = { sub: "1", ses: null, recording: "20260810012356482" };
const knownBehWithSession: BehEntities = { ...knownBeh, ses: "2" };

describe("sourcedataDirectory / derivativesDirectory", () => {
  it("mirror sub/ses under their own root: sourcedata under its rawbids subtree", () => {
    expect(sourcedataDirectory(knownBeh)).toBe("sourcedata/rawbids/sub-1/beh");
    expect(derivativesDirectory(knownBeh)).toBe("derivatives/clip-extractor/sub-1/beh");
  });

  it("include the session entity when there is one", () => {
    expect(sourcedataDirectory(knownBehWithSession)).toBe("sourcedata/rawbids/sub-1/ses-2/beh");
    expect(derivativesDirectory(knownBehWithSession)).toBe("derivatives/clip-extractor/sub-1/ses-2/beh");
  });
});

describe("sourcedataOriginalFilename", () => {
  it("names it entity-shaped, with no disambiguator: a known subject/session's copy overwrites, not duplicates", () => {
    expect(sourcedataOriginalFilename(knownBeh, "mice.mp4", false)).toBe("sub-1_video.mp4");
    expect(sourcedataOriginalFilename(knownBehWithSession, "mice.mp4", false)).toBe("sub-1_ses-2_video.mp4");
  });

  // The only file a delivery writes that can take either suffix: what is extracted from this source
  // never carries audio, so the derivative stays `_video` however loud the source is.
  it("takes BEP047's _audiovideo suffix when the source carries a sound track", () => {
    expect(sourcedataOriginalFilename(knownBeh, "mice.mp4", true)).toBe("sub-1_audiovideo.mp4");
    expect(sourcedataOriginalFilename(knownBehWithSession, "mice.mp4", true)).toBe("sub-1_ses-2_audiovideo.mp4");
    expect(sourcedataOriginalFilename(unknownBeh, "mice.mp4", true)).toBe("sub-unknown_audiovideo.mp4");
  });

  it("keeps sub-unknown undisambiguated too: nothing else tells apart two locally dropped files", () => {
    expect(sourcedataOriginalFilename(unknownBeh, "mice.mp4", false)).toBe("sub-unknown_video.mp4");
  });

  it("keeps the original file's own extension, lowercased", () => {
    expect(sourcedataOriginalFilename(knownBeh, "mice.WEBM", false)).toBe("sub-1_video.webm");
    expect(sourcedataOriginalFilename(knownBeh, "mice.MKV", true)).toBe("sub-1_audiovideo.mkv");
  });

  it("falls back to mp4 when the original name carries no extension", () => {
    expect(sourcedataOriginalFilename(knownBeh, "mice", false)).toBe("sub-1_video.mp4");
  });
});

describe("behFilename", () => {
  it("tells one delivery from another by recording-, for a known subject and an unknown one alike", () => {
    expect(behFilename(knownBeh, { suffix: "video", ext: "mp4" })).toBe("sub-1_recording-20260810012356482_video.mp4");
    expect(behFilename(unknownBeh, { suffix: "video", ext: "mp4" })).toBe("sub-unknown_recording-20260810012356482_video.mp4");
  });

  it("includes ses- when there is a session", () => {
    expect(behFilename(knownBehWithSession, { suffix: "video", ext: "mp4" })).toBe("sub-1_ses-2_recording-20260810012356482_video.mp4");
  });

  it("includes acq- ahead of recording-, where BIDS puts it, when given one", () => {
    expect(behFilename(knownBehWithSession, { acq: "overlay", suffix: "video", ext: "mp4" })).toBe(
      "sub-1_ses-2_acq-overlay_recording-20260810012356482_video.mp4",
    );
  });
});

describe("behSidecarName", () => {
  it("mirrors behFilename with .json in place of the media extension", () => {
    expect(behSidecarName(knownBeh, { suffix: "video" })).toBe("sub-1_recording-20260810012356482_video.json");
  });
});

describe("derivativesUri", () => {
  it("names a file from the root of the derivative dataset it is in", () => {
    expect(derivativesUri("derivatives/clip-extractor/sub-1/beh/sub-1_recording-1_video.mp4")).toBe(
      "bids::sub-1/beh/sub-1_recording-1_video.mp4",
    );
  });
});

describe("behAssetPath", () => {
  it("joins a directory and an already-legal file name", () => {
    expect(behAssetPath("sourcedata/sub-1/beh", "sub-1_recording-20260810012356482_video.mp4")).toBe(
      "sourcedata/sub-1/beh/sub-1_recording-20260810012356482_video.mp4",
    );
  });

  it("sanitizes a directory segment carrying spaces, dropping . and ..", () => {
    expect(behAssetPath("sourcedata/sub 1/./beh/..", "file.mp4")).toBe("sourcedata/sub+1/beh/file.mp4");
  });

  // The segment rules this app passes to @brain-bbqs/utils' sanitizeSegment, which defaults to `_`
  // for whitespace and would replace the `+` of a range entity.
  it.each([
    ["mice cam 2 (final)", "mice+cam+2+_final"],
    ["name-mice_range-0+30_type-snippet", "name-mice_range-0+30_type-snippet"],
    ["café", "cafe"],
    ["(!)", "_"],
  ])("sanitizes the directory segment %j to %j", (segment, expected) => {
    expect(behAssetPath(segment, "file.mp4")).toBe(`${expected}/file.mp4`);
  });
});
