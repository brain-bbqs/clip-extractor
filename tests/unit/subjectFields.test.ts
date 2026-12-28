// @vitest-environment jsdom
// The delivery card's subject fields against the real index.html, driven the way a visitor would.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readIndexHtml } from "@brain-bbqs/test-utils/vitest";
import { getElements, type ClipExtractorElements } from "../../src/ui/elements";
import type { Species } from "../../src/lib/species";
import { createSubjectFields, type SubjectFields } from "../../src/ui/subjectFields";

let els: ClipExtractorElements;
let fields: SubjectFields;
let page: { sourcePath: string | null; unread: boolean; busy: boolean };
const changed = vi.fn<() => void>();
const archiveSpecies = vi.fn<() => Promise<Species[]>>();

beforeEach(() => {
  document.body.innerHTML = new DOMParser().parseFromString(readIndexHtml(), "text/html").body.innerHTML;
  els = getElements();
  page = { sourcePath: null, unread: false, busy: false };
  changed.mockReset();
  changed.mockImplementation(() => fields.render());
  archiveSpecies.mockReset();
  archiveSpecies.mockResolvedValue([]);
  fields = createSubjectFields(els, {
    sourcePath: () => page.sourcePath,
    sourceUnread: () => page.unread,
    busy: () => page.busy,
    archiveSpecies,
    changed,
  });
  fields.render();
});

function type(field: HTMLInputElement | HTMLSelectElement, value: string): void {
  field.value = value;
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("the subject fields", () => {
  it("offer the sex and the species only once there is a subject to say them of", () => {
    expect([els.subjectId.disabled, els.subjectSex.disabled, els.subjectSpecies.disabled]).toEqual([false, true, true]);
    type(els.subjectId, "M01");
    expect([els.subjectSex.disabled, els.subjectSpecies.disabled]).toEqual([false, false]);
    type(els.subjectId, "--");
    expect([els.subjectSex.disabled, els.subjectSpecies.disabled]).toEqual([true, true]);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["M01", ""],
    [" sub-M01 ", ""],
    ["mouse 1", "Saved as sub-mouse1"],
    ["Sub-M01", "Saved as sub-M01"],
    ["--", "This does not name a subject, so it counts as not given."],
  ])("answers %j with %j", (typed, note) => {
    type(els.subjectId, typed);
    expect(els.subjectNote.textContent).toBe(note);
  });

  it("say nothing under the fields unless a typed ID comes down to something else", () => {
    expect(els.subjectNote.hidden).toBe(true);
    type(els.subjectId, "mouse 1");
    expect(els.subjectNote.hidden).toBe(false);
    type(els.subjectId, "");
    expect(els.subjectNote.hidden).toBe(true);
  });

  it("mark each field that cannot be set, for as long as it cannot, with the reason on hover", () => {
    const signs = (): (string | null)[] =>
      [els.subjectIdLocked, els.subjectSexLocked, els.subjectSpeciesLocked].map((sign) => (sign.hidden ? null : sign.title));
    expect(signs()).toEqual([null, "Needs a subject ID first.", "Needs a subject ID first."]);
    type(els.subjectId, "M01");
    expect(signs()).toEqual([null, null, null]);
    page.sourcePath = "sub-01/ses-02/mice.mp4";
    fields.render();
    expect(signs()).toEqual(["Set by the video's path on EMBER, so it cannot be changed here.", null, null]);
    expect(els.subjectIdLocked.getAttribute("aria-label")).toBe(els.subjectIdLocked.title);
    page.sourcePath = null;
    fields.render();
    expect(signs()).toEqual([null, "Needs a subject ID first.", "Needs a subject ID first."]);
  });

  it("take no ID for a video whose own the archive would not give", () => {
    page.unread = true;
    fields.render();
    expect(els.subjectId.readOnly).toBe(true);
    expect(els.subjectIdLocked.hidden).toBe(false);
    for (const sign of [els.subjectIdLocked, els.subjectSexLocked, els.subjectSpeciesLocked]) {
      expect(sign.title).toContain("Reload the page to ask again");
    }
    page.unread = false;
    fields.render();
    expect(els.subjectId.readOnly).toBe(false);
    expect(els.subjectIdLocked.hidden).toBe(true);
  });

  it("hold still while a delivery runs", () => {
    type(els.subjectId, "M01");
    page.busy = true;
    fields.render();
    expect([els.subjectId.disabled, els.subjectSex.disabled, els.subjectSpecies.disabled]).toEqual([true, true, true]);
  });

  it("show the subject the archive has the video under, and let nobody type over it", () => {
    page.sourcePath = "sub-01/ses-02/mice.mp4";
    fields.render();
    expect(els.subjectId.value).toBe("01");
    expect(els.subjectId.readOnly).toBe(true);
    expect(els.subjectSex.disabled).toBe(false);

    // The next video names no subject, so this one's must not stay behind as though it had been typed.
    page.sourcePath = null;
    fields.render();
    expect(els.subjectId.value).toBe("");
    expect(els.subjectId.readOnly).toBe(false);
  });

  it("clear together", () => {
    type(els.subjectId, "M01");
    type(els.subjectSex, "F");
    type(els.subjectSpecies, "Mus musculus");
    fields.clear();
    expect([els.subjectId.value, els.subjectSex.value, els.subjectSpecies.value]).toEqual(["", "", ""]);
  });
});

describe("the species suggested", () => {
  const FALLBACK = ["Mus musculus", "Rattus norvegicus", "Homo sapiens", "Macaca mulatta", "Danio rerio", "Drosophila melanogaster"];
  const suggested = (): string[] => Array.from(els.speciesNames.options, (option) => option.value);
  const use = (field: HTMLElement): boolean => field.dispatchEvent(new Event("focus"));

  it("gain the archive's own the first time a field is used, without repeating any", async () => {
    archiveSpecies.mockResolvedValue([
      { latin: "mus musculus", common: "House mouse" },
      { latin: "Mustela putorius furo", common: "Domestic ferret" },
    ]);
    expect(suggested()).toEqual(FALLBACK);
    expect(archiveSpecies).not.toHaveBeenCalled();
    use(els.subjectId);
    await vi.waitFor(() => expect(suggested()).toEqual([...FALLBACK, "Mustela putorius furo"]));
    expect(els.speciesNames.options[FALLBACK.length].label).toBe("Domestic ferret");
    use(els.subjectSpecies);
    expect(archiveSpecies).toHaveBeenCalledTimes(1);
  });

  it("stay the page's own while the archive does not answer, which is asked again on the next use", async () => {
    archiveSpecies.mockRejectedValueOnce(new Error("down"));
    use(els.subjectId);
    await vi.waitFor(() => expect(archiveSpecies).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(suggested()).toEqual(FALLBACK);
    archiveSpecies.mockResolvedValue([{ latin: "Callithrix jacchus", common: "" }]);
    use(els.subjectSpecies);
    await vi.waitFor(() => expect(suggested()).toEqual([...FALLBACK, "Callithrix jacchus"]));
  });
});

describe("what the fields give the participants table", () => {
  it("is nothing while they are blank, and nothing without a subject", () => {
    expect(fields.details()).toBeNull();
    type(els.subjectSex, "F");
    type(els.subjectSpecies, "Mus musculus");
    expect(fields.details()).toBeNull();
  });

  it("is the subject alone once an ID is typed, and whatever else is filled in", () => {
    type(els.subjectId, "M01");
    expect(fields.details()).toEqual({ sex: null, species: null });
    type(els.subjectSex, "F");
    type(els.subjectSpecies, " Mus musculus ");
    expect(fields.details()).toEqual({ sex: "F", species: "Mus musculus" });
  });

  it("is nothing for a subject the archive already names, until something is said about it", () => {
    page.sourcePath = "sub-01/mice.mp4";
    fields.render();
    expect(fields.details()).toBeNull();
    type(els.subjectSex, "M");
    expect(fields.details()).toEqual({ sex: "M", species: null });
  });
});
