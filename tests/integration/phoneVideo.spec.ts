import { readFileSync } from "node:fs";
import { ALL_FORMATS, BufferSource, Input } from "mediabunny";
import { frameFit } from "../../src/lib/blur";
import { test, expect, type Page } from "./fixtures";
import { listTar, openUrl, seekTo, serveFfmpegCore } from "./helpers";

// Videos stored the way a phone stores them: turned on their side with an instruction to turn them
// back, at an uneven frame rate, in a codec not every browser can play. The fixtures are small
// synthetic ones (see tests/fixtures/make_video_fixtures.py), since MediaRecorder writes none of
// this. What they stand in for, a recording straight off an iPhone, is not covered here.

const fixture = (name: string): Buffer => readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

type Point = [number, number];

// Blue, 72x128 the way up it is meant to be seen, with a red block 24 wide and 32 high in the top
// right corner. Stored as 128x72 frames with the block in the top *left*, which is where a player
// that ignores the rotation goes on showing it.
const PORTRAIT = fixture("portrait.mp4");
const [WIDTH, HEIGHT] = [72, 128];
/** Inside the block, three pixels from its left edge: far enough that an encoder's softened edge does
 * not reach it, and out of reach of the blur below. */
const IN_BLOCK: Point = [51, 6];
const OPPOSITE_BLOCK: Point = [6, 6];
/** Inside the block, three pixels from its left and bottom edges: where the blur below is centered,
 * and near enough to both that it mixes the blue in. */
const BLURRED: Point = [51, 28];

const HEVC = fixture("hevc.mov");

/** A pixel's color as a word: the exact values depend on which way the browser and the encoder
 * convert them, and red mixed with blue is neither. */
function colorName([r, g, b]: number[]): string {
  if (r > 180 && b < 80) return "red";
  if (b > 160 && r < 80) return "blue";
  return `neither (${r}, ${g}, ${b})`;
}

/** The color of one pixel on the player. */
async function colorAt(page: Page, [x, y]: Point): Promise<string> {
  return colorName(
    await page
      .locator("#view")
      .evaluate((view: HTMLCanvasElement, [x, y]) => [...view.getContext("2d")!.getImageData(x, y, 1, 1).data], [x, y]),
  );
}

/** Checks that what is on the player is the fixture the right way up. Polled because the canvas is
 * shown as the video opens, a moment before its first frame is drawn. */
async function expectUpright(page: Page): Promise<void> {
  await expect(page.locator("#view")).toBeVisible();
  expect(await page.locator("#view").evaluate((view: HTMLCanvasElement) => [view.width, view.height])).toEqual([WIDTH, HEIGHT]);
  await expect.poll(() => colorAt(page, IN_BLOCK)).toBe("red");
  expect(await colorAt(page, OPPOSITE_BLOCK)).toBe("blue");
}

async function pickVideo(page: Page, name: string, mimeType: string, buffer: Buffer): Promise<void> {
  await page.locator("#videoFile").setInputFiles({ name, mimeType, buffer });
}

/** Saves the selection and hands back the extract itself, out of the bundle it is saved in. */
async function saveExtract(page: Page, extension: string): Promise<Buffer> {
  await page.locator("#selectionDescription").fill("The block, in the corner it was filmed in.");
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 150_000 }), page.locator("#btnDownload").click()]);
  const entries = listTar(readFileSync(await download.path()));
  return entries.find((entry) => entry.path.startsWith("derivatives/") && entry.path.endsWith(extension))!.bytes;
}

test("a portrait phone video plays upright, and a frame saved from it is upright too", async ({ page }) => {
  await page.goto("/");
  await pickVideo(page, "portrait.mp4", "video/mp4", PORTRAIT);
  await expectUpright(page);

  await page.locator('#modeSeg button[data-mode="frame"]').click();
  const png = await saveExtract(page, "_image.png");
  const { size, pixels } = await page.evaluate(
    async ({ base64, points }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const ctx = new OffscreenCanvas(image.naturalWidth, image.naturalHeight).getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const pixels = points.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data]);
      return { size: [image.naturalWidth, image.naturalHeight], pixels };
    },
    { base64: png.toString("base64"), points: [IN_BLOCK, OPPOSITE_BLOCK] },
  );
  expect(size).toEqual([WIDTH, HEIGHT]);
  expect(pixels.map(colorName)).toEqual(["red", "blue"]);
});

// A snippet is cut through mediabunny, which the player reads with too, or through ffmpeg.wasm, which
// has its own idea of which way up a picture goes. No video that asks to be turned or mirrored is
// handed to ffmpeg. Three ask to be mirrored, one of them after a turn, and all make the portrait
// one's picture once that is done.
for (const [source, name] of [
  ["picked", "portrait.mp4"],
  ["streamed", "portrait.mp4"],
  ["picked", "late.mp4"],
  ["picked", "mirrored.mp4"],
  ["picked", "flipped.mp4"],
  ["picked", "selfie.mp4"],
  // No phone's doing, but a blur can miss on them for the same reason: the frames a cut starts out from
  // are not the picture on the player.
  ["picked", "tall_pixels.mp4"],
  ["picked", "resized.mp4"],
  ["streamed", "resized.mp4"],
  ["picked", "two_tracks.mp4"],
] as const) {
  test(`a blur placed on a ${source} ${name} covers the same pixels in the snippet`, async ({ page }) => {
    const video = fixture(name);
    const url = `https://videos.test/${name}`;
    // The ffmpeg.wasm core alone is 32MB to load, as in expectedOutput.spec.ts.
    test.setTimeout(180_000);
    await serveFfmpegCore(page);
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: "video/mp4", body: video }));
    await page.goto("/?test&num_datasets=1&human_subjects");
    if (source === "picked") await pickVideo(page, name, "video/mp4", video);
    else await openUrl(page, url);
    await expectUpright(page);
    expect(await colorAt(page, BLURRED)).toBe("red");

    // The blur tool is only offered for an upload to a dataset holding human subjects, but an area
    // placed there is burned into whatever is written.
    await page.locator('#deliverSeg button[data-deliver="upload"]').click();
    await page.locator("#blurAddBtn").click();
    const box = (await page.locator("#view").boundingBox())!;
    const { scale, offsetX, offsetY } = frameFit(box.width, box.height, WIDTH, HEIGHT);
    await page.locator("#view").click({ position: { x: offsetX + BLURRED[0] * scale, y: offsetY + BLURRED[1] * scale } });
    await page.locator("#blurRadiusRange").fill("16");
    await expect.poll(() => colorAt(page, BLURRED)).toMatch(/^neither/);
    expect(await colorAt(page, IN_BLOCK)).toBe("red");

    // Six of the ten frames, which are not evenly spaced. The first is the one that is late in late.mp4.
    for (const [field, frame] of Object.entries({ "#inVal": "3", "#outVal": "8" })) {
      await page.locator(field).fill(frame);
      await page.locator(field).press("Enter");
    }
    await page.locator('#deliverSeg button[data-deliver="download"]').click();
    const snippet = await saveExtract(page, "_video.mp4");

    const input = new Input({ source: new BufferSource(snippet), formats: ALL_FORMATS });
    expect(await input.getVideoTracks()).toHaveLength(1);
    const track = (await input.getPrimaryVideoTrack())!;
    expect((await track.computePacketStats()).packetCount).toBe(6);
    // The last of them is shown until the frame after it was, in a source whose frames are a tenth of a
    // second apart, give or take the three hundredths some are off by.
    expect(await track.computeDuration()).toBeGreaterThan(0.56);

    // Read back by opening it, so it is held to exactly what the player was. Nothing is blurred on
    // the player now, so any mixing of the two colors is in the file.
    await page.goto("/");
    await pickVideo(page, "snippet.mp4", "video/mp4", snippet);
    await expectUpright(page);
    expect(await colorAt(page, BLURRED)).toMatch(/^neither/);
  });
}

// ffmpeg used to start counting the selection over where the size changes, so frames from after the
// selection came out in place of its first ones.
test("a snippet of a video that changes size partway holds the frames that were selected", async ({ page }) => {
  test.setTimeout(180_000);
  await serveFfmpegCore(page);
  await page.goto("/");
  await pickVideo(page, "counted.mp4", "video/mp4", fixture("counted.mp4"));
  await expect(page.locator("#view")).toBeVisible();
  for (const [field, frame] of Object.entries({ "#inVal": "3", "#outVal": "6" })) {
    await page.locator(field).fill(frame);
    await page.locator(field).press("Enter");
  }
  const snippet = await saveExtract(page, "_video.mp4");
  const track = (await new Input({ source: new BufferSource(snippet), formats: ALL_FORMATS }).getPrimaryVideoTrack())!;
  expect((await track.computePacketStats()).packetCount).toBe(4);

  await page.goto("/");
  await pickVideo(page, "snippet.mp4", "video/mp4", snippet);
  await expect(page.locator("#view")).toBeVisible();
  // Every frame is a gray 20 levels lighter than the one before it, the first at 40.
  const gray = () => page.locator("#view").evaluate((view: HTMLCanvasElement) => view.getContext("2d")!.getImageData(36, 64, 1, 1).data[0]);
  for (const [frame, level] of [100, 120, 140, 160].entries()) {
    await seekTo(page, frame);
    await expect.poll(async () => Math.abs((await gray()) - level)).toBeLessThan(8);
  }
});

test.describe("a video in a codec this browser cannot play", () => {
  test.beforeEach(async ({ page }) => {
    // Some browsers have an HEVC decoder and some do not, so the answer the app gets is a fixed one.
    await page.addInitScript(() => {
      const ask = VideoDecoder.isConfigSupported.bind(VideoDecoder);
      VideoDecoder.isConfigSupported = (config) =>
        /^(hev1|hvc1)\./.test(config.codec) ? Promise.resolve({ supported: false, config }) : ask(config);
    });
    await page.goto("/");
  });

  async function expectRefused(page: Page): Promise<void> {
    const lines = page.locator("#emptyStage p.message-line");
    await expect(lines).toHaveCount(3);
    await expect(lines.nth(0)).toHaveText("hevc.mov cannot be opened.");
    await expect(lines.nth(1)).toContainText("This browser cannot play the video codec this file uses: HEVC");
    const helper = lines.nth(2).locator("a");
    await expect(helper).toHaveText("Encoding Helper");
    await expect(helper).toHaveAttribute("href", "https://encoding-helper.brain-bbqs.org/");
    await expect(page.locator("#view")).toBeHidden();
    await expect(page.locator("#playerControls")).toBeHidden();
    await expect(page.locator("#stageBusy")).toBeHidden();
  }

  test("is refused by name rather than opened as a blank player", async ({ page }) => {
    await pickVideo(page, "hevc.mov", "video/quicktime", HEVC);
    await expectRefused(page);
  });

  test("is refused from a URL without downloading the rest of it", async ({ page }) => {
    const url = "https://videos.test/hevc.mov";
    const ranges: (string | undefined)[] = [];
    await page.route(url, (route) => {
      ranges.push(route.request().headers()["range"]);
      return route.fulfill({ status: 200, contentType: "video/quicktime", body: HEVC });
    });
    await openUrl(page, url);
    await expectRefused(page);
    // The streaming open asks for ranges; the whole-file download it used to fall back to does not.
    expect(ranges.length).toBeGreaterThan(0);
    // Not `toEqual([])`, which a list holding only `undefined` passes.
    expect(ranges.filter((range) => range === undefined)).toHaveLength(0);
  });
});

test("a browser with no video decoder at all is named as the problem, not the file", async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, "VideoDecoder"));
  await page.goto("/");
  await pickVideo(page, "portrait.mp4", "video/mp4", PORTRAIT);
  const lines = page.locator("#emptyStage p.message-line");
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0)).toHaveText("portrait.mp4 cannot be opened.");
  await expect(lines.nth(1)).toContainText("This browser cannot play any video in this app");
  // Nor is anyone sent to re-encode it.
  await expect(page.locator("#emptyStage a")).toHaveCount(0);
  await expect(page.locator("#view")).toBeHidden();
});
