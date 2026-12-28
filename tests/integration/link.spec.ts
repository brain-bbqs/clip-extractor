import { test, expect, type Page } from "./fixtures";
import { loadRecordedVideo, openUrl, recordClipBytes, seekTo } from "./helpers";

// The address bar is the session (see src/lib/urlState.ts): a streamed video, the marks made in it
// and the description typed for the delivery all go into the query string, so a reload, or a link
// pasted to somebody else, opens on the same frames. These specs drive the real controls and then
// reload the page onto whatever the app wrote.

const CLIP_URL = "https://videos.test/linked-clip.webm";

/** Serves the clip at CLIP_URL for the rest of the spec, including across a reload. */
async function serveClip(page: Page): Promise<void> {
  const clip = await recordClipBytes(page);
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 200, contentType: "video/webm", body: clip }));
}

async function streamClip(page: Page): Promise<void> {
  await openUrl(page, CLIP_URL);
  await expect(page.locator("#view")).toBeVisible();
}

test("a streamed video, its snippet and its description survive a reload", async ({ page }) => {
  await page.goto("/");
  await serveClip(page);
  await streamClip(page);

  await page.locator("#inVal").fill("4");
  await page.locator("#inVal").press("Enter");
  await page.locator("#outVal").fill("12");
  await page.locator("#outVal").press("Enter");
  await seekTo(page, 7);
  await page.locator("#selectionDescription").fill("the mouse rears");

  // Written after a pause, so a drag or a run of keystrokes only lands in the bar once.
  await expect.poll(() => page.url()).toContain(`url=${encodeURIComponent(CLIP_URL)}`);
  await expect.poll(() => page.url()).toContain("in=4&out=12&frame=7");

  await page.reload();
  await expect(page.locator("#view")).toBeVisible();
  await expect(page.locator("#emberUrl")).toHaveValue(CLIP_URL);
  await expect(page.locator("#inVal")).toHaveValue("4");
  await expect(page.locator("#outVal")).toHaveValue("12");
  await expect(page.locator("#curVal")).toHaveValue("7");
  await expect(page.locator("#selectionDescription")).toHaveValue("the mouse rears");
});

test("the subject named for a delivery stays out of the link", async ({ page }) => {
  await page.goto("/");
  await serveClip(page);
  await streamClip(page);

  await page.locator("#subjectId").fill("M01");
  await page.locator("#subjectSex").selectOption("Female");
  await page.locator("#subjectSpecies").fill("Homo sapiens");
  // Typed last, and written a moment later: once this is there, so would be anything typed before it.
  await page.locator("#selectionDescription").fill("walks past");
  await expect.poll(() => new URL(page.url()).searchParams.get("description")).toBe("walks past");
  expect(page.url()).not.toMatch(/M01|sex|Female|species|sapiens/i);
});

test("the overlay switch travels in the link, and waits for a pose file to matter", async ({ page }) => {
  await page.goto("/");
  await serveClip(page);
  await streamClip(page);

  // The switch is on the player card, revealed along with the pose annotations step.
  await page.locator("#slpToggle").check();
  await page.locator("#showPose").uncheck();
  await expect.poll(() => page.url()).toContain("overlay=0");

  await page.reload();
  await expect(page.locator("#view")).toBeVisible();
  // Nothing on screen followed it back: with no pose loaded there is no overlay and no switch.
  await expect(page.locator("#showPoseRow")).toBeHidden();
  // It is what the switch reads once a pose does arrive: a file dropped in, or the step reopened.
  await page.locator("#slpToggle").check();
  await expect(page.locator("#showPose")).not.toBeChecked();
});

test("a link made in Frame mode opens back on the frame, in Frame mode", async ({ page }) => {
  await page.goto("/");
  await serveClip(page);
  await streamClip(page);

  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 9);
  await expect.poll(() => page.url()).toContain("mode=frame");

  await page.reload();
  await expect(page.locator("#view")).toBeVisible();
  await expect(page.locator('#modeSeg button[data-mode="frame"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#curVal")).toHaveValue("9");
});

test("a local file takes the streamed video's link down with it, rather than leaving a stale address", async ({ page }) => {
  await page.goto("/");
  await serveClip(page);
  await streamClip(page);
  await expect.poll(() => page.url()).toContain("url=");

  await loadRecordedVideo(page, "local.webm");
  // Nothing about a local session can be reopened from an address, so nothing is written into one.
  await expect.poll(() => new URL(page.url()).search).toBe("");
});

test("a test-injection link is left exactly as pasted, bare flags and all", async ({ page }) => {
  const search = "?test&mock_video&mock_ready&from_local&frame";
  await page.goto(`/${search}`);
  await expect(page.locator("#view")).toBeVisible();
  // Give the coalesced URL write (400ms after anything moves) time to have fired if it was going
  // to: the harness owns this address, so nothing may rewrite it; no `frame` stripped as a session
  // param, no `&flag` respelled as `&flag=`.
  await page.waitForTimeout(700);
  expect(new URL(page.url()).search).toBe(search);
});

test("a link whose video will not open stays in the bar, so a reload is another go at it", async ({ page }) => {
  await page.route(CLIP_URL, (route) => route.fulfill({ status: 404, contentType: "text/plain", body: "gone" }));
  await page.goto(`/?url=${encodeURIComponent(CLIP_URL)}&in=4&out=12`);

  await expect(page.locator("#emptyStage")).toContainText("linked-clip.webm");
  await expect.poll(() => page.url()).toContain(`url=${encodeURIComponent(CLIP_URL)}`);
  await expect(page.url()).toContain("in=4&out=12");
});

test("a video that takes too long to open says so, and what is left of the attempt does not cover it", async ({ page }) => {
  let answer = (): void => {};
  const waiting = new Promise<void>((resolve) => (answer = resolve));
  let asked = 0;
  await page.route(CLIP_URL, async (route) => {
    asked++;
    await waiting;
    await route.fulfill({ status: 404, contentType: "text/plain", body: "gone" });
  });
  await page.clock.install();
  await page.goto(`/?url=${encodeURIComponent(CLIP_URL)}`);
  await expect(page.locator("#stageBusyLabel")).toHaveText("Loading linked-clip.webm…");
  await expect.poll(() => asked).toBe(1);

  await page.clock.fastForward(31_000);
  await expect(page.locator("#emptyStage")).toContainText("linked-clip.webm cannot be opened");
  await expect(page.locator("#emptyStage")).toBeVisible();

  // The attempt was given up on, not called off: refused now, it goes on to download the file whole.
  answer();
  await expect.poll(() => asked).toBeGreaterThan(1);
  await page.clock.runFor(1000);
  await expect(page.locator("#stageBusy")).toBeHidden();
  await expect(page.locator("#emptyStage")).toBeVisible();
});
