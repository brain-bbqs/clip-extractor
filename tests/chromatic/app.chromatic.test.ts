import { argosScreenshot } from "@argos-ci/playwright";
// Chromatic's `test`, so that these same specs serve both services: it archives each page for
// playwright.chromatic.config.ts, and argosScreenshot takes the picture for playwright.argos.config.ts.
import { test, expect } from "@chromatic-com/playwright";
import { expectNoHorizontalOverflow, forEachViewport } from "@brain-bbqs/test-utils/playwright";

forEachViewport(test, "Main page - default (no video loaded)", async ({ page }, viewport) => {
  await page.goto("/");
  await expect(page.locator("h1")).toContainText("Clip Extractor");
  await expect(page.locator("#dropzone")).toBeVisible();
  await expect(page.locator("#btnUpload")).toBeDisabled();
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `default [${viewport.name}]`);
});

// The pose card, which is only on the page once the annotations switch is on.
forEachViewport(test, "Main page - pose annotations enabled (no video loaded)", async ({ page }, viewport) => {
  await page.goto("/");
  await page.locator("#slpToggle").check();
  await expect(page.locator("#slpCard")).toBeVisible();
  await expect(page.locator("#slpDropzone")).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `pose annotations enabled [${viewport.name}]`);
});

// Signed in with a choice of upload destinations. The destination picker sits on the delivery card,
// which the page only shows once a recording is open, so this is also the one snapshot of the player
// with something in it. The recording is the encoded mock (`mock_audio`) rather than the recorded one:
// its frame count and timings come out the same on every run, where a recorded clip's do not.
forEachViewport(test, "Main page - signed in, with an upload destination to pick", async ({ page }, viewport) => {
  await page.goto("/?test&num_datasets=2&mock_video&mock_audio&mock_ready&from_local&frame");
  await expect(page.locator("#view")).toBeVisible();
  // The link parks the playhead on frame 12, and the caption only says so once that frame is drawn.
  await expect(page.locator("#overlayInfo")).toContainText("frame 12");
  // The "Loading…" message outlasts that by a moment, and it names the size of the mock recording, which
  // depends on the browser that encodes it.
  await expect(page.locator("#stageBusy")).toBeHidden();
  await expect(page.locator("#oauthSignedIn")).toBeVisible();
  await expect(page.locator("#dandisetId")).toBeVisible();
  await expect(page.locator("#dandisetId option")).toHaveCount(3);
  await page.locator("#dandisetId").selectOption("214000");
  await expect(page.locator("#btnUpload")).toBeEnabled();
  await expectNoHorizontalOverflow(page);
  await argosScreenshot(page, `signed in [${viewport.name}]`);
});
