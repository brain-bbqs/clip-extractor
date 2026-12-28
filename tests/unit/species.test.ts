import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResponse } from "@brain-bbqs/test-utils/vitest";
import type { ArchiveConfig } from "@brain-bbqs/ember-client";
import { listArchiveSpecies } from "../../src/lib/species";

const cfg: ArchiveConfig = { api: "https://api.test/api", web: "https://web.test", accessToken: "tok", dandisetId: "" };

afterEach(() => vi.unstubAllGlobals());

function answer(body: unknown, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(() => Promise.resolve(jsonResponse(body, status)));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("listArchiveSpecies", () => {
  it("reads the Latin and the everyday name apart, listing each species once and no unidentified one", async () => {
    const fetchMock = answer({
      results: [
        "Meriones unguiculatus",
        "Meriones unguiculatus - Mongolian gerbil",
        "Mus musculus - House mouse",
        "mus musculus",
        "Unidentified",
        "",
        7,
      ],
    });
    expect(await listArchiveSpecies(cfg)).toEqual([
      { latin: "Meriones unguiculatus", common: "Mongolian gerbil" },
      { latin: "Mus musculus", common: "House mouse" },
    ]);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.test/api/search/species/");
  });

  it.each([{}, { results: null }, { results: "Mus musculus" }])("has none to offer when the answer is %j", async (body) => {
    answer(body);
    expect(await listArchiveSpecies(cfg)).toEqual([]);
  });

  it("fails when the archive does not answer, for the page to fall back on its own list", async () => {
    answer({}, 404);
    await expect(listArchiveSpecies(cfg)).rejects.toThrow("404");
  });
});
