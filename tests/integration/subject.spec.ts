import { readFileSync } from "node:fs";
import { test, expect, type Page } from "./fixtures";
import { listTar, loadRecordedVideo, seekTo, stubArchive } from "./helpers";

// The delivery card's subject fields, from what is typed to what is written: the ID in every name, the
// sex and species in the participants table, and the merge into a table a dataset already has. A single
// frame is the selection throughout, because that path needs no ffmpeg.wasm.

const TABLE = "derivatives/clip-extractor/participants.tsv";
const COLUMNS = "derivatives/clip-extractor/participants.json";
const STAMP = "recording-\\d{17}";

/** Opens a locally dropped video, which no archive path names a subject for, on a described frame. */
async function describeFrame(page: Page): Promise<void> {
  await loadRecordedVideo(page, "mice.webm");
  await page.locator('#modeSeg button[data-mode="frame"]').click();
  await seekTo(page, 5);
  await page.locator("#selectionDescription").fill("A mouse, seen from above.");
}

async function exportBundle(page: Page): Promise<ReturnType<typeof listTar>> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#btnDownload").click()]);
  return listTar(readFileSync((await download.path())!));
}

/** Puts files into the stubbed dataset, along with the folders its derivatives already hold. Called
 * after `stubArchive`, so these routes come first; everything else is still answered by the stub. */
async function stubExisting(page: Page, files: Record<string, string>, subjects: string[]): Promise<void> {
  await page.route("**/versions/draft/assets/?path=*", (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")!;
    if (route.request().method() !== "GET" || !(path in files)) return route.fallback();
    return route.fulfill({ json: { results: [{ asset_id: encodeURIComponent(path), path }], next: null } });
  });
  await page.route("**/versions/draft/assets/paths/**", (route) => {
    const results = subjects.map((subject) => ({ path: `derivatives/clip-extractor/${subject}`, asset: null }));
    return route.fulfill({ json: { results, next: null } });
  });
  await page.route("**/api/assets/*/download/", (route) => {
    const [, id] = /\/assets\/([^/]+)\/download\//.exec(new URL(route.request().url()).pathname)!;
    return route.fulfill({ body: files[decodeURIComponent(id)] });
  });
}

// Asked for as soon as a subject field is used, signed in or not, so no test here reaches the archive.
test.beforeEach(async ({ page }) => {
  await page.route("**/api/search/species/", (route) =>
    route.fulfill({ json: { results: ["Mus musculus - House mouse", "Mustela putorius furo - Domestic ferret", "Unidentified"] } }),
  );
});

test("the species suggested are the page's own and then the archive's others", async ({ page }) => {
  await page.goto("/");
  await describeFrame(page);
  await expect(page.locator("#speciesNames option")).toHaveCount(6);
  await page.locator("#subjectId").fill("M01");
  await expect(page.locator("#speciesNames option")).toHaveCount(7);
  await expect(page.locator("#speciesNames option").last()).toHaveAttribute("value", "Mustela putorius furo");
  await expect(page.locator("#speciesNames option").last()).toHaveText("Domestic ferret");
});

test("an export with the subject filled in names its files after it and lists it in the participants table", async ({ page }) => {
  await page.goto("/");
  await describeFrame(page);

  // Nobody is named yet, so there is nobody for a sex or a species to belong to.
  await expect(page.locator("#subjectSex")).toBeDisabled();
  await expect(page.locator("#subjectSpecies")).toBeDisabled();
  await page.locator("#subjectId").fill("mouse 1");
  await expect(page.locator("#subjectNote")).toHaveText("Saved as sub-mouse1");
  await page.locator("#subjectSex").selectOption("Female");
  await page.locator("#subjectSpecies").fill("Mus musculus");

  const entries = await exportBundle(page);
  const paths = entries.map((entry) => entry.path);
  const stem = paths[5].slice(0, -"_image.png".length);
  expect(stem).toMatch(new RegExp(`^derivatives/clip-extractor/sub-mouse1/beh/sub-mouse1_${STAMP}$`));
  expect(paths).toEqual([
    "dataset_description.json",
    "derivatives/clip-extractor/dataset_description.json",
    "sourcedata/rawbids/dataset_description.json",
    "derivatives/clip-extractor/.bidsignore",
    "sourcedata/rawbids/.bidsignore",
    `${stem}_image.png`,
    "sourcedata/rawbids/sub-mouse1/beh/sub-mouse1_video.webm",
    "sourcedata/rawbids/sub-mouse1/beh/sub-mouse1_video.json",
    `${stem}_image.json`,
    TABLE,
    COLUMNS,
  ]);

  expect(entries[9].text).toBe("participant_id\tspecies\tsex\nsub-mouse1\tMus musculus\tF\n");
  const columns = JSON.parse(entries[10].text) as Record<string, { Description: string; Levels?: Record<string, string> }>;
  expect(Object.keys(columns)).toEqual(["participant_id", "species", "sex"]);
  expect(columns.sex.Levels).toEqual({ F: "Female", M: "Male", O: "Other" });
});

test("an upload folds its subject into the participants table the dataset already has", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page);
  const theirs = { participant_id: { Description: "Theirs" }, species: { Description: "Theirs" }, age: { Units: "week" } };
  await stubExisting(
    page,
    {
      [TABLE]: "participant_id\tage\tspecies\r\nsub-7\t12\tRattus norvegicus\r\nsub-M01\t9\tn/a\r\n",
      [COLUMNS]: JSON.stringify(theirs),
    },
    ["sub-7", "sub-M01", "sub-unknown"],
  );

  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await describeFrame(page);
  await page.locator("#subjectId").fill("sub-M01");
  await page.locator("#subjectSex").selectOption("Male");
  await page.locator("#subjectSpecies").fill("Mus musculus");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });

  // Last, once the folder it has a row for is there, table first.
  expect(registered.slice(-2)).toEqual([TABLE, COLUMNS]);
  // Every request of the stub is a single part, so the parts line up with the paths.
  const bodyOf = (path: string): string => uploaded[registered.indexOf(path)].toString();
  expect(bodyOf(TABLE)).toBe(
    [
      "participant_id\tage\tspecies\tsex",
      "sub-7\t12\tRattus norvegicus\tn/a",
      "sub-M01\t9\tMus musculus\tM",
      // An earlier delivery's folder nobody ever gave a row.
      "sub-unknown\tn/a\tn/a\tn/a",
      "",
    ].join("\n"),
  );
  expect(JSON.parse(bodyOf(COLUMNS))).toEqual({
    ...theirs,
    sex: { Description: expect.any(String), Levels: { F: "Female", M: "Male", O: "Other" } },
  });
});

test("a participants table that cannot be read stops an upload before anything goes up", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page);
  await stubExisting(page, { [TABLE]: "" }, ["sub-M01"]);
  // As Windows-1252 writes an accented name: a lone 0xFC, which UTF-8 has no character for.
  await page.route("**/api/assets/*/download/", (route) =>
    route.fulfill({ body: Buffer.from("participant_id\nsub-M\u00fcller\n", "latin1") }),
  );

  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await describeFrame(page);
  await page.locator("#subjectId").fill("M01");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText(`Upload failed: Could not read the existing ${TABLE}: it is not valid UTF-8.`, {
    timeout: 60_000,
  });
  expect(registered).toEqual([]);
  expect(uploaded).toEqual([]);
});

test("an upload leaves a participants table alone that it has nothing to add to, and says what it kept", async ({ page }) => {
  const { registered } = await stubArchive(page);
  const described = { participant_id: {}, species: {}, sex: {} };
  await stubExisting(page, { [TABLE]: "participant_id\tspecies\tsex\nsub-M01\tMus musculus\tF\n", [COLUMNS]: JSON.stringify(described) }, [
    "sub-M01",
  ]);

  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await describeFrame(page);
  await page.locator("#subjectId").fill("M01");
  await page.locator("#subjectSex").selectOption("Male");
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });

  expect(registered.filter((path) => path.includes("participants"))).toEqual([]);
  // Said on the page, by the one line that reports the upload, and gone with it.
  await expect(page.locator("#uploadStatus .status-warning")).toHaveText([
    `${TABLE} already records another sex for sub-M01; the recorded one was kept.`,
  ]);
  await page.locator("#subjectSex").selectOption("Female");
  await expect(page.locator("#uploadStatus")).toBeEmpty();
});

test("an upload that names nobody still gets its row in a participants table the dataset keeps", async ({ page }) => {
  const { registered, uploaded } = await stubArchive(page);
  const table = "participant_id\tspecies\tsex\nsub-M01\tMus musculus\tF\n";
  await stubExisting(page, { [TABLE]: table, [COLUMNS]: JSON.stringify({ participant_id: {}, species: {}, sex: {} }) }, ["sub-M01"]);

  await page.goto("/");
  await expect(page.locator("#dandisetSingleText")).toContainText("000123");
  await describeFrame(page);
  await page.locator("#btnUpload").click();
  await expect(page.locator("#uploadStatus")).toContainText("Upload complete", { timeout: 60_000 });

  // The folder this upload adds is one the table would otherwise not account for.
  expect(registered.filter((path) => path.includes("participants"))).toEqual([TABLE]);
  expect(uploaded[registered.indexOf(TABLE)].toString()).toBe(`${table}sub-unknown\tn/a\tn/a\n`);
});

test("a video from the archive shows the subject its path names, read-only", async ({ page }) => {
  await page.goto("/?test&mock_video&mock_ready&from_ember&frame");
  await expect(page.locator("#btnDownload")).toBeEnabled();
  await expect(page.locator("#subjectId")).toHaveValue("01");
  await expect(page.locator("#subjectId")).toHaveAttribute("readonly", "");
  await expect(page.locator("#subjectIdLocked")).toBeVisible();
  await expect(page.locator("#subjectIdLocked")).toHaveAttribute("title", /the video's path on EMBER/);
  await expect(page.locator("#subjectNote")).toBeHidden();

  // Named by the archive already, so there is a subject to give a species to.
  await page.locator("#subjectSpecies").fill("Danio rerio");
  const entries = await exportBundle(page);
  expect(entries[5].path).toMatch(new RegExp(`/sub-01_ses-02_${STAMP}_image\\.png$`));
  expect(entries.find((entry) => entry.path === TABLE)?.text).toBe("participant_id\tspecies\tsex\nsub-01\tDanio rerio\tn/a\n");
});

for (const [how, leave] of [
  ["closed by Change video", (page: Page) => page.locator("#btnChangeVideo").click()],
  // As the pose card's drop zone allows, which takes a video too.
  ["opened over", async () => {}],
] as const) {
  test(`what is typed about a subject goes with the video it was typed for, once that is ${how}`, async ({ page }) => {
    await page.goto("/");
    await describeFrame(page);
    await page.locator("#subjectId").fill("M01");
    await page.locator("#subjectSex").selectOption("Female");
    await page.locator("#subjectSpecies").fill("Mus musculus");

    await leave(page);
    await loadRecordedVideo(page, "another.webm");
    await expect(page.locator("#loadedSourceName")).toHaveText("another.webm");
    await expect(page.locator("#subjectId")).toHaveValue("");
    await expect(page.locator("#subjectSex")).toHaveValue("");
    await expect(page.locator("#subjectSpecies")).toHaveValue("");
  });
}
