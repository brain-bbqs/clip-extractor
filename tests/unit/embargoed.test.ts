import { afterEach, describe, expect, it, vi } from "vitest";
import {
  describeLinkedAsset,
  isAssetDownloadUrl,
  listApiVideos,
  listOwnedDandisets,
  listOwnedEmbargoedDandisets,
  listPublicDandisetIds,
  listPublicDandisets,
  resolveAssetStreamUrl,
} from "../../src/lib/embargoed";
import type { ArchiveConfig } from "@brain-bbqs/ember-client";

const cfg: ArchiveConfig = {
  api: "https://api.example.org/api",
  web: "https://example.org",
  accessToken: "tok",
  dandisetId: "",
};

function jsonResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: () => Promise.resolve(body), text: () => Promise.resolve("") } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("listOwnedEmbargoedDandisets", () => {
  /** Stubs the dandiset listing and, per dandiset, the owner list the result is checked against. */
  function stub(results: unknown[], owners: Record<string, string[] | "error"> = {}): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((input: string) => {
      const url = String(input);
      const match = /\/dandisets\/(\d+)\/users\//.exec(url);
      if (match) {
        const listed = owners[match[1]] ?? [];
        if (listed === "error") return Promise.resolve(jsonResponse({}, false, 500));
        return Promise.resolve(jsonResponse(listed.map((username) => ({ username }))));
      }
      return Promise.resolve(jsonResponse({ results }));
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("keeps only the embargoed ones the visitor is listed against, ordered by identifier", async () => {
    stub(
      [
        { identifier: "000900", embargo_status: "EMBARGOED", draft_version: { name: "Incoming: Test Lab" } },
        { identifier: "000265", embargo_status: "OPEN", draft_version: { name: "Already public" } },
        { identifier: "000800", embargo_status: "EMBARGOED", draft_version: { name: "Staging" } },
      ],
      { "000900": ["ada"], "000800": ["ada", "grace"] },
    );
    expect(await listOwnedEmbargoedDandisets(cfg, "ada")).toEqual([
      { id: "000800", version: "draft", manifestBytes: 0, embargoed: true, name: "Staging" },
      { id: "000900", version: "draft", manifestBytes: 0, embargoed: true, name: "Incoming: Test Lab" },
    ]);
  });

  // The archive resolves `?user=me` through object permissions, which a superuser holds globally,
  // so an admin's listing comes back holding the whole archive's embargoed datasets.
  it("drops an embargoed dataset the visitor is not listed against, however it was returned", async () => {
    stub(
      [
        { identifier: "000900", embargo_status: "EMBARGOED", draft_version: { name: "Mine" } },
        { identifier: "000901", embargo_status: "EMBARGOED", draft_version: { name: "Somebody else's" } },
      ],
      { "000900": ["ada"], "000901": ["grace"] },
    );
    expect((await listOwnedEmbargoedDandisets(cfg, "ada")).map((d) => d.id)).toEqual(["000900"]);
  });

  it("drops a dataset whose owner list cannot be read, rather than guessing it is yours", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stub([{ identifier: "000900", embargo_status: "EMBARGOED", draft_version: { name: "Mine" } }], { "000900": "error" });
    expect(await listOwnedEmbargoedDandisets(cfg, "ada")).toEqual([]);
  });

  it("offers nothing when there is no signed-in account to check against", async () => {
    const fetchMock = stub([{ identifier: "000900", embargo_status: "EMBARGOED", draft_version: { name: "Mine" } }], { "000900": ["ada"] });
    expect(await listOwnedEmbargoedDandisets(cfg, "")).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks only for the datasets the signed-in visitor owns", async () => {
    const fetchMock = stub([]);
    await listOwnedEmbargoedDandisets(cfg, "ada");
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.example.org/api/dandisets/?user=me&embargoed=true&page_size=1000");
  });

  it("has nothing to offer when the visitor owns nothing embargoed", async () => {
    stub([{ identifier: "000265", embargo_status: "OPEN", draft_version: { name: "Public" } }]);
    expect(await listOwnedEmbargoedDandisets(cfg, "ada")).toEqual([]);
  });
});

describe("listOwnedDandisets", () => {
  it("offers every dataset the account owns, whatever its title or embargo, in one signed-in request", async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            { identifier: "000002", draft_version: { name: "Incoming: Zebra Lab" }, embargo_status: "EMBARGOED" },
            {
              identifier: "000001",
              draft_version: { name: "Draft title" },
              most_recent_published_version: { name: "Mice at play" },
              embargo_status: "OPEN",
            },
            { identifier: "000003", draft_version: { name: "Being released" }, embargo_status: "UNEMBARGOING" },
          ],
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await listOwnedDandisets(cfg)).toEqual([
      { identifier: "000002", title: "Incoming: Zebra Lab", embargoed: true },
      { identifier: "000001", title: "Mice at play", embargoed: false },
      { identifier: "000003", title: "Being released", embargoed: true },
    ]);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.example.org/api/dandisets/?user=me&embargoed=true&page_size=1000",
    ]);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("Authorization")).toBe(`Bearer ${cfg.accessToken}`);
  });

  it("offers nothing to an account that owns nothing", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(jsonResponse({})));
    expect(await listOwnedDandisets(cfg)).toEqual([]);
  });
});

describe("listPublicDandisetIds", () => {
  it("collects every identifier across pages, calling anonymously even when the visitor is signed in", async () => {
    const fetchMock = vi.fn<typeof fetch>((input) =>
      Promise.resolve(
        String(input).includes("page=2")
          ? jsonResponse({ results: [{ identifier: "000003" }], next: null })
          : jsonResponse({
              results: [{ identifier: "000001" }, { identifier: "000002" }],
              next: "https://api.example.org/api/dandisets/?page=2",
            }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await listPublicDandisetIds(cfg)).toEqual(new Set(["000001", "000002", "000003"]));
    for (const [, init] of fetchMock.mock.calls) {
      expect(init?.headers).not.toHaveProperty("Authorization");
    }
  });

  it("stops rather than following a next page pointing at another host", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ results: [{ identifier: "000001" }], next: "https://elsewhere.example/api/dandisets/" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await listPublicDandisetIds(cfg)).toEqual(new Set(["000001"]));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("listPublicDandisets", () => {
  it("lists the public datasets as titled rows read from their drafts, anonymously", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        jsonResponse({
          results: [
            { identifier: "000001", draft_version: { name: "Draft only" } },
            { identifier: "000002", draft_version: { name: "Draft" }, most_recent_published_version: { name: "Published" } },
          ],
          next: null,
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await listPublicDandisets(cfg)).toEqual([
      { id: "000001", version: "draft", manifestBytes: 0, embargoed: false, name: "Draft only" },
      { id: "000002", version: "draft", manifestBytes: 0, embargoed: false, name: "Published" },
    ]);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit | undefined];
    expect(init?.headers).not.toHaveProperty("Authorization");
  });
});

describe("listApiVideos", () => {
  it("keeps the videos out of the API's asset listing, following its pages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) =>
        Promise.resolve(
          String(input).includes("page=2")
            ? jsonResponse({ results: [{ asset_id: "a3", path: "sub-1/second.avi", size: 3 }], next: null })
            : jsonResponse({
                results: [
                  { asset_id: "a1", path: "sub-1/first.mp4", size: 1 },
                  { asset_id: "a2", path: "sub-1/sub-1_behavior.nwb", size: 2 },
                ],
                next: "https://api.example.org/api/dandisets/000900/versions/draft/assets/?page=2",
              }),
        ),
      ),
    );
    expect(await listApiVideos(cfg, "000900")).toEqual([
      {
        dandisetId: "000900",
        path: "sub-1/first.mp4",
        size: 1,
        assetUrl: "https://api.example.org/api/assets/a1/download/",
        streamUrl: null,
        embargoed: true,
      },
      {
        dandisetId: "000900",
        path: "sub-1/second.avi",
        size: 3,
        assetUrl: "https://api.example.org/api/assets/a3/download/",
        streamUrl: null,
        embargoed: true,
      },
    ]);
  });

  it("stops rather than following a next page pointing at another host", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(jsonResponse({ results: [{ asset_id: "a1", path: "a.mp4" }], next: "https://elsewhere.example/api/assets/" })),
    );
    vi.stubGlobal("fetch", fetchMock);
    expect(await listApiVideos(cfg, "000900")).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("marks the videos of a public dataset read this way as not embargoed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ results: [{ asset_id: "a1", path: "a.mp4", size: 1 }], next: null }))),
    );
    expect((await listApiVideos(cfg, "000001", { embargoed: false }))[0].embargoed).toBe(false);
  });

  it("leaves a size unknown when the listing does not report one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ results: [{ asset_id: "a1", path: "a.mp4" }], next: null }))),
    );
    expect((await listApiVideos(cfg, "000900"))[0].size).toBe(null);
  });
});

describe("isAssetDownloadUrl", () => {
  it("recognises this archive's own asset download endpoint, with or without its trailing slash", () => {
    expect(isAssetDownloadUrl(cfg, `${cfg.api}/assets/2f0f/download/`)).toBe(true);
    expect(isAssetDownloadUrl(cfg, `${cfg.api}/assets/2f0f/download`)).toBe(true);
  });

  it("leaves anything else alone, including another archive's assets and the bucket itself", () => {
    expect(isAssetDownloadUrl(cfg, "https://api.other.org/api/assets/2f0f/download/")).toBe(false);
    expect(isAssetDownloadUrl(cfg, "https://bucket.example.org/blobs/2f/0f/2f0f")).toBe(false);
    expect(isAssetDownloadUrl(cfg, `${cfg.api}/dandisets/000123/`)).toBe(false);
  });
});

describe("describeLinkedAsset", () => {
  const url = `${cfg.api}/assets/held-1/download/`;
  const INFO = { asset_id: "held-1", path: "sub-A/ses-1/held.mp4", blob: "blob-1" };

  /** Answers each path under the API with a body, or with a status to fail with (404 for the rest). */
  function stub(answers: Record<string, unknown>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((input: string) => {
      const answer = answers[String(input).slice(cfg.api.length)] ?? 404;
      return Promise.resolve(typeof answer === "number" ? jsonResponse({}, false, answer) : jsonResponse(answer));
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  const listing = (dandiset: string): string =>
    `/dandisets/${dandiset}/versions/draft/assets/?metadata=false&path=sub-A%2Fses-1%2Fheld.mp4`;

  it("says where the asset sits in the dandiset the link names, once that dandiset is seen to list it", async () => {
    stub({ "/assets/held-1/info/": INFO, [listing("000900")]: { results: [{ asset_id: "other" }, { asset_id: "held-1" }] } });
    expect(await describeLinkedAsset(cfg, url, "000900")).toEqual({ dandisetId: "000900", path: INFO.path, blobId: "blob-1" });
  });

  it.each([
    ["no dandiset", null],
    ["one that does not list it", "000901"],
    ["one that does not exist", "000999"],
  ])("names no dandiset when the link names %s", async (_what, dandisetId) => {
    stub({ "/assets/held-1/info/": { ...INFO, blob: null }, [listing("000901")]: { results: [{ asset_id: "other" }] } });
    expect(await describeLinkedAsset(cfg, url, dandisetId)).toEqual({ dandisetId: null, path: INFO.path, blobId: null });
  });

  it("fails rather than dropping the dandiset when the archive could not be asked about it", async () => {
    stub({ "/assets/held-1/info/": INFO, [listing("000900")]: 503 });
    await expect(describeLinkedAsset(cfg, url, "000900")).rejects.toThrow();
  });

  it("fails for an answer with no path in it, and for an address that names no asset", async () => {
    stub({ "/assets/held-1/info/": {} });
    await expect(describeLinkedAsset(cfg, url, null)).rejects.toThrow("where this file sits");
    await expect(describeLinkedAsset(cfg, "https://videos.test/clip.mp4", null)).rejects.toThrow("does not name a file");
  });
});

describe("resolveAssetStreamUrl", () => {
  const assetUrl = "https://api.example.org/api/assets/a1/download/";
  const signed = "https://ember-open-data.s3.amazonaws.com/blobs/a/b/c?X-Amz-Signature=abc";

  function stubDownload(body: Partial<Response>): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true, status: 206, body: null, ...body } as unknown as Response));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("reports where the archive's redirect landed, which is the signed bucket URL", async () => {
    const fetchMock = stubDownload({ url: signed });
    expect(await resolveAssetStreamUrl(cfg, assetUrl)).toBe(signed);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    // Only the first byte is asked for: the address the request ends at is the whole point of it.
    expect((init.headers as Record<string, string>).Range).toBe("bytes=0-0");
  });

  it("asks anonymously, with no Authorization header at all, when signed out", async () => {
    const fetchMock = stubDownload({ url: signed });
    expect(await resolveAssetStreamUrl({ ...cfg, accessToken: "" }, assetUrl)).toBe(signed);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.headers).toEqual({ Range: "bytes=0-0" });
  });

  it("releases the byte it asked for rather than holding the connection open", async () => {
    const cancel = vi.fn(() => Promise.resolve());
    stubDownload({ url: signed, body: { cancel } as unknown as ReadableStream });
    await resolveAssetStreamUrl(cfg, assetUrl);
    expect(cancel).toHaveBeenCalled();
  });

  it("says so when the archive refuses the file", async () => {
    stubDownload({ ok: false, status: 403, url: assetUrl });
    await expect(resolveAssetStreamUrl(cfg, assetUrl)).rejects.toThrow(/refused .* \(HTTP 403\)/);
  });

  it("says so when the archive answers without redirecting anywhere", async () => {
    stubDownload({ url: assetUrl });
    await expect(resolveAssetStreamUrl(cfg, assetUrl)).rejects.toThrow(/did not redirect/);
  });
});
