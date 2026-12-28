import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { expect, type Page } from "@playwright/test";
import { seedSignedIn } from "@brain-bbqs/test-utils/playwright";
import { STORAGE_KEY } from "../../src/lib/settings";

// Shared scaffolding for the upload specs: a stubbed archive (so nothing leaves the browser) and a
// synthesized video (so no binary video fixture has to be committed).

/** The app's own version, which every delivery signs its `dataset_description.json` files with. */
export const APP_VERSION = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string })
  .version;

/** Frames to draw for a clip that will be paired with the `.slp` fixture: it labels frames 0-29, so
 * the recording has to still cover them after the recorder drops one or two. */
export const SLP_CLIP_FRAMES = 40;

// Where lib/ffmpeg.ts fetches ffmpeg.wasm's ~32MB core from, and the copy of it `npm ci` already put
// in node_modules (the `@ffmpeg/core` devDependency exists for exactly this). That devDependency is
// pinned to the exact version lib/ffmpeg.ts fetches, since the app checks these bytes against the
// same SHA-256 digests it holds the CDN's to and refuses anything else.
const FFMPEG_CORE_PATTERN = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@*/dist/esm/*";
const FFMPEG_CORE_DIR = fileURLToPath(new URL("../../node_modules/@ffmpeg/core/dist/esm/", import.meta.url));

/**
 * Serves ffmpeg.wasm's core off disk instead of the CDN, so a spec can drive a real snippet encode.
 *
 * Snippet extraction from local bytes goes through ffmpeg.wasm (see lib/extract.ts), whose core the
 * app deliberately does not bundle. Fetching it from jsdelivr mid-test would make the suite depend on
 * a third-party CDN being up and reachable; routing it to the copy npm already installed keeps the
 * encode real and the test hermetic.
 */
export async function serveFfmpegCore(page: Page): Promise<void> {
  await page.route(FFMPEG_CORE_PATTERN, (route) => {
    const name = new URL(route.request().url()).pathname.split("/").pop()!;
    // Only the two files lib/ffmpeg.ts asks for; anything else is a mistake worth failing on.
    if (!/^ffmpeg-core\.(js|wasm)$/.test(name)) return route.abort();
    route.fulfill({
      status: 200,
      contentType: name.endsWith(".wasm") ? "application/wasm" : "text/javascript",
      body: readFileSync(join(FFMPEG_CORE_DIR, name)),
    });
  });
}

const TAR_BLOCK = 512;

/** Walks the 512-byte headers of a gzipped tar, the way `tar tf` lists it: how the save specs read
 * back what a Save actually wrote. */
export function listTar(gzipped: Buffer): { path: string; size: number; text: string; bytes: Buffer }[] {
  const tar = gunzipSync(gzipped);
  const read = (offset: number, start: number, length: number) => {
    const raw = tar.subarray(offset + start, offset + start + length);
    const end = raw.findIndex((b) => b === 0 || b === 0x20);
    return raw.subarray(0, end === -1 ? raw.length : end).toString();
  };
  const entries: { path: string; size: number; text: string; bytes: Buffer }[] = [];
  for (let offset = 0; offset + TAR_BLOCK <= tar.length && tar[offset] !== 0;) {
    const prefix = read(offset, 345, 155);
    const name = read(offset, 0, 100);
    const size = parseInt(read(offset, 124, 12), 8);
    offset += TAR_BLOCK;
    entries.push({
      path: prefix ? `${prefix}/${name}` : name,
      size,
      text: tar.subarray(offset, offset + size).toString(),
      bytes: tar.subarray(offset, offset + size),
    });
    offset += Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return entries;
}

const API = "**/api-dandi.emberarchive.org/api/**";

/** What the stubbed bucket answers every request with. A real bucket has to expose ETag to the page
 * for a browser upload to work at all (see lib/s3.ts), so the stub does too, along with answering
 * the PUT's cross-origin preflight. Exported for a spec that puts its own route in front of the
 * stub's and still has to answer the way the stub would. */
export const S3_STUB_RESPONSE = {
  status: 200,
  headers: {
    ETag: '"part-etag"',
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "PUT, POST, OPTIONS",
    "Access-Control-Allow-Headers": "*",
    "Access-Control-Expose-Headers": "ETag",
  },
  body: "",
};

export interface StubbedArchive {
  /** Asset paths the app registers, in the order it registers them. */
  registered: string[];
  /** The bytes of every part PUT to S3, in the order they are sent, so a spec can read back what
   * was actually uploaded, not just where it landed. */
  uploaded: Buffer[];
  /** Paths the stubbed dataset already holds, which a spec can add to partway. */
  files: string[];
}

/**
 * Moves the playhead onto a frame. The timeline carries no native slider to `fill()`: the playhead
 * is a marker dragged on the track, so the exact-value path is the Current readout, which is what
 * a spec that just needs to be on a known frame should drive.
 */
export async function seekTo(page: Page, frame: number): Promise<void> {
  await page.locator("#curVal").fill(String(frame));
  await page.locator("#curVal").press("Enter");
  await expect(page.locator("#curVal")).toHaveValue(String(frame));
}

/** Opens the video at `url` the way a person does: by pasting its address in. */
export async function openUrl(page: Page, url: string): Promise<void> {
  await page.locator('#srcSeg button[data-src="ember"]').click();
  await page.locator("#emberUrl").fill(url);
  await page.locator("#emberLoadBtn").click();
}

export interface StubArchiveOptions {
  /** Marks the stubbed dataset's draft description with the phrase that flags a dataset as holding
   * human-subjects data, so the warning banner and the blur tool can be driven without one. */
  humanSubjects?: boolean;
  /** Paths the stubbed dataset already holds, whichever dataset is asked about. */
  files?: string[];
  /** What each of `files` holds, for the ones a spec has the app read. */
  contents?: Record<string, string>;
}

/**
 * Stubs the archive and S3, and signs the page in with a stored token.
 * The sign-in half (the stored token, the dataset listing and the draft's description) is @brain-bbqs/test-utils' seedSignedIn, registered after the catch-all below so its
 * routes take precedence; the upload, asset and S3 routes are this app's own.
 */
export async function stubArchive(
  page: Page,
  { humanSubjects = false, contents = {}, files = Object.keys(contents) }: StubArchiveOptions = {},
): Promise<StubbedArchive> {
  const registered: string[] = [];
  const uploaded: Buffer[] = [];

  await page.route(API, (route) => {
    const url = route.request().url();
    const json = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.includes("/users/me/")) return json({ username: "ada-lovelace", name: "Ada Lovelace" });
    if (url.includes("/uploads/initialize/")) {
      const { contentSize } = JSON.parse(route.request().postData()!) as { contentSize: number };
      return json({ upload_id: "u1", parts: [{ part_number: 1, size: contentSize, upload_url: "https://s3.test/part-1" }] });
    }
    if (url.includes("/uploads/u1/complete/")) return json({ complete_url: "https://s3.test/complete", body: "<xml/>" });
    if (url.includes("/uploads/u1/validate/")) return json({ blob_id: "blob-1" });
    const read = /\/assets\/held-(\d+)\/download\//.exec(url);
    if (read) return route.fulfill({ status: 200, body: contents[files[Number(read[1])]] ?? "" });
    if (url.includes("/versions/draft/assets/")) {
      if (route.request().method() === "GET") {
        const wanted = new URL(url).searchParams.get("path");
        const held = files.filter((path) => wanted === null || path.startsWith(wanted));
        return json({ results: held.map((path) => ({ asset_id: `held-${files.indexOf(path)}`, path })), next: null });
      }
      const { metadata } = JSON.parse(route.request().postData()!) as { metadata: { path: string } };
      registered.push(metadata.path);
      return json({ asset_id: "asset-1", path: metadata.path });
    }
    return json({});
  });

  await seedSignedIn(page, {
    storageKey: STORAGE_KEY,
    extraSettings: { deliveryMode: "upload" },
    draftDescription: humanSubjects ? "Incoming staging dataset. CONTAINS HUMAN SUBJECTS." : "Incoming staging dataset.",
  });

  await page.route("https://s3.test/**", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataBuffer();
      if (body) uploaded.push(body);
    }
    return route.fulfill(S3_STUB_RESPONSE);
  });

  return { registered, uploaded, files };
}

/** Every URL the page and its workers request from here on, in order. Listened for on the context,
 * which is where Chromium reports a dedicated worker's requests, such as sleap-io.js's h5wasm one. */
export function recordRequests(page: Page): string[] {
  const urls: string[] = [];
  page.context().on("request", (request) => urls.push(request.url()));
  return urls;
}

/** Records a short VP8 clip in-page and hands its bytes back, so a spec can serve a real video from
 * a stubbed URL, or pick one into the file input (see loadRecordedVideo), without a binary fixture in
 * the repository. Base64 rather than a byte array because the bridge out of the page carries it as
 * JSON either way, and one string beats 100k numbers. */
export async function recordClipBytes(page: Page, frames = 20): Promise<Buffer> {
  const base64 = await page.evaluate(async (frames) => {
    const canvas = document.createElement("canvas");
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext("2d")!;
    const chunks: Blob[] = [];
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: "video/webm;codecs=vp8" });
    recorder.ondataavailable = (e) => chunks.push(e.data);
    recorder.start();
    for (let i = 0; i < frames; i++) {
      ctx.fillStyle = `hsl(${i * 10} 80% 50%)`;
      ctx.fillRect(0, 0, 320, 240);
      await new Promise((r) => setTimeout(r, 33));
    }
    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      recorder.stop();
    });
    const reader = new FileReader();
    return await new Promise<string>((resolve) => {
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.readAsDataURL(new Blob(chunks, { type: "video/webm" }));
    });
  }, frames);
  return Buffer.from(base64, "base64");
}

/** Records a short VP8 clip in-page and picks it into the file input, the way the specs pick a pose
 * file into its own. A synthesized video keeps a multi-megabyte fixture out of the repository.
 *
 * `frames` is how many are *drawn*; the recorder drops one or two, so a spec that pairs the clip
 * with the `.slp` fixture has to draw comfortably more than the 30 frames it labels: a clip that
 * ends before the last labeled frame is one the SLEAP card is right to refuse. */
export async function loadRecordedVideo(page: Page, filename: string, frames = 30): Promise<void> {
  const buffer = await recordClipBytes(page, frames);
  await page.locator("#videoFile").setInputFiles({ name: filename, mimeType: "video/webm", buffer });
  await expect(page.locator("#view")).toBeVisible();
}
