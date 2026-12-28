import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DATASET_DESCRIPTION_PATH,
  DERIVATIVES_DESCRIPTION_PATH,
  SOURCEDATA_DESCRIPTION_PATH,
  mergedDatasetDescriptions,
  readDatasetLayout,
  readExistingDatasetDescriptions,
} from "../../src/lib/datasetDescription";
import { buildGeneratedByEntry, type DatasetDescription, type SourceDatasetEntry } from "../../src/lib/generatedBy";
import type { ArchiveConfig, Asset } from "@brain-bbqs/ember-client";

const sourceDataset: SourceDatasetEntry = {
  URL: "https://api-dandi.emberarchive.org/api/dandisets/000479",
  Path: "sub-01/ses-02/beh/mice.mp4",
};

const cfg: ArchiveConfig = { api: "https://api.test/api", web: "https://web.test", accessToken: "tok", dandisetId: "000123" };

vi.mock("../../src/lib/upload", () => ({ findExistingAsset: vi.fn() }));
import { findExistingAsset } from "../../src/lib/upload";

describe("readExistingDatasetDescriptions", () => {
  it("reports all three files null when none is registered", async () => {
    vi.mocked(findExistingAsset).mockResolvedValue(null);
    await expect(readExistingDatasetDescriptions(cfg)).resolves.toEqual({ root: null, derivatives: null, sourcedata: null });
  });

  it("reads an existing file's content, not just that it exists", async () => {
    const rootDoc = { Name: "000123", BIDSVersion: "1.10.0", DatasetType: "raw" };
    vi.mocked(findExistingAsset).mockImplementation(async (_cfg, path) =>
      path === DATASET_DESCRIPTION_PATH ? ({ asset_id: "a1", path } as Asset) : null,
    );
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(rootDoc)));
    try {
      await expect(readExistingDatasetDescriptions(cfg)).resolves.toEqual({ root: rootDoc, derivatives: null, sourcedata: null });
      expect(global.fetch).toHaveBeenCalledWith("https://api.test/api/assets/a1/download/", expect.anything());
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("throws rather than silently treating a failed read as not-registered", async () => {
    vi.mocked(findExistingAsset).mockResolvedValue({ asset_id: "a1", path: DATASET_DESCRIPTION_PATH } as Asset);
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    try {
      await expect(readExistingDatasetDescriptions(cfg)).rejects.toThrow(/500/);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([null, ["000123"], "000123"])("throws on a file that holds something other than an object: %j", async (content) => {
    // `null` most of all: handed on, it would read as "not registered yet" and the file be replaced.
    vi.mocked(findExistingAsset).mockResolvedValue({ asset_id: "a1", path: DATASET_DESCRIPTION_PATH } as Asset);
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation(async () => new Response(JSON.stringify(content)));
    try {
      await expect(readExistingDatasetDescriptions(cfg)).rejects.toThrow(/does not hold a JSON object/);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it.each([
    // As Windows-1252 writes it: a lone 0xFC, which UTF-8 has no character for.
    ["not valid UTF-8", Uint8Array.from('{"Authors": ["M\u00fcller"]}', (character) => character.charCodeAt(0))],
    ["not valid JSON", '{"Authors": ["M\u00fcller"'],
  ])("throws on a file that is %s, naming it", async (kind, content) => {
    vi.mocked(findExistingAsset).mockResolvedValue({ asset_id: "a1", path: DATASET_DESCRIPTION_PATH } as Asset);
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation(async () => new Response(content));
    try {
      await expect(readExistingDatasetDescriptions(cfg)).rejects.toThrow(
        `Could not read the existing dataset_description.json: it is ${kind}.`,
      );
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe("readDatasetLayout", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A dandiset holding `files`, with `description` as its root dataset_description.json, if any. */
  function dandiset(files: string[], description: string | null): void {
    vi.mocked(findExistingAsset).mockImplementation(async (_cfg, path) =>
      path === DATASET_DESCRIPTION_PATH && description !== null ? ({ asset_id: "a1", path } as Asset) : null,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("/assets/a1/download/") ? new Response(description) : Response.json({ results: files.map((path) => ({ path })) }),
      ),
    );
  }

  it("takes a dandiset with a BIDS description at its root for a BIDS dataset", async () => {
    dandiset(["dataset_description.json"], JSON.stringify({ Name: "Mice", BIDSVersion: "1.10.0" }));
    await expect(readDatasetLayout(cfg)).resolves.toBe("bids");
  });

  it("tells an empty dandiset from one that holds files laid out some other way", async () => {
    dandiset([], null);
    await expect(readDatasetLayout(cfg)).resolves.toBe("empty");
    dandiset(["mouse1/day1.mp4"], null);
    await expect(readDatasetLayout(cfg)).resolves.toBe("other");
  });

  it("does not take a description that names no BIDS version for one", async () => {
    dandiset(["dataset_description.json"], JSON.stringify({ Name: "Mice" }));
    await expect(readDatasetLayout(cfg)).resolves.toBe("other");
  });

  it("fails on a description it cannot read, rather than guessing", async () => {
    dandiset(["dataset_description.json"], "{ not json");
    await expect(readDatasetLayout(cfg)).rejects.toThrow("Could not read the existing dataset_description.json: it is not valid JSON.");
  });
});

describe("mergedDatasetDescriptions", () => {
  it("builds all three files fresh when none exists yet", () => {
    const entry = buildGeneratedByEntry();
    const { root, derivatives, sourcedata } = mergedDatasetDescriptions(
      { root: null, derivatives: null, sourcedata: null },
      entry,
      sourceDataset,
      "snippet",
      null,
    );
    // Named after this delivery, and DatasetType: "study"; this root organizes sourcedata/rawbids/
    // (raw) and derivatives/ (derived) together, per BIDS's own convention for that.
    expect(root).toEqual({
      Name: "Snippet extracted using the Clip Extractor",
      BIDSVersion: expect.any(String),
      DatasetType: "study",
      GeneratedBy: [entry],
      DatasetLinks: { clip: "derivatives/clip-extractor", source: "sourcedata/rawbids" },
    });
    expect(derivatives.DatasetType).toBe("derivative");
    expect(derivatives.GeneratedBy).toEqual([entry]);
    // Its own alias back the other way, so either file can be followed without spelling the other's
    // path out.
    expect(derivatives.DatasetLinks).toEqual({ raw: "../../sourcedata/rawbids" });
    // This delivery's own video, named on the derivatives file, nowhere else.
    expect(derivatives.SourceDatasets).toEqual([sourceDataset]);
    expect(root.SourceDatasets).toBeUndefined();
    // Its own DatasetType: "raw" too; sourcedata/rawbids/ is meant to validate as a complete raw
    // BIDS dataset by itself, independent of the dandiset it sits inside.
    expect(sourcedata.DatasetType).toBe("raw");
    expect(sourcedata.GeneratedBy).toEqual([entry]);
    // No signed-in visitor named, so nobody is credited.
    expect(root.Authors).toBeUndefined();
    // sourcedata/rawbids/ has nothing to link back to: it is the leaf, not the root or the
    // derivative naming where its content came from.
    expect(sourcedata.DatasetLinks).toBeUndefined();
  });

  it("folds into an existing set without disturbing another pipeline's entries", () => {
    const other = { Name: "other-tool", Version: "2.0.0" };
    const entry = buildGeneratedByEntry();
    const existing = {
      root: { Name: "My Study", BIDSVersion: "1.9.0", DatasetType: "study" as const, GeneratedBy: [other] },
      derivatives: null,
      sourcedata: null,
    };
    const { root } = mergedDatasetDescriptions(existing, entry, sourceDataset, "snippet", null);
    expect(root.GeneratedBy).toEqual([other, entry]);
    // Left as it was found, not renamed after this delivery.
    expect(root.Name).toBe("My Study");
  });

  it("accumulates a second video into SourceDatasets on a repeat delivery, rather than losing it", () => {
    const entry = buildGeneratedByEntry();
    const first = mergedDatasetDescriptions({ root: null, derivatives: null, sourcedata: null }, entry, sourceDataset, "snippet", null);
    const otherVideo: SourceDatasetEntry = {
      URL: "https://api-dandi.emberarchive.org/api/dandisets/000480",
      Path: "sub-02/ses-01/beh/gerbil.mp4",
    };
    const second = mergedDatasetDescriptions(
      { root: first.root, derivatives: first.derivatives, sourcedata: first.sourcedata },
      entry,
      otherVideo,
      "snippet",
      null,
    );
    expect(second.derivatives.SourceDatasets).toEqual([sourceDataset, otherVideo]);
    // GeneratedBy itself is still just the one entry: the same tool, the same version.
    expect(second.derivatives.GeneratedBy).toEqual([entry]);
  });

  it("credits the signed-in username on all three files when one is given", () => {
    const entry = buildGeneratedByEntry();
    const { root, derivatives, sourcedata } = mergedDatasetDescriptions(
      { root: null, derivatives: null, sourcedata: null },
      entry,
      sourceDataset,
      "snippet",
      "cody",
    );
    expect(root.Authors).toEqual(["cody"]);
    expect(derivatives.Authors).toEqual(["cody"]);
    expect(sourcedata.Authors).toEqual(["cody"]);
  });

  it("changes nothing an existing file already says, unknown keys and a link of the same name included", () => {
    const entry = buildGeneratedByEntry();
    const other = { Name: "other-tool", Version: "2.0.0" };
    const existing = {
      Name: "My Study",
      BIDSVersion: "1.9.0",
      DatasetType: "raw" as const,
      License: "CC0-1.0",
      Authors: ["Ada Lovelace"],
      GeneratedBy: [other],
      DatasetLinks: { source: "sourcedata/scanner" },
      "x-lab": { room: 12 },
    };
    const { root } = mergedDatasetDescriptions(
      { root: existing, derivatives: null, sourcedata: null },
      entry,
      sourceDataset,
      "snippet",
      "cody",
    );
    expect(root).toEqual({
      ...existing,
      Authors: ["Ada Lovelace", "cody"],
      GeneratedBy: [other, entry],
      DatasetLinks: { source: "sourcedata/scanner", clip: "derivatives/clip-extractor" },
    });
  });

  it("leaves fields of the wrong type as they are in all three files", () => {
    const existing = {
      Name: "My Study",
      BIDSVersion: "1.9.0",
      DatasetType: "study",
      Authors: "Ada Lovelace",
      GeneratedBy: { Name: "other-tool" },
      SourceDatasets: "https://example.org/dataset",
      DatasetLinks: ["derivatives/other-tool"],
    } as unknown as DatasetDescription;
    const merged = mergedDatasetDescriptions(
      { root: existing, derivatives: existing, sourcedata: existing },
      buildGeneratedByEntry(),
      sourceDataset,
      "snippet",
      "cody",
    );
    expect(merged.root).toBe(existing);
    expect(merged.derivatives).toBe(existing);
    expect(merged.sourcedata).toBe(existing);
  });

  it("hands back the very same three documents when a repeat delivery adds nothing to them", () => {
    const entry = buildGeneratedByEntry();
    const first = mergedDatasetDescriptions({ root: null, derivatives: null, sourcedata: null }, entry, sourceDataset, "snippet", "cody");
    // As a frame this time: a file that is already there keeps the name its first delivery gave it.
    const second = mergedDatasetDescriptions(first, buildGeneratedByEntry(), sourceDataset, "frame", "cody");
    expect(second.root).toBe(first.root);
    expect(second.derivatives).toBe(first.derivatives);
    expect(second.sourcedata).toBe(first.sourcedata);
  });
});

describe("path constants", () => {
  it("names the dataset root's own file, the derivatives pipeline's, and sourcedata/rawbids's own", () => {
    expect(DATASET_DESCRIPTION_PATH).toBe("dataset_description.json");
    expect(DERIVATIVES_DESCRIPTION_PATH).toBe("derivatives/clip-extractor/dataset_description.json");
    expect(SOURCEDATA_DESCRIPTION_PATH).toBe("sourcedata/rawbids/dataset_description.json");
  });
});
