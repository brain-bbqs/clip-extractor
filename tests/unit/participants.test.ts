import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type ArchiveConfig, type Asset } from "@brain-bbqs/ember-client";
import {
  mergedParticipants,
  NO_PARTICIPANTS,
  PARTICIPANTS_COLUMNS_PATH,
  PARTICIPANTS_TABLE_PATH,
  readExistingParticipants,
  SEX_LEVELS,
  type ExistingParticipants,
} from "../../src/lib/participants";

const cfg: ArchiveConfig = { api: "https://api.test/api", web: "https://web.test", accessToken: "tok", dandisetId: "000123" };

vi.mock("../../src/lib/upload", () => ({ findExistingAsset: vi.fn() }));
import { findExistingAsset } from "../../src/lib/upload";

/** Rows as the file spells them, so a test reads like the table it is about. */
function tsv(...rows: string[][]): string {
  return rows.map((row) => `${row.join("\t")}\n`).join("");
}

const HEADER = ["participant_id", "species", "sex"];
/** A `participants.json` that already describes every column this app writes. */
const DESCRIBED = { participant_id: { Description: "Ours" }, species: { Description: "Ours" }, sex: { Description: "Ours" } };

function existing(table: string | null, over: Partial<ExistingParticipants> = {}): ExistingParticipants {
  return { table, columns: DESCRIBED, subjects: [], ...over };
}

describe("mergedParticipants, with no table yet", () => {
  it("writes one header line, one row and a newline at the end", () => {
    const { table, warnings } = mergedParticipants(NO_PARTICIPANTS, "sub-M01", { sex: "F", species: "Mus musculus" });
    expect(table).toBe("participant_id\tspecies\tsex\nsub-M01\tMus musculus\tF\n");
    expect(warnings).toEqual([]);
  });

  it("spells out whatever was not given, the species column included", () => {
    expect(mergedParticipants(NO_PARTICIPANTS, "sub-M01", { sex: null, species: null }).table).toBe(tsv(HEADER, ["sub-M01", "n/a", "n/a"]));
    expect(mergedParticipants(NO_PARTICIPANTS, "sub-M01", { sex: "O", species: null }).table).toBe(tsv(HEADER, ["sub-M01", "n/a", "O"]));
  });

  it("turns the characters a cell cannot hold into spaces", () => {
    const { table } = mergedParticipants(NO_PARTICIPANTS, "sub-M01", { sex: null, species: "\tMus\tmusculus\r\ndomesticus\n" });
    expect(table).toBe(tsv(HEADER, ["sub-M01", "Mus musculus domesticus", "n/a"]));
  });

  it("describes every column, the sexes by their levels", () => {
    const { columns } = mergedParticipants(NO_PARTICIPANTS, "sub-M01", { sex: "F", species: null });
    expect(Object.keys(columns!)).toEqual(HEADER);
    expect(columns!.sex).toEqual({ Description: expect.any(String), Levels: { F: "Female", M: "Male", O: "Other" } });
    expect(columns!.species).toEqual({ Description: expect.stringContaining("NCBI Taxonomy") });
  });

  // The validator reports a sub-* folder the table has no row for, whoever put it there.
  it("lists the subjects of earlier deliveries too, claiming nothing about them", () => {
    const before = { ...NO_PARTICIPANTS, subjects: ["sub-M01", "sub-unknown"] };
    expect(mergedParticipants(before, "sub-M01", { sex: "M", species: null }).table).toBe(
      tsv(HEADER, ["sub-M01", "n/a", "M"], ["sub-unknown", "n/a", "n/a"]),
    );
  });
});

describe("mergedParticipants, with a table already there", () => {
  it("adds a new subject after the others, keeping every column and the order of both", () => {
    const table = tsv(["participant_id", "age", "sex", "species"], ["sub-9", "12", "M", "Rattus norvegicus"], ["sub-1", "n/a", "F", "n/a"]);
    expect(mergedParticipants(existing(table), "sub-M01", { sex: "F", species: "Mus musculus" })).toEqual({
      table: `${table}sub-M01\tn/a\tF\tMus musculus\n`,
      columns: null,
      warnings: [],
    });
  });

  it("adds the columns it is short of, blank for everybody else", () => {
    const table = tsv(["participant_id", "age"], ["sub-1", "3"]);
    expect(mergedParticipants(existing(table), "sub-M01", { sex: "F", species: null }).table).toBe(
      tsv(["participant_id", "age", "species", "sex"], ["sub-1", "3", "n/a", "n/a"], ["sub-M01", "n/a", "n/a", "F"]),
    );
  });

  it("fills only the blanks of a subject who is listed already", () => {
    const table = tsv(HEADER, ["sub-M01", "n/a", ""], ["sub-M02", "n/a", "n/a"]);
    expect(mergedParticipants(existing(table), "sub-M01", { sex: "F", species: "Mus musculus" }).table).toBe(
      tsv(HEADER, ["sub-M01", "Mus musculus", "F"], ["sub-M02", "n/a", "n/a"]),
    );
  });

  it("keeps a recorded value that says otherwise, naming the column", () => {
    const table = tsv(HEADER, ["sub-M01", "Mus musculus", "n/a"]);
    const merged = mergedParticipants(existing(table), "sub-M01", { sex: "F", species: "Rattus norvegicus" });
    expect(merged.table).toBe(tsv(HEADER, ["sub-M01", "Mus musculus", "F"]));
    expect(merged.warnings).toEqual([expect.stringContaining("another species for sub-M01")]);
  });

  it.each([
    ["the same values", ["sub-M01", "Mus musculus", "F"]],
    ["the same values in another of BIDS's spellings", ["sub-M01", "mus musculus", "female"]],
  ])("writes nothing for %s", (_, row) => {
    const merged = mergedParticipants(existing(tsv(HEADER, row)), "sub-M01", { sex: "F", species: "Mus musculus" });
    expect(merged).toEqual({ table: null, columns: null, warnings: [] });
  });

  it("adds no column for a listed subject there is nothing to say about", () => {
    const merged = mergedParticipants(existing(tsv(["participant_id"], ["sub-M01"])), "sub-M01", { sex: null, species: null });
    expect(merged.table).toBeNull();
  });

  it("gives a delivery that named no subject its row, so the table stays complete", () => {
    const table = tsv(HEADER, ["sub-M01", "Mus musculus", "F"]);
    expect(mergedParticipants(existing(table), "sub-unknown", null).table).toBe(`${table}sub-unknown\tn/a\tn/a\n`);
    expect(mergedParticipants(existing(table), "sub-M01", null).table).toBeNull();
  });

  it("reads a spreadsheet's line endings, byte-order mark, blank lines and short rows", () => {
    const table = "\uFEFFparticipant_id\tspecies\tsex\r\nsub-1\tMus musculus\r\n\r\n";
    expect(mergedParticipants(existing(table), "sub-M01", { sex: "F", species: null }).table).toBe(
      tsv(HEADER, ["sub-1", "Mus musculus", "n/a"], ["sub-M01", "n/a", "F"]),
    );
    // Not a reason to rewrite it by itself, though.
    expect(mergedParticipants(existing(table), "sub-1", null).table).toBeNull();
  });

  it.each([
    ["has no participant_id column", tsv(["subject", "sex"], ["1", "M"])],
    ["is empty", ""],
    ["has a row longer than its header", tsv(HEADER, ["sub-1", "Mus musculus", "F", "stray"])],
  ])("leaves a table alone that %s", (_, table) => {
    const merged = mergedParticipants(existing(table, { columns: null }), "sub-M01", { sex: "F", species: null });
    expect(merged).toEqual({ table: null, columns: null, warnings: [expect.stringContaining("left alone")] });
  });
});

describe("mergedParticipants, on participants.json", () => {
  const table = tsv(["participant_id", "age", "sex"], ["sub-M01", "3", "F"]);

  it("adds only the keys that are missing, for columns the table has", () => {
    const columns = { age: { Units: "week" }, sex: { Description: "Theirs", Levels: { F: "Female" } } };
    const merged = mergedParticipants(existing(table, { columns }), "sub-M01", null);
    expect(merged.table).toBeNull();
    expect(merged.columns).toEqual({ ...columns, participant_id: { Description: expect.any(String) } });
  });

  it("writes it where the table has none", () => {
    const merged = mergedParticipants(existing(table, { columns: null }), "sub-M01", null);
    expect(merged.columns).toEqual({
      participant_id: { Description: expect.any(String) },
      sex: { Description: expect.any(String), Levels: SEX_LEVELS },
    });
  });
});

describe("readExistingParticipants", () => {
  const DETAILS = { sex: "F", species: null } as const;
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => vi.stubGlobal("fetch", fetchMock));
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchMock.mockReset();
    vi.mocked(findExistingAsset).mockReset();
  });

  /** Answers the folder listing with `folders`, and an asset's download with what `files` holds. */
  function serve(files: Record<string, string>, folders: () => Response): void {
    vi.mocked(findExistingAsset).mockImplementation(async (_cfg, path) => (path in files ? ({ asset_id: path, path } as Asset) : null));
    fetchMock.mockImplementation(async (input) => {
      const url = decodeURIComponent(String(input));
      if (url.includes("/assets/paths/")) return folders();
      return new Response(Object.entries(files).find(([path]) => url.includes(`/assets/${path}/download/`))![1]);
    });
  }

  it("reads both files and the subject folders beside them", async () => {
    serve({ [PARTICIPANTS_TABLE_PATH]: "participant_id\nsub-1\n", [PARTICIPANTS_COLUMNS_PATH]: '{"age":{}}' }, () =>
      Response.json({
        next: null,
        results: [
          { path: "derivatives/clip-extractor/dataset_description.json", asset: { asset_id: "a" } },
          { path: "derivatives/clip-extractor/sub-1", asset: null },
          { path: "derivatives/clip-extractor/sub-unknown", asset: null },
        ],
      }),
    );
    await expect(readExistingParticipants(cfg, null)).resolves.toEqual({
      table: "participant_id\nsub-1\n",
      columns: { age: {} },
      subjects: ["sub-1", "sub-unknown"],
    });
  });

  it("finds nothing in a dataset this app has not written to, whose folder the archive answers 404 for", async () => {
    serve({}, () => Response.json({ detail: "Specified path not found." }, { status: 404 }));
    await expect(readExistingParticipants(cfg, DETAILS)).resolves.toEqual({ table: null, columns: null, subjects: [] });
  });

  it("asks for nothing more once there is no table and nothing to record", async () => {
    // The answer that would fail the upload, were it asked for.
    serve({}, () => new Response("", { status: 500 }));
    await expect(readExistingParticipants(cfg, null)).resolves.toEqual(NO_PARTICIPANTS);
    expect(vi.mocked(findExistingAsset).mock.calls.map(([, path]) => path)).toEqual([PARTICIPANTS_TABLE_PATH]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws on any other failure rather than taking it for an empty dataset", async () => {
    serve({}, () => new Response("", { status: 500 }));
    await expect(readExistingParticipants(cfg, DETAILS)).rejects.toThrow(ApiError);
    serve({ [PARTICIPANTS_TABLE_PATH]: "participant_id\n" }, () => new Response("", { status: 500 }));
    await expect(readExistingParticipants(cfg, null)).rejects.toThrow(ApiError);

    serve({}, () => Response.json({ results: [] }));
    vi.mocked(findExistingAsset).mockResolvedValue({ asset_id: "a1", path: PARTICIPANTS_TABLE_PATH } as Asset);
    fetchMock.mockImplementation(async (input) =>
      String(input).includes("/download/") ? new Response("", { status: 503 }) : Response.json({ results: [] }),
    );
    await expect(readExistingParticipants(cfg, null)).rejects.toThrow(/503/);
  });
});
