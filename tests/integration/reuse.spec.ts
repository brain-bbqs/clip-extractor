import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test, expect, type Page } from "./fixtures";
import { listTar, loadRecordedVideo, seekTo, stubArchive, SLP_CLIP_FRAMES } from "./helpers";

// Delivering one selection twice, saving a bundle and then uploading it, must not extract or
// re-draw anything a second time. Drawing the pose overlay is the slowest thing this app does, so
// this counts the PNG encodes behind it: every frame of an extract or an overlay goes through
// canvas.toBlob, and a re-used one goes through nothing at all.
const SLP_FIXTURE = fileURLToPath(new URL("../fixtures/mice_new.tracked.slp", import.meta.url));

/** Counts canvas.toBlob calls in the page, from before any app code runs. */
async function recordEncodes(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const win = window as unknown as { __encodes: number };
    win.__encodes = 0;
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (...args: Parameters<HTMLCanvasElement["toBlob"]>) {
      win.__encodes++;
      return toBlob.apply(this, args);
    };
  });
}

async function countEncodes(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __encodes: number }).__encodes);
}

test("delivering the same selection twice re-uses the extract and the overlay", async ({ page }) => {
  await stubArchive(page);
  await recordEncodes(page);

  await page.goto("/");
  await loadRecordedVideo(page, "mice_new.webm", SLP_CLIP_FRAMES);
  await page.locator("#slpFile").setInputFiles(SLP_FIXTURE);
  await expect(page.locator("#slpBadge")).toHaveText("30 frames");

  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("The overlay here is worth keeping.");

  // Save first: one encode for the frame itself, one for the overlay drawn over it.
  await page.locator('#deliverSeg button[data-deliver="download"]').click();
  await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#btnDownload").click()]);
  await expect(page.locator("#downloadStatus")).toContainText("Exported");
  const afterSave = await countEncodes(page);
  expect(afterSave).toBe(2);

  // Then upload the very same selection: nothing left to draw.
  await page.locator('#deliverSeg button[data-deliver="upload"]').click();
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });
  expect(await countEncodes(page)).toBe(afterSave);

  // A different frame is a different selection, so that one is drawn.
  await seekTo(page, 9);
  await Promise.all([
    page.waitForEvent("download", { timeout: 60_000 }),
    page
      .locator('#deliverSeg button[data-deliver="download"]')
      .click()
      .then(() => page.locator("#btnDownload").click()),
  ]);
  expect(await countEncodes(page)).toBe(afterSave + 2);
});

test("a subject named between two deliveries renames the files, and still encodes nothing twice", async ({ page }) => {
  const { registered } = await stubArchive(page);
  await recordEncodes(page);

  await page.goto("/");
  await loadRecordedVideo(page, "mice_new.webm", SLP_CLIP_FRAMES);
  await page.locator("#slpFile").setInputFiles(SLP_FIXTURE);
  await expect(page.locator("#slpBadge")).toHaveText("30 frames");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("The same frame, under two subjects.");

  await page.locator("#subjectId").fill("M01");
  await page.locator('#deliverSeg button[data-deliver="download"]').click();
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#btnDownload").click()]);
  const status = page.locator("#downloadStatus");
  await expect(status).toContainText("Exported");
  const saved = listTar(readFileSync((await download.path())!)).map((entry) => entry.path);
  expect(saved[0]).toMatch(/\/sub-M01_date-\d{8}_time-\d{6}_image\.png$/);
  const afterSave = await countEncodes(page);
  expect(afterSave).toBe(2);

  // What was exported went out under another name, so the line about it goes.
  await page.locator("#subjectId").fill("M02");
  await expect(status).not.toContainText("Exported");

  await page.locator('#deliverSeg button[data-deliver="upload"]').click();
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });
  expect(await countEncodes(page)).toBe(afterSave);

  // The frame, its overlay and the sidecars of both share one name and one directory, none of it the
  // first delivery's.
  const derivatives = registered.filter((path) => path.includes("/beh/") && path.startsWith("derivatives/"));
  const stem = derivatives[0].replace(/_image\.png$/, "");
  expect(stem).toMatch(/^derivatives\/clip-extractor\/sub-M02\/beh\/(date-\d{8}_time-\d{6})\/sub-M02_\1$/);
  expect(derivatives).toEqual([
    `${stem}_image.png`,
    `${stem}_desc-overlay_image.png`,
    `${stem}_desc-overlay_image.json`,
    `${derivatives[0].slice(0, derivatives[0].lastIndexOf("/"))}/mice_new.tracked.slp`,
    `${stem}_image.json`,
  ]);
  expect(registered.filter((path) => path.includes("M01"))).toEqual([]);
});
