// @vitest-environment jsdom
// Boots the real app signed in with four incoming datasets to choose between, against a stubbed
// archive, and picks a different one in the destination dropdown: the link, the stored choice, the
// embargo warning and the human-subjects warning all follow the dataset that is now picked.
import { TASK_FORCE_URL } from "@brain-bbqs/ember-client";
import { jsonResponse, routeFetch } from "@brain-bbqs/test-utils/vitest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { STORAGE_KEY } from "../../src/lib/settings";
import { bootMain, el } from "./helpers/mainHarness";

const API = "https://api-dandi.emberarchive.org/api";

/** Staging datasets that differ in what the upload card warns about: one ordinary, one flagged as holding
 * recordings of people, one that is no longer embargoed, and one that is not laid out as BIDS. */
const DATASETS: { identifier: string; name: string; embargo_status: string; description: string; files?: string[] }[] = [
  { identifier: "000123", name: "Incoming: Test Lab", embargo_status: "EMBARGOED", description: "A test dataset." },
  { identifier: "000456", name: "Incoming: Clinic", embargo_status: "EMBARGOED", description: "Gait recordings. CONTAINS HUMAN SUBJECTS." },
  { identifier: "000789", name: "Incoming: Released", embargo_status: "OPEN", description: "A dataset that has been released." },
  {
    identifier: "000990",
    name: "Incoming: Own Layout",
    embargo_status: "EMBARGOED",
    description: "Folders of its own.",
    files: ["mouse1/day1.mp4"],
  },
];

/** Datasets whose file listing waits for a promise, and ones whose listing the archive refuses. */
const held = new Map<string, Promise<void>>();
const unreadable = new Set<string>();

const archive = routeFetch([
  { match: TASK_FORCE_URL, respond: () => jsonResponse({ members: ["a-member"] }) },
  { match: `${API}/users/me/`, respond: () => jsonResponse({ username: "ada", name: "Ada Lovelace" }) },
  {
    match: `${API}/dandisets/?user=me&embargoed=true&page_size=1000`,
    respond: () =>
      jsonResponse({
        count: DATASETS.length,
        next: null,
        previous: null,
        results: DATASETS.map((d) => ({ identifier: d.identifier, draft_version: { name: d.name }, embargo_status: d.embargo_status })),
      }),
  },
  ...DATASETS.flatMap((d) => [
    { match: `${API}/dandisets/${d.identifier}/users/`, respond: () => jsonResponse([{ username: "a-member" }]) },
    {
      match: `${API}/dandisets/${d.identifier}/versions/draft/assets/`,
      respond: async () => {
        await held.get(d.identifier);
        if (unreadable.has(d.identifier)) return new Response("no", { status: 403 });
        return jsonResponse({ results: (d.files ?? []).map((path) => ({ asset_id: "a1", path })), next: null });
      },
    },
    {
      match: `${API}/dandisets/${d.identifier}/versions/draft/`,
      respond: () => jsonResponse({ name: d.name, description: d.description }),
    },
  ]),
]);

const stored = JSON.stringify({ oauth: { accessToken: "stored-token", expiresAt: Date.now() + 3_600_000 } });

/** Picks `identifier` in the destination dropdown, the way choosing an option does. */
function pick(identifier: string): void {
  const select = el<HTMLSelectElement>("dandisetId");
  select.value = identifier;
  select.dispatchEvent(new Event("change"));
}

/** How many times the archive has been asked for `identifier`'s draft description. */
function draftReads(identifier: string): number {
  return archive.callsTo(`${API}/dandisets/${identifier}/versions/draft/`).filter((call) => call.url.endsWith("/draft/")).length;
}

function storedDandisetId(): unknown {
  return (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as { dandisetId?: unknown } | null)?.dandisetId;
}

beforeAll(async () => {
  await bootMain({ fetch: archive, localStorage: { [STORAGE_KEY]: stored } });
  await vi.waitFor(() => expect(el("dandisetId").hidden).toBe(false));
  await vi.waitFor(() => expect(draftReads("000123")).toBe(1));
});

describe("main.ts, picking a different upload destination", () => {
  it("starts on the first dataset, with nothing to warn about", () => {
    const select = el<HTMLSelectElement>("dandisetId");
    expect([...select.options].map((o) => o.value)).toEqual(["000123", "000456", "000789", "000990"]);
    expect(select.value).toBe("000123");
    expect(el("uploadPane").hidden).toBe(false);
    expect(el("viewDatasetLink").getAttribute("href")).toBe("https://dandi.emberarchive.org/dandiset/000123/draft");
    expect(el("humanSubjectsBanner").hidden).toBe(true);
    expect(el("dandisetEmbargoError").hidden).toBe(true);
  });

  it("points the dataset link at the new pick and remembers it for the next visit", () => {
    pick("000456");
    expect(el("viewDatasetLink").getAttribute("href")).toBe("https://dandi.emberarchive.org/dandiset/000456/draft");
    expect(storedDandisetId()).toBe("000456");
  });

  it("re-reads the human-subjects flag for the new pick, and raises the warning that dataset carries", async () => {
    pick("000456");
    await vi.waitFor(() => expect(el("humanSubjectsBanner").hidden).toBe(false));
    expect(draftReads("000456")).toBeGreaterThanOrEqual(1);
    // Awaiting confirmation, since nobody has confirmed this dataset in this session.
    expect(el("humanSubjectsUnconfirmed").hidden).toBe(false);
    expect(el("dandisetEmbargoError").hidden).toBe(true);
  });

  it("says so when the new pick is not embargoed, and drops the warning the last one carried", async () => {
    pick("000789");
    expect(el("dandisetEmbargoError").hidden).toBe(false);
    await vi.waitFor(() => expect(draftReads("000789")).toBe(1));
    await vi.waitFor(() => expect(el("humanSubjectsBanner").hidden).toBe(true));
    expect(el("viewDatasetLink").getAttribute("href")).toBe("https://dandi.emberarchive.org/dandiset/000789/draft");
    expect(storedDandisetId()).toBe("000789");
  });

  it("says so when the new pick holds files and is not a BIDS dataset", async () => {
    pick("000990");
    await vi.waitFor(() => expect(el("dandisetLayoutError").hidden).toBe(false));
    expect(el("dandisetEmbargoError").hidden).toBe(true);
  });

  it("drops an answer about the layout that comes in after another dataset is picked", async () => {
    let answer = (): void => {};
    held.set("000990", new Promise((resolve) => (answer = () => resolve())));
    pick("000990");
    expect(el("dandisetLayoutError").hidden).toBe(true);
    expect(el("uploadStatus").textContent).not.toContain("not laid out");
    pick("000123");
    answer();
    held.clear();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(el("dandisetLayoutError").hidden).toBe(true);
  });

  it("does not call a dataset something other than BIDS because it could not be read", async () => {
    unreadable.add("000990");
    const asked = archive.callsTo("/000990/versions/draft/assets/").length;
    pick("000990");
    await vi.waitFor(() => expect(archive.callsTo("/000990/versions/draft/assets/").length).toBeGreaterThan(asked));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(el("dandisetLayoutError").hidden).toBe(true);
    unreadable.clear();
  });

  it("clears the warnings on the way back to the ordinary dataset", async () => {
    pick("000123");
    expect(el("dandisetEmbargoError").hidden).toBe(true);
    expect(el("dandisetLayoutError").hidden).toBe(true);
    await vi.waitFor(() => expect(draftReads("000123")).toBe(3));
    expect(el("humanSubjectsBanner").hidden).toBe(true);
    expect(storedDandisetId()).toBe("000123");
  });
});
