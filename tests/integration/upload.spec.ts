import { stubDraftMetadata } from "@brain-bbqs/test-utils/playwright";
import { test, expect, type Page } from "./fixtures";
import { APP_VERSION, loadRecordedVideo, seekTo, stubArchive } from "./helpers";

// Drives a real upload against a stubbed archive, to pin down the asset paths every file actually
// lands at: the BEP047 `derivatives/`/`sourcedata/` split, the extract's own entities, the sidecar
// that mirrors them, and the original video's untouched name. A single frame is used as the
// selection because that path needs no ffmpeg.wasm (and so no CDN) to produce a real file.

// No archive path names this video (it was dropped locally), so its subject entity falls back to
// `sub-unknown`; see lib/bidsPath.ts's behEntities. The recording entity is stamped from the
// upload's own instant, so only its shape (17 digits) is pinned down here.
const RECORDING = "\\d{17}";

// The entry a delivery signs a `dataset_description.json` with, at whichever version is being tested.
const GENERATED_BY = {
  Name: "clip-extractor",
  Description: "Extracted a trimmed clip or still frame from a source video.",
  Version: APP_VERSION,
  CodeURL: "https://github.com/brain-bbqs/clip-extractor",
};

const DESCRIPTION_PATHS = [
  "dataset_description.json",
  "derivatives/clip-extractor/dataset_description.json",
  "sourcedata/rawbids/dataset_description.json",
];

/** Starts uploading one frame of a recorded video into the stubbed dataset. */
async function startFrameUpload(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("Worth sharing with the lab.");
  await page.locator("#btnUpload").click();
}

/** Uploads one frame of a recorded video into the stubbed dataset, to the end. */
async function uploadFrame(page: Page): Promise<void> {
  await startFrameUpload(page);
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });
}

/** Gives the stubbed account a second dataset to pick, 000456. */
async function stubTwoDatasets(page: Page): Promise<void> {
  // Registered after the stub, so this listing takes precedence over its one-dataset one.
  await page.route("**/api-dandi.emberarchive.org/api/dandisets/?user=me&embargoed=true&page_size=1000", (route) =>
    route.fulfill({
      json: {
        count: 2,
        next: null,
        previous: null,
        results: [
          { identifier: "000123", draft_version: { name: "Incoming: Test Lab" }, embargo_status: "EMBARGOED" },
          { identifier: "000456", draft_version: { name: "Other Lab" }, embargo_status: "OPEN" },
        ],
      },
    }),
  );
  await stubDraftMetadata(page, "000456", { title: "Other Lab" });
}

test("an upload registers the extract, the original and a matching sidecar", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page);

  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");

  await loadRecordedVideo(page, "file_example_480 - Copy.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("Frame 5 is where the two tracks swap identities.");
  await expect(page.locator("#uploadOriginal")).toBeChecked();
  await expect(page.locator("#btnUpload")).toBeEnabled();

  await page.locator("#btnUpload").click();
  const status = page.locator("#uploadStatus");
  await expect(status).toContainText("Upload complete", { timeout: 60_000 });

  expect(registered).toHaveLength(9);
  // What makes the destination a BIDS dataset goes up first, so an upload stopped partway leaves one: the
  // three `dataset_description.json` files, and the `.bidsignore` of the two datasets that hold media.
  // Then the extract, the original (with its own technical sidecar, since it's a real source file and
  // not one this app produced) mirroring the same subject under `sourcedata/rawbids/`, and the
  // extract's own sidecar.
  expect(registered.slice(0, 5)).toEqual([
    "dataset_description.json",
    "derivatives/clip-extractor/dataset_description.json",
    "sourcedata/rawbids/dataset_description.json",
    "derivatives/clip-extractor/.bidsignore",
    "sourcedata/rawbids/.bidsignore",
  ]);
  const [imagePath, originalPath, originalSidecarPath, sidecarPath] = registered.slice(5);
  expect(imagePath).toMatch(new RegExp(`^derivatives/clip-extractor/sub-unknown/beh/sub-unknown_recording-${RECORDING}_image\\.png$`));
  expect(originalPath).toBe("sourcedata/rawbids/sub-unknown/beh/sub-unknown_video.webm");
  expect(originalSidecarPath).toBe("sourcedata/rawbids/sub-unknown/beh/sub-unknown_video.json");
  expect(sidecarPath).toBe(imagePath.replace(/\.png$/, ".json"));

  // The uploaded bytes line up 1:1 with `registered`: the three descriptions, then the two sidecars.
  const jsonBodies = uploaded.map((part) => part.toString()).filter((body) => body.startsWith("{"));
  const originalSidecar = JSON.parse(jsonBodies[3]) as Record<string, unknown>;
  expect(originalSidecar.Description).toBe("The source video this selection was clipped from.");
  expect(originalSidecar.GeneratedBy).toBeUndefined();

  // The sidecar that actually went up carries the description written for this selection and the
  // standard BEP047 technical keys; no nested, app-specific record, and no GeneratedBy either: that
  // already lives in the dataset_description.json files below.
  const sidecar = JSON.parse(jsonBodies[4]) as Record<string, unknown>;
  expect(sidecar.Description).toBe("Frame 5 is where the two tracks swap identities.");
  expect(sidecar).not.toHaveProperty("GeneratedBy");
  expect(sidecar).not.toHaveProperty("clip-extractor");

  // All three `dataset_description.json` files credit the signed-in account too, not just the
  // sidecar's own `uploaded_by`: a minimal `Authors` entry, the archive username rather than a real
  // name nobody typed in.
  const rootDescription = JSON.parse(jsonBodies[0]) as Record<string, unknown>;
  const derivativesDescription = JSON.parse(jsonBodies[1]) as Record<string, unknown>;
  const sourcedataDescription = JSON.parse(jsonBodies[2]) as Record<string, unknown>;
  expect(rootDescription.Authors).toEqual(["ada-lovelace"]);
  expect(derivativesDescription.Authors).toEqual(["ada-lovelace"]);
  expect(sourcedataDescription.Authors).toEqual(["ada-lovelace"]);

  // The completion link opens the archive's file browser where this upload's files went.
  const directory = imagePath.slice(0, imagePath.lastIndexOf("/"));
  await expect(status.locator("a")).toHaveText("click here to view and share");
  await expect(status.locator("a")).toHaveAttribute(
    "href",
    `https://dandi.emberarchive.org/dandiset/000123/draft/files?location=${encodeURIComponent(directory)}`,
  );
  await expect(status.locator("a")).toHaveAttribute("target", "_blank");
});

test("an upload adds to a dataset's own description without changing what it says", async ({ page }) => {
  // Written by somebody else, under a name this app also uses for one of its links.
  const existing = {
    Name: "Gerbil family recordings",
    BIDSVersion: "1.9.0",
    DatasetType: "raw",
    License: "CC0-1.0",
    Authors: ["Someone Else"],
    GeneratedBy: [{ Name: "other-tool", Version: "2.0.0" }],
    DatasetLinks: { source: "sourcedata/scanner" },
  };
  const { registered, uploaded } = await stubArchive(page, { contents: { "dataset_description.json": JSON.stringify(existing) } });
  await uploadFrame(page);

  // The two files the dataset did not have yet are still created, after the root's own.
  expect(registered.slice(0, 3)).toEqual(DESCRIPTION_PATHS);
  expect(JSON.parse(uploaded[0].toString())).toEqual({
    ...existing,
    Authors: ["Someone Else", "ada-lovelace"],
    GeneratedBy: [{ Name: "other-tool", Version: "2.0.0" }, GENERATED_BY],
    DatasetLinks: { source: "sourcedata/scanner", clip: "derivatives/clip-extractor" },
  });
});

test("an upload leaves descriptions it has nothing to add to alone", async ({ page }) => {
  const credited = { BIDSVersion: "1.9.0", Authors: ["ada-lovelace"], GeneratedBy: [GENERATED_BY] };
  const [rootPath, derivativesPath, sourcedataPath] = DESCRIPTION_PATHS;
  const { registered } = await stubArchive(page, {
    contents: {
      [rootPath]: JSON.stringify({
        ...credited,
        Name: "Gerbil family recordings",
        DatasetType: "study",
        DatasetLinks: { clip: "derivatives/clip-extractor", source: "sourcedata/rawbids" },
      }),
      [derivativesPath]: JSON.stringify({
        ...credited,
        Name: "Clips of the gerbil family",
        DatasetType: "derivative",
        DatasetLinks: { raw: "../../sourcedata/rawbids" },
      }),
      [sourcedataPath]: JSON.stringify({ ...credited, Name: "The gerbil family, as recorded", DatasetType: "raw" }),
    },
  });
  await uploadFrame(page);

  // Everything else a delivery writes still went up: the two .bidsignore files, the frame, the original and a
  // sidecar for each.
  expect(registered).toHaveLength(6);
  expect(registered.filter((path) => DESCRIPTION_PATHS.includes(path))).toEqual([]);
});

test("a description that cannot be added to stops an upload before anything goes up", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page, { contents: { "dataset_description.json": "null" } });
  await startFrameUpload(page);

  await expect(page.locator("#uploadStatus")).toContainText("Upload failed: Could not read the existing dataset_description.json", {
    timeout: 60_000,
  });
  expect(registered).toEqual([]);
  expect(uploaded).toEqual([]);
  // Back on offer, for once the file has been repaired.
  await expect(page.locator("#btnUpload")).toBeVisible();
});

test("a dataset that holds files and is not a BIDS one takes no clip, and says why", async ({ page }) => {
  const { registered } = await stubArchive(page, { files: ["mouse1/day1.mp4"] });
  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await expect(page.locator("#dandisetLayoutError")).toContainText("not laid out as BIDS");

  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await page.locator("#selectionDescription").fill("Everything else is in place.");
  await expect(page.locator("#btnUpload")).toBeDisabled();

  // Saving to the computer adds nothing to that dataset.
  await page.locator('#deliverSeg button[data-deliver="download"]').click();
  await expect(page.locator("#btnDownload")).toBeEnabled();
  expect(registered).toEqual([]);
});

test("an upload asks about the layout again, and sends nothing if the dataset has changed", async ({ page }) => {
  const archive = await stubArchive(page);
  await page.goto("/");
  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await page.locator("#selectionDescription").fill("Somebody else is uploading there too.");
  await expect(page.locator("#btnUpload")).toBeEnabled();
  archive.files.push("mouse1/day1.mp4");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload failed: this dataset is not laid out as BIDS");
  expect(archive.registered).toEqual([]);
});

for (const [when, answer] of [
  ["turns out to be flagged", { json: { name: "Test Lab", description: "Gait recordings. CONTAINS HUMAN SUBJECTS." } }],
  ["cannot be read", { status: 500, body: "" }],
] as const) {
  test(`an upload asks about human subjects again, and sends nothing if the description ${when}`, async ({ page }) => {
    const { registered, uploaded } = await stubArchive(page);
    await page.goto("/");
    await loadRecordedVideo(page, "mice.webm");
    await page.locator('#modeSeg button[data-mode="frame"]').click();
    await page.locator("#selectionDescription").fill("The picker had nothing to warn about.");
    await expect(page.locator("#btnUpload")).toBeEnabled();
    await page.route("**/dandisets/000123/versions/draft/", (route) => route.fulfill(answer));
    await page.locator("#btnUpload").click();
    await expect(page.locator("#uploadStatus")).toContainText("Upload failed");
    await expect(page.locator("#humanSubjectsUnconfirmed")).toBeVisible({ visible: "json" in answer });
    expect(registered).toEqual([]);
    expect(uploaded).toEqual([]);
  });
}

test("an upload to a BIDS dataset keeps what its own files say", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page, {
    contents: {
      "dataset_description.json": JSON.stringify({ Name: "Mice at play", BIDSVersion: "1.10.0", License: "CC0" }),
      "sourcedata/rawbids/.bidsignore": "notes/\n",
    },
  });
  await page.goto("/");
  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await page.locator("#selectionDescription").fill("One for the lab.");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });
  const sent = (path: string): string => uploaded[registered.indexOf(path)].toString();
  expect(JSON.parse(sent("dataset_description.json"))).toMatchObject({ Name: "Mice at play", License: "CC0" });
  expect(sent("sourcedata/rawbids/.bidsignore")).toMatch(/^notes\/\n\*_video\.\*\n/);
});

test("an upload stays with the dataset it was started for", async ({ page }) => {
  await stubArchive(page);
  await stubTwoDatasets(page);
  const asked: string[] = [];
  page.on("request", (request) => {
    const dandiset = /\/dandisets\/(\d{6})\/versions\/draft\/assets\/$/.exec(request.url());
    if (dandiset && request.method() !== "GET") asked.push(dandiset[1]);
  });
  await page.goto("/");
  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await page.locator("#selectionDescription").fill("Meant for the first dataset.");
  // Everything is there but the dataset, which nothing guesses.
  await expect(page.locator("#uploadStatus")).toHaveText("Pick an upload destination above.");
  await expect(page.locator("#btnUpload")).toBeDisabled();
  await page.locator("#dandisetId").selectOption("000123");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#dandisetId")).toBeDisabled();
  // As a sign-in elsewhere or a re-read list could, which no disabled picker stops.
  await page.locator("#dandisetId").evaluate((select: HTMLSelectElement) => (select.value = "000456"));
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });
  expect(asked).toEqual(Array(9).fill("000123"));
  await expect(page.locator("#uploadStatus a")).toHaveAttribute("href", /\/dandiset\/000123\//);
  await expect(page.locator("#dandisetId")).toBeEnabled();

  // The pick, unlike a guess, is there again on the next visit.
  await page.locator("#dandisetId").selectOption("000456");
  await page.reload();
  await expect(page.locator("#dandisetId")).toHaveValue("000456");
  await expect(page.locator("#dandisetId option")).toHaveCount(2);
});

test("the completion link survives a look at the other pane, and retires with the selection", async ({ page }) => {
  await stubArchive(page);
  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");

  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("Worth sharing with the lab.");
  await page.locator("#btnUpload").click();
  const status = page.locator("#uploadStatus");
  await expect(status).toContainText("Upload complete", { timeout: 60_000 });
  // Pressing Upload takes the button away, so the same selection cannot be sent twice over.
  await expect(page.locator("#btnUpload")).toBeHidden();

  // Looking at what Save would have done, then coming back, is not a reason to lose the link to
  // where the upload landed.
  await page.locator('#deliverSeg button[data-deliver="download"]').click();
  await page.locator('#deliverSeg button[data-deliver="upload"]').click();
  await expect(status).toContainText("Upload complete");
  await expect(status.locator("a")).toHaveText("click here to view and share");
  await expect(page.locator("#btnUpload")).toBeHidden();

  // Moving to another frame retires both: the line named where a different selection went, and
  // this one has not been uploaded yet.
  await seekTo(page, 9);
  await expect(status).not.toContainText("Upload complete");
  await expect(page.locator("#btnUpload")).toBeVisible();
});

test("the completion link retires when a different destination is picked", async ({ page }) => {
  await stubArchive(page);
  await stubTwoDatasets(page);

  await page.goto("/");
  const destination = page.locator("#dandisetId");

  await loadRecordedVideo(page, "mice.webm");
  await destination.selectOption("000123");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("Worth sharing with the lab.");
  await page.locator("#btnUpload").click();
  const status = page.locator("#uploadStatus");
  await expect(status).toContainText("Upload complete", { timeout: 60_000 });
  await expect(page.locator("#btnUpload")).toBeHidden();

  // The line links to where the upload landed in 000123. With 000456 picked it would name a dataset
  // the selection has not been sent to, so it goes, and Upload comes back for sending it there.
  await destination.selectOption("000456");
  await expect(status).not.toContainText("Upload complete");
  await expect(page.locator("#btnUpload")).toBeVisible();
  // It is a public dataset, which the page says and does not refuse.
  await expect(page.locator("#dandisetPublicNote")).toBeVisible();
  await expect(page.locator("#btnUpload")).toBeEnabled();
  await page.locator("#btnUpload").click();
  await expect(status.locator("a")).toHaveAttribute("href", /\/dandiset\/000456\//, { timeout: 60_000 });
});
