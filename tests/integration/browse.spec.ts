import type { Route } from "@playwright/test";
import { test, expect, type Page } from "./fixtures";
import { loadRecordedVideo, recordClipBytes } from "./helpers";

// The browse pane has two halves. The public one reads EMBER's public S3 bucket (see
// lib/archives.ts), so these specs stub the bucket: a ListObjectsV2 listing, a `dandiset.jsonld`
// per dataset and an `assets.jsonld` per dataset version, in the shapes the real bucket serves.
// The other reads the archive's API for the embargoed datasets a signed-in visitor owns (see
// lib/embargoed.ts), which is stubbed alongside it.

const BUCKET = "https://ember-open-data.s3.amazonaws.com";
const API = "https://api-dandi.emberarchive.org/api";
const CLIP_URL = `${BUCKET}/blobs/f16/d2f/f16d2f83`;

interface StubDataset {
  id: string;
  name: string;
  /** Asset paths in the dataset, video or not. */
  paths: string[];
}

const PUBLIC_DATASETS: StubDataset[] = [
  { id: "000265", name: "Mouse open field", paths: ["sub-1/mice.mp4", "sub-1/sub-1_behavior.nwb"] },
  { id: "000299", name: "Gerbil vocalizations", paths: ["sub-G1/calls.mp4", "sub-G1/sub-G1_behavior.nwb"] },
  { id: "000005", name: "Ephys only", paths: ["sub-E/sub-E_ecephys.nwb"] },
];

/** Owned, embargoed, and so invisible in the bucket: its manifests are listed there but refuse to
 * be read, which is what makes the API the only way to see anything about it. */
const OWNED_DATASET: StubDataset = { id: "000900", name: "Incoming: Test Lab", paths: ["sub-A/held.mp4"] };

function listingXml(datasets: StubDataset[]): string {
  const contents = datasets
    .flatMap((d) => [
      `<Contents><Key>dandisets/${d.id}/draft/assets.jsonld</Key><Size>4096</Size></Contents>`,
      `<Contents><Key>dandisets/${d.id}/draft/dandiset.jsonld</Key><Size>1200</Size></Contents>`,
    ])
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
}

/** One dataset's manifest. Asset ids carry the dataset id, as the archive's own do: an asset URL
 * identifies a file across the whole archive, and index-only ids would leave every dataset's first
 * asset answering to the same one. */
function assetsJson(dandisetId: string, paths: string[]): string {
  return JSON.stringify(
    paths.map((path, i) => ({
      path,
      contentSize: 1024 * (i + 1),
      encodingFormat: path.endsWith(".mp4") ? "video/mp4" : "application/x-nwb",
      contentUrl: [`${API}/assets/asset-${dandisetId}-${i}/download/`, path.endsWith(".mp4") ? CLIP_URL : `${BUCKET}/blobs/a/b/${i}`],
    })),
  );
}

/**
 * Serves the bucket's listing and manifests. The embargoed dataset is listed like any other but its
 * manifests answer 403, exactly as the real bucket does. Requests for blobs are left alone, so a
 * spec can route the video itself.
 */
async function stubBucket(page: Page): Promise<void> {
  const listed = [...PUBLIC_DATASETS, OWNED_DATASET];
  await page.route(`${BUCKET}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("list-type") === "2") {
      return route.fulfill({ status: 200, contentType: "application/xml", body: listingXml(listed) });
    }
    const dataset = listed.find((d) => url.pathname.startsWith(`/dandisets/${d.id}/`));
    if (!dataset) return route.continue();
    if (dataset.id === OWNED_DATASET.id) return route.fulfill({ status: 403, contentType: "application/xml", body: "<Error/>" });
    const json = (body: string) => route.fulfill({ status: 200, contentType: "application/json", body });
    if (url.pathname.endsWith("/dandiset.jsonld")) return json(JSON.stringify({ name: dataset.name }));
    if (url.pathname.endsWith("/assets.jsonld")) return json(assetsJson(dataset.id, dataset.paths));
    return route.continue();
  });
  await stubPublicDandisetList(
    page,
    PUBLIC_DATASETS.map((d) => d.id),
  );
}

/**
 * Serves the archive's anonymous dandiset listing, the API call that actually decides which bucket
 * candidates are public (see lib/embargoed.ts's listPublicDandisetIds). Every spec that reaches the
 * real refreshBrowse path needs this stubbed, or the pane's request for it either falls through to
 * stubSignedIn's catch-all (answering `{}`, and so seeing no public datasets at all) or, with no API
 * route stubbed at all, escapes to the real network.
 */
async function stubPublicDandisetList(page: Page, ids: readonly string[]): Promise<void> {
  await page.route(`${API}/dandisets/?page_size=1000`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ results: ids.map((identifier) => ({ identifier })), next: null }),
    }),
  );
}

/** Signs the page in and stubs the API calls the browse pane makes against that session. */
async function stubSignedIn(page: Page): Promise<void> {
  await page.route(`${API}/**`, (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.includes("/users/me/")) return json({ username: "ada-lovelace", name: "Ada Lovelace" });
    // Registered after stubBucket's own route for the same URL, so this one wins: answer it the
    // same way rather than falling through to the catch-all below, which would answer `{}` and wipe
    // out every public dataset's visibility.
    if (url.includes("/dandisets/?page_size=1000")) {
      return json({ results: PUBLIC_DATASETS.map((d) => ({ identifier: d.id })), next: null });
    }
    if (url.includes("/dandisets/?user=me")) {
      return json({
        results: [
          { identifier: OWNED_DATASET.id, embargo_status: "EMBARGOED", draft_version: { name: OWNED_DATASET.name } },
          // Owned but already public, so the bucket already covers it and it is not listed twice.
          { identifier: "000265", embargo_status: "OPEN", draft_version: { name: "Mouse open field" } },
          { identifier: "000901", embargo_status: "EMBARGOED", draft_version: { name: "Somebody else's lab" } },
        ],
      });
    }
    if (url.includes(`/dandisets/${OWNED_DATASET.id}/users/`)) return json([{ username: "ada-lovelace" }]);
    // Returned by the listing but owned by somebody else: an admin's `?user=me` comes back
    // holding the whole archive's embargoed datasets, so the owner list is what settles it.
    if (url.includes("/dandisets/000901/users/")) return json([{ username: "grace-hopper" }]);
    if (url.includes(`/dandisets/${OWNED_DATASET.id}/versions/draft/assets/`)) {
      return json({ results: [{ asset_id: "held-1", path: OWNED_DATASET.paths[0], size: 4096 }], next: null });
    }
    return json({});
  });
  await page.addInitScript(() => {
    localStorage.setItem(
      "clip-extractor.settings.v1",
      JSON.stringify({ oauth: { accessToken: "test-token", expiresAt: Date.now() + 3_600_000 } }),
    );
  });
}

test("browsing EMBER lists only the datasets that hold video, and says nothing once it has", async ({ page }) => {
  await stubBucket(page);
  await page.goto("/");

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await expect(page.locator("#browsePane")).toBeVisible();
  await expect(page.locator("#dropzone")).toBeHidden();

  // EMBER's manifests are small enough to read wholesale, so every dataset is scanned for video up
  // front and the ones holding none drop out. The ephys-only dataset is one of those; the embargoed
  // one is in the bucket listing but unreadable, so signed out it counts as holding nothing either.
  const rows = page.locator("#browseDandisets .browse-item");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Mouse open field");
  await expect(rows.first()).toContainText("1 video");
  await expect(page.locator("#browseDandisets")).not.toContainText("Ephys only");
  await expect(page.locator("#browseDandisets")).not.toContainText("000900");
  // The list is the answer, so the status line has nothing left to add.
  await expect(page.locator("#browseStatus")).toHaveText("");
});

test("the list holds nothing until the scan says it holds video, rather than showing every candidate", async ({ page }) => {
  // The pane cannot know which datasets hold video until it has read their file lists, and it used
  // to paint every candidate while it found out, so a video-less dataset (and, before the archive
  // API settled it, an embargoed one) sat in the list for as long as the scan ran and then
  // vanished. The manifests are served slowly here so that window is wide enough to look inside:
  // the ephys-only dataset must never appear in it.
  const delayed = async (ms: number, body: string, route: Parameters<Parameters<Page["route"]>[1]>[0]) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.fulfill({ status: 200, contentType: "application/json", body });
  };
  await page.route(`${BUCKET}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("list-type") === "2") {
      return route.fulfill({ status: 200, contentType: "application/xml", body: listingXml(PUBLIC_DATASETS) });
    }
    const dataset = PUBLIC_DATASETS.find((d) => url.pathname.startsWith(`/dandisets/${d.id}/`));
    if (!dataset) return route.continue();
    if (url.pathname.endsWith("/dandiset.jsonld")) return delayed(500, JSON.stringify({ name: dataset.name }), route);
    // The gerbil dataset answers last, so there is a long stretch in which exactly one dataset has
    // been confirmed to hold video and the ephys-only one has already answered that it holds none.
    return delayed(dataset.id === "000299" ? 2500 : 300, assetsJson(dataset.id, dataset.paths), route);
  });
  await stubPublicDandisetList(
    page,
    PUBLIC_DATASETS.map((d) => d.id),
  );
  await page.goto("/");
  await page.locator('#srcSeg button[data-src="browse"]').click();

  // Nothing is confirmed yet, so the list says so instead of listing three datasets it is about to
  // cut down to two.
  await expect(page.locator("#browseDandisets .browse-empty")).toContainText("Looking for the datasets that hold video");
  const rows = page.locator("#browseDandisets .browse-item");
  // Rows arrive as the scan confirms them, already carrying their video count.
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Mouse open field");
  await expect(rows.first()).toContainText("1 video");

  await expect(rows).toHaveCount(2);
  await expect(page.locator("#browseDandisets")).not.toContainText("Ephys only");
  await expect(page.locator("#browseStatus")).toHaveText("");
});

test("the filter matches a dataset by number, by title and by the files in it", async ({ page }) => {
  await stubBucket(page);
  await page.goto("/");
  await page.locator('#srcSeg button[data-src="browse"]').click();
  const rows = page.locator("#browseDandisets .browse-item");
  await expect(rows).toHaveCount(2);

  await page.locator("#browseFilter").fill("000299");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Gerbil vocalizations");

  await page.locator("#browseFilter").fill("open field");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("000265");

  await page.locator("#browseFilter").fill("mice.mp4");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("000265");

  await page.locator("#browseFilter").fill("nothing here");
  await expect(page.locator("#browseDandisets .browse-empty")).toContainText("No dataset matches");
});

test("choosing a dataset lists only its videos, and choosing one streams it onto the stage", async ({ page }) => {
  await stubBucket(page);
  await page.goto("/");
  const clip = await recordClipBytes(page);
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: clip }));

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator("#browseDandisets .browse-item").first().click();

  await expect(page.locator("#browseVideoHeading")).toHaveText("Videos in 000265");
  await expect(page.locator("#browseDandisetLink")).toHaveAttribute("href", "https://dandi.emberarchive.org/dandiset/000265/draft");
  const videos = page.locator("#browseVideos .browse-item");
  await expect(videos).toHaveCount(1);
  await expect(videos.first()).toContainText("sub-1/mice.mp4");

  await videos.first().click();
  await expect(page.locator("#view")).toBeVisible();
  await expect(page.locator("#emptyStage")).toBeHidden();
  await expect(page.locator("#btnPlay")).toBeEnabled();
});

/** Streams the listed video of 000265 and waits for the address to say so. */
async function openListedVideo(page: Page): Promise<void> {
  await stubBucket(page);
  await page.goto("/");
  const clip = await recordClipBytes(page);
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: clip }));
  await page.route(`${API}/assets/asset-000265-0/download/`, (route) =>
    route.fulfill({ status: 200, contentType: "video/webm", body: clip }),
  );
  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator("#browseDandisets .browse-item").filter({ hasText: "000265" }).click();
  await page.locator("#browseVideos .browse-item").click();
  await expect(page.locator("#subjectId")).toHaveValue("1");
  await expect.poll(() => new URL(page.url()).searchParams.get("dandiset")).toBe("000265");
}

const LINKED_INFO = `${API}/assets/asset-000265-0/info/`;
/** 000265's own file list, asked whether it holds the linked video. */
const LINKED_LISTING = `${API}/dandisets/000265/versions/draft/assets/?*`;
const LISTED = { results: [{ asset_id: "asset-000265-0", path: "sub-1/mice.mp4" }], next: null };
const LINKED_ADDRESS = `/?${new URLSearchParams({ url: `${API}/assets/asset-000265-0/download/`, dandiset: "000265", in: "4", out: "12" })}`;

test("a video from EMBER is still that file after a reload, subject and dataset included", async ({ page }) => {
  await openListedVideo(page);
  await page.route(LINKED_INFO, (route) => route.fulfill({ json: { path: "sub-1/mice.mp4", blob: "f16d2f83" } }));
  await page.route(LINKED_LISTING, (route) => route.fulfill({ json: LISTED }));

  await page.reload();
  await expect(page.locator("#loadedSourceName")).toHaveText("mice.mp4");
  await expect(page.locator("#subjectId")).toHaveValue("1");
  await expect(page.locator("#subjectId")).toHaveAttribute("readonly", "");
  await expect(page.locator("#downloadPreviewName")).toContainText("000265");
  // And the address it leaves behind is as good as the one it came from.
  await expect.poll(() => new URL(page.url()).searchParams.get("dandiset")).toBe("000265");
});

test("a linked video EMBER will not describe still opens, says so, and keeps its dataset for the next try", async ({ page }) => {
  await openListedVideo(page);
  await page.route(LINKED_INFO, (route) => route.fulfill({ status: 503, body: "" }));

  await page.reload();
  await expect(page.locator("#view")).toBeVisible();
  await expect(page.locator("#subjectId")).toHaveValue("");
  await expect(page.locator("#subjectId")).toHaveAttribute("readonly", "");
  await expect(page.locator("#subjectIdLocked")).toHaveAttribute("title", /Reload the page to ask again/);
  await page.locator("#selectionDescription").fill("rears");
  await expect.poll(() => new URL(page.url()).searchParams.get("description")).toBe("rears");
  expect(new URL(page.url()).searchParams.get("dandiset")).toBe("000265");
});

for (const [when, held, status] of [
  ["still being looked up", LINKED_LISTING, 200],
  ["about to open", `${API}/assets/asset-000265-0/download/`, 200],
  ["about to be refused", `${API}/assets/asset-000265-0/download/`, 403],
] as const) {
  test(`a local file opened while a link is ${when} is left alone, and so is the address`, async ({ page }) => {
    await stubBucket(page);
    await page.goto("/");
    const clip = await recordClipBytes(page);
    let answer = (): void => {};
    const waiting = new Promise<void>((resolve) => (answer = resolve));
    const answers: [string, Parameters<Route["fulfill"]>[0]][] = [
      [LINKED_INFO, { json: { path: "sub-1/mice.mp4", blob: null } }],
      [LINKED_LISTING, { json: LISTED }],
      [`${API}/assets/asset-000265-0/download/`, status === 200 ? { contentType: "video/webm", body: clip } : { status, body: "" }],
    ];
    let asked = false;
    for (const [address, response] of answers) {
      await page.route(address, async (route) => {
        if (address === held) {
          asked = true;
          await waiting;
        }
        await route.fulfill(response);
      });
    }
    let posesAsked = 0;
    await page.route("https://poses.test/**", (route) => {
      posesAsked++;
      return route.fulfill({ status: 404, body: "" });
    });
    await page.goto(`${LINKED_ADDRESS}&description=rears&overlay=0&pose=${encodeURIComponent("https://poses.test/labels.slp")}`);
    await expect.poll(() => asked).toBe(true);
    await expect(page.locator("#stageBusyLabel")).toHaveText(held === LINKED_LISTING ? /^Asking EMBER/ : "Loading mice.mp4…");

    await loadRecordedVideo(page, "local.webm");
    await expect(page.locator("#loadedSourceName")).toHaveText("local.webm");
    await expect(page.locator("#inVal")).not.toHaveValue("");
    const marks = await page.locator("#inVal").inputValue();
    await expect.poll(() => new URL(page.url()).search).toBe("");
    const answered = page.waitForResponse(held);
    answer();
    await answered;
    // Long enough for the link's video to have opened, had it been going to, and for the coalesced
    // write of the address, which is the last thing that could bring the link back.
    await page.waitForTimeout(1500);
    await expect(page.locator("#loadedSourceName")).toHaveText("local.webm");
    await expect(page.locator("#stageBusy")).toBeHidden();
    await expect(page.locator("#inVal")).toHaveValue(marks);
    expect(marks).not.toBe("4");
    await expect(page.locator("#selectionDescription")).toHaveValue("");
    expect(new URL(page.url()).search).toBe("");
    expect(posesAsked).toBe(0);
  });
}

test("streaming a refused link's address again opens the whole of the link", async ({ page }) => {
  await stubBucket(page);
  await page.goto("/");
  const clip = await recordClipBytes(page);
  await page.route(LINKED_INFO, (route) => route.fulfill({ json: { path: "sub-1/mice.mp4", blob: null } }));
  await page.route(LINKED_LISTING, (route) => route.fulfill({ json: LISTED }));
  let refused = true;
  await page.route(`${API}/assets/asset-000265-0/download/`, (route) =>
    route.fulfill(refused ? { status: 503, body: "" } : { contentType: "video/webm", body: clip }),
  );
  await page.goto(`${LINKED_ADDRESS.replace("in=4", "in=2")}&description=rears`);
  await expect(page.locator("#emptyStage")).toContainText("mice.mp4 cannot be opened");

  refused = false;
  await page.locator("#emberLoadBtn").click();
  await expect(page.locator("#loadedSourceName")).toHaveText("mice.mp4");
  // Not where a clip of this length opens by itself, which is on 4.
  await expect(page.locator("#inVal")).toHaveValue("2");
  await expect(page.locator("#selectionDescription")).toHaveValue("rears");
  await expect(page.locator("#downloadPreviewName")).toContainText("000265");
});

test("a link held across a sign-in is back in the address before its video has opened", async ({ page }) => {
  await stubBucket(page);
  await page.route(LINKED_INFO, () => {}); // Never answered.
  await page.addInitScript((search) => sessionStorage.setItem("clip-extractor.url-state.v1", search), LINKED_ADDRESS.slice(1));
  await page.goto("/");
  await expect.poll(() => new URL(page.url()).searchParams.get("dandiset")).toBe("000265");
  await expect(page.locator("#stageBusyLabel")).toHaveText(/^Asking EMBER/);
});

test("a link refused to a signed-out visitor is still there once they have signed in", async ({ page }) => {
  await stubBucket(page);
  await page.route(`${API}/assets/**`, (route) => route.fulfill({ status: 401, body: "" }));
  // The archive's sign-in page, which is as far as this goes.
  await page.route("https://api-dandi.emberarchive.org/oauth/**", (route) => route.fulfill({ contentType: "text/html", body: "sign in" }));
  await page.goto(LINKED_ADDRESS);
  await expect(page.locator("#emptyStage")).toContainText("video.mp4");
  const held = page.evaluate(
    () =>
      new Promise<string | null>((resolve) => {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          set.call(this, key, value);
          if (key.startsWith("clip-extractor.url-state")) resolve(value);
        };
      }),
  );
  await page.locator("#oauthSigninBtn").click();
  const params = new URLSearchParams((await held) ?? "");
  expect([params.get("dandiset"), params.get("in"), params.get("out")]).toEqual(["000265", "4", "12"]);
  expect(params.get("url")).toContain("asset-000265-0");
});

test("the video picked out of the list is marked in it, the way its dataset is", async ({ page }) => {
  const dataset: StubDataset = { id: "000410", name: "Two takes", paths: ["sub-1/first.mp4", "sub-1/second.mp4"] };
  await page.route(`${BUCKET}/**`, (route) => {
    const url = new URL(route.request().url());
    const json = (body: string) => route.fulfill({ status: 200, contentType: "application/json", body });
    if (url.searchParams.get("list-type") === "2") {
      return route.fulfill({ status: 200, contentType: "application/xml", body: listingXml([dataset]) });
    }
    if (url.pathname.endsWith("/dandiset.jsonld")) return json(JSON.stringify({ name: dataset.name }));
    if (url.pathname.endsWith("/assets.jsonld")) return json(assetsJson(dataset.id, dataset.paths));
    return route.continue();
  });
  await stubPublicDandisetList(page, [dataset.id]);
  await page.goto("/");
  const clip = await recordClipBytes(page);
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: clip }));

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator("#browseDandisets .browse-item").first().click();
  const videos = page.locator("#browseVideos .browse-item");
  await expect(videos).toHaveCount(2);
  // Nothing has been picked out of the list yet, so nothing in it is marked.
  await expect(page.locator('#browseVideos .browse-item[aria-current="true"]')).toHaveCount(0);

  await videos.first().click();
  await expect(page.locator("#view")).toBeVisible();
  // Opening it hands the card over to the player, so the mark is read where it is of use: in the
  // list Change video comes back to.
  await page.locator("#btnChangeVideo").click();
  await expect(videos.first()).toHaveAttribute("aria-current", "true");
  await expect(videos.nth(1)).not.toHaveAttribute("aria-current", "true");

  // A second pick moves the mark rather than adding to it.
  await videos.nth(1).click();
  await expect(page.locator("#view")).toBeVisible();
  await page.locator("#btnChangeVideo").click();
  await expect(videos.nth(1)).toHaveAttribute("aria-current", "true");
  await expect(videos.first()).not.toHaveAttribute("aria-current", "true");
});

test("the mark stays with the video that was picked, not with the row it sat in", async ({ page }) => {
  await stubBucket(page);
  await page.goto("/");
  const clip = await recordClipBytes(page);
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: clip }));

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator('#browseDandisets .browse-item:has-text("000265")').click();
  await page.locator("#browseVideos .browse-item").first().click();
  await expect(page.locator("#view")).toBeVisible();
  await page.locator("#btnChangeVideo").click();
  await expect(page.locator('#browseVideos .browse-item[aria-current="true"]')).toHaveCount(1);

  // Another dataset's list holds nothing that was picked, so nothing in it is marked...
  await page.locator('#browseDandisets .browse-item:has-text("000299")').click();
  await expect(page.locator("#browseVideos .browse-item")).toHaveCount(1);
  await expect(page.locator('#browseVideos .browse-item[aria-current="true"]')).toHaveCount(0);

  // ...and reopening the one it came from finds the mark still on it.
  await page.locator('#browseDandisets .browse-item:has-text("000265")').click();
  await expect(page.locator('#browseVideos .browse-item[aria-current="true"]')).toHaveCount(1);
});

test("an archive too large to scan wholesale lists everything and reads a file list on demand", async ({ page }) => {
  // Manifests well past the sweep budget, so no dataset is scanned up front. Nothing is then known
  // about which hold video, so every one is listed, and a video-less one answers for itself.
  await page.route(`${BUCKET}/**`, (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("list-type") === "2") {
      const contents = PUBLIC_DATASETS.flatMap((d) => [
        `<Contents><Key>dandisets/${d.id}/draft/assets.jsonld</Key><Size>${64 * 1024 * 1024}</Size></Contents>`,
        `<Contents><Key>dandisets/${d.id}/draft/dandiset.jsonld</Key><Size>1200</Size></Contents>`,
      ]).join("");
      const body = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`;
      return route.fulfill({ status: 200, contentType: "application/xml", body });
    }
    const dataset = PUBLIC_DATASETS.find((d) => url.pathname.startsWith(`/dandisets/${d.id}/`));
    if (!dataset) return route.continue();
    const json = (body: string) => route.fulfill({ status: 200, contentType: "application/json", body });
    if (url.pathname.endsWith("/dandiset.jsonld")) return json(JSON.stringify({ name: dataset.name }));
    if (url.pathname.endsWith("/assets.jsonld")) return json(assetsJson(dataset.id, dataset.paths));
    return route.continue();
  });
  await stubPublicDandisetList(
    page,
    PUBLIC_DATASETS.map((d) => d.id),
  );
  await page.goto("/");
  await page.locator('#srcSeg button[data-src="browse"]').click();

  const rows = page.locator("#browseDandisets .browse-item");
  await expect(rows).toHaveCount(3);
  // Unscanned, so a row reports what opening it would cost rather than a video count.
  await expect(rows.first()).toContainText("64.00 MB");

  await page.locator('#browseDandisets .browse-item:has-text("000005")').click();
  await expect(page.locator("#browseVideos .browse-empty")).toContainText("no video files");
});

test("signing in adds the embargoed datasets you own, marked as such", async ({ page }) => {
  await stubBucket(page);
  await stubSignedIn(page);
  await page.goto("/");
  await page.locator('#srcSeg button[data-src="browse"]').click();

  // The embargoed dataset is unreadable in the bucket, so it is only seen at all because the API
  // listed it, and it now counts among the datasets that hold video.
  const rows = page.locator("#browseDandisets .browse-item");
  await expect(rows).toHaveCount(3);
  const owned = page.locator('#browseDandisets .browse-item:has-text("000900")');
  await expect(owned).toContainText("Incoming: Test Lab");
  await expect(owned.locator(".badge")).toHaveText("embargoed");
  // Owned but already public: listed once, from the bucket, without an embargoed badge.
  await expect(page.locator('#browseDandisets .browse-item:has-text("000265") .badge')).toHaveCount(0);
  // Returned by the archive's listing but owned by somebody else, so it is not offered: an admin
  // gets every embargoed dataset back from `?user=me`, and only the owner list settles it.
  await expect(page.locator("#browseDandisets")).not.toContainText("000901");
});

// Opening an embargoed video asks the archive for a short-lived signed link and streams from
// wherever that redirect lands. The redirect itself is not exercised here: Playwright's request
// interception cannot fulfil a *cross-origin* redirect (a fulfilled 302 to another host resets the
// connection, though the same fulfilment works same-origin), so what a real archive's redirect
// resolves to is covered by the unit tests over resolveAssetStreamUrl instead. What this spec
// holds onto is the pane's own behaviour either side of that call.
test("an embargoed dataset lists its videos through the API", async ({ page }) => {
  await stubBucket(page);
  await stubSignedIn(page);
  await page.goto("/");

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator('#browseDandisets .browse-item:has-text("000900")').click();

  await expect(page.locator("#browseVideoHeading")).toHaveText("Videos in 000900");
  const videos = page.locator("#browseVideos .browse-item");
  await expect(videos).toHaveCount(1);
  await expect(videos.first()).toContainText("sub-A/held.mp4");
  await expect(videos.first()).toContainText("4.0 KB");
});

test("a video in a container that cannot stream is marked in the listing and refused when it is picked", async ({ page }) => {
  // The archive's own manifest reports the size, so the pane knows what opening this would cost
  // before anything is asked of the bucket.
  const dataset: StubDataset = { id: "000700", name: "Long recordings", paths: ["sub-1/session.avi"] };
  await page.route(`${BUCKET}/**`, (route) => {
    const url = new URL(route.request().url());
    const json = (body: string) => route.fulfill({ status: 200, contentType: "application/json", body });
    if (url.searchParams.get("list-type") === "2") {
      return route.fulfill({ status: 200, contentType: "application/xml", body: listingXml([dataset]) });
    }
    if (url.pathname.endsWith("/dandiset.jsonld")) return json(JSON.stringify({ name: dataset.name }));
    if (url.pathname.endsWith("/assets.jsonld")) {
      const asset = {
        path: dataset.paths[0],
        contentSize: 3 * 1024 ** 3,
        contentUrl: [`${API}/assets/asset-0/download/`, `${BUCKET}/blobs/a/b/0`],
      };
      return json(JSON.stringify([asset]));
    }
    return route.continue();
  });
  await stubPublicDandisetList(page, [dataset.id]);
  await page.goto("/");

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator("#browseDandisets .browse-item").first().click();
  const videos = page.locator("#browseVideos .browse-item");
  await expect(videos.first()).toContainText("3.00 GB");
  await expect(videos.first()).toContainText("no streaming");

  await videos.first().click();
  const lines = page.locator("#browseStatus p.message-line");
  await expect(lines).toHaveCount(3);
  await expect(lines.nth(0)).toHaveText("session.avi cannot be opened.");
  await expect(lines.nth(1)).toContainText("1.00 GB");
  await expect(lines.nth(2).locator("a")).toHaveText("Encoding Helper");
  await expect(page.locator("#view")).toBeHidden();
});

test("a second refusal replaces the first, rather than being read beside it", async ({ page }) => {
  // Two videos neither of which will open, picked one after the other. The first fails inside the
  // load, the second is refused before it starts, and before this they answered on different
  // surfaces, leaving the stage still holding the first while the pane reported the second.
  const dataset: StubDataset = { id: "000700", name: "Long recordings", paths: ["sub-1/first.mkv", "sub-1/second.avi"] };
  await page.route(`${BUCKET}/**`, (route) => {
    const url = new URL(route.request().url());
    const json = (body: string) => route.fulfill({ status: 200, contentType: "application/json", body });
    if (url.searchParams.get("list-type") === "2") {
      return route.fulfill({ status: 200, contentType: "application/xml", body: listingXml([dataset]) });
    }
    if (url.pathname.endsWith("/dandiset.jsonld")) return json(JSON.stringify({ name: dataset.name }));
    if (url.pathname.endsWith("/assets.jsonld")) {
      // The `.mkv` is small enough to be attempted, and the bytes behind it are not there, so it
      // fails inside the load. The `.avi` is refused before a byte of it is asked for.
      return json(
        JSON.stringify([
          { path: dataset.paths[0], contentSize: 4096, contentUrl: [`${API}/assets/a-0/download/`, `${BUCKET}/blobs/a/b/0`] },
          { path: dataset.paths[1], contentSize: 3 * 1024 ** 3, contentUrl: [`${API}/assets/a-1/download/`, `${BUCKET}/blobs/a/b/1`] },
        ]),
      );
    }
    if (url.pathname.startsWith("/blobs/")) return route.fulfill({ status: 404, contentType: "text/plain", body: "gone" });
    return route.continue();
  });
  await stubPublicDandisetList(page, [dataset.id]);
  await page.goto("/");

  await page.locator('#srcSeg button[data-src="browse"]').click();
  // The sweep clears the status line when it finishes, so it is left to finish before anything is
  // written there to be read.
  await expect(page.locator("#browseStatus")).toHaveText("");
  await page.locator("#browseDandisets .browse-item").first().click();
  const videos = page.locator("#browseVideos .browse-item");

  await videos.first().click();
  await expect(page.locator("#browseStatus")).toContainText("first.mkv cannot be opened.");
  // The pane is where this video was asked for, so it is where the answer goes: the stage is not
  // raised to repeat it.
  await expect(page.locator("#stage")).toBeHidden();

  await videos.nth(1).click();
  await expect(page.locator("#browseStatus")).toContainText("second.avi cannot be opened.");
  await expect(page.locator("#browseStatus")).not.toContainText("first.mkv");
  await expect(page.locator("#stage")).toBeHidden();
  // One refusal on the page, not two.
  await expect(page.locator("p.message-line", { hasText: "cannot be opened efficiently through streaming" })).toHaveCount(1);
});

test("an embargoed video the archive will not hand out says so, and leaves the player alone", async ({ page }) => {
  await stubBucket(page);
  await stubSignedIn(page);
  await page.route(`${API}/assets/held-1/download/**`, (route) => route.fulfill({ status: 403, contentType: "text/plain", body: "" }));
  await page.goto("/");

  await page.locator('#srcSeg button[data-src="browse"]').click();
  await page.locator('#browseDandisets .browse-item:has-text("000900")').click();
  await page.locator("#browseVideos .browse-item").first().click();

  await expect(page.locator("#browseStatus")).toContainText("held.mp4 cannot be opened.");
  await expect(page.locator("#view")).toBeHidden();
  // Nothing opened, so the card is still the picker it was: the pane the video was asked for in.
  await expect(page.locator("#stage")).toBeHidden();
  await expect(page.locator("#browsePane")).toBeVisible();
});

test("an unreachable bucket is reported instead of an empty archive", async ({ page }) => {
  await page.route(`${BUCKET}/**`, (route) => route.fulfill({ status: 503, contentType: "text/plain", body: "" }));
  // Never actually consulted (the bucket listing is what fails the pane) but stubbed anyway so
  // this run's request for it does not escape to the real network.
  await stubPublicDandisetList(page, []);
  await page.goto("/");
  await page.locator('#srcSeg button[data-src="browse"]').click();
  await expect(page.locator("#browseStatus")).toContainText("Could not read the EMBER archive");
});

test("under ?sandbox, browsing lists the sandbox's own datasets through its API and reads nothing from production", async ({ page }) => {
  const SANDBOX_API = "https://api-dandi.sandbox.emberarchive.org/api";
  // Anything aimed at production is recorded and refused, so a stray read fails this spec rather
  // than reaching the real archive.
  // Matched on the parsed origin and path rather than a string prefix, which would also match a
  // look-alike host.
  const productionOrigins = new Set([new URL(BUCKET).origin, new URL(API).origin]);
  const production: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (productionOrigins.has(url.origin)) production.push(url.href);
  });
  await page.route(`${BUCKET}/**`, (route) => route.abort());
  await page.route(`${API}/**`, (route) => route.abort());
  await page.route(`${SANDBOX_API}/**`, (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.endsWith("/dandisets/?page_size=1000")) {
      return json({
        results: [
          { identifier: "000101", draft_version: { name: "Sandbox mice" } },
          { identifier: "000102", draft_version: { name: "Sandbox ephys" } },
        ],
        next: null,
      });
    }
    if (url.includes("/dandisets/000101/versions/draft/assets/")) {
      return json({ results: [{ asset_id: "sb-1", path: "sub-1/mice.mp4", size: 2048 }], next: null });
    }
    if (url.includes("/dandisets/000102/versions/draft/assets/")) {
      return json({ results: [{ asset_id: "sb-2", path: "sub-1/sub-1_ecephys.nwb", size: 4096 }], next: null });
    }
    return json({});
  });

  await page.goto("/?sandbox");
  await page.locator('#srcSeg button[data-src="browse"]').click();

  // Titled straight from the API's listing, and only the dataset that holds video is offered.
  const rows = page.locator("#browseDandisets .browse-item");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Sandbox mice");
  await rows.first().click();
  await expect(page.locator("#browseDandisetLink")).toHaveAttribute("href", "https://dandi.sandbox.emberarchive.org/dandiset/000101/draft");
  await expect(page.locator("#browseVideos .browse-item")).toHaveCount(1);
  await expect(page.locator("#browseVideos .browse-item").first()).toContainText("sub-1/mice.mp4");
  expect(production).toEqual([]);
});
