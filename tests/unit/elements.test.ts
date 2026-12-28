// @vitest-environment jsdom
// index.html and the element lookups agree both ways: every id main.ts looks up is in the page, and
// every id in the page is looked up (or pointed at from inside the page), so markup and wiring
// cannot drift apart unnoticed.
import { getShellElements } from "@brain-bbqs/ui";
import { expectIdContract, readIndexHtml } from "@brain-bbqs/test-utils/vitest";
import { describe, expect, it } from "vitest";
import { DELIVERY_MODES } from "../../src/lib/delivery";
import { POSE_FILE_EXTENSIONS } from "../../src/lib/match";
import { SEX_LEVELS } from "../../src/lib/participants";
import { SELECTOR_MODES } from "../../src/lib/types";
import { getElements, SOURCE_KINDS } from "../../src/ui/elements";

function page(): Document {
  return new DOMParser().parseFromString(readIndexHtml(), "text/html");
}

/** What each button of the segmented control `id` hands to the code: its first `data-*` value. */
function segValues(id: string): (string | undefined)[] {
  return [...page().querySelectorAll<HTMLButtonElement>(`#${id} button`)].map((button) => Object.values(button.dataset)[0]);
}

describe("index.html and the element lookups", () => {
  it("agree both ways, the account menu main.ts requires included", () => {
    const contract = expectIdContract({ html: readIndexHtml(), lookups: [getElements, () => getShellElements()] });
    // getShellElements tolerates a page without the account menu; this page must have it.
    expect(contract.absent).toEqual([]);
    expect(contract.optional).toEqual(["oauthSigninBtn"]);
  });

  it("register the What's New link and modal, its heading through the dialog's aria-labelledby", () => {
    const contract = expectIdContract({ html: readIndexHtml(), lookups: [getElements, () => getShellElements()] });
    expect(contract.required).toEqual(
      expect.arrayContaining(["whats-new-button", "whats-new-modal", "whats-new-close", "whats-new-content", "whats-new-show-more"]),
    );
    expect(contract.registered).not.toContain("whats-new-modal-title");
  });

  it.each(["selbarWrap", "speedGroup"])("registers #%s, which only style.css reads", (id) => {
    const contract = expectIdContract({ html: readIndexHtml(), lookups: [getElements, () => getShellElements()] });
    expect(contract.required).toContain(id);
  });
});

// The values a control's buttons carry reach the code as plain strings, so nothing but these tests
// says the markup and the list the code checks them against are the same set.
describe("index.html's closed sets and the lists the code holds for them", () => {
  it.each([
    ["modeSeg", SELECTOR_MODES],
    ["srcSeg", SOURCE_KINDS],
    ["deliverSeg", DELIVERY_MODES],
  ] as const)("#%s offers exactly the values the code knows", (id, choices) => {
    expect(segValues(id).sort()).toEqual([...choices].sort());
  });

  it("#subjectSex offers leaving it out, then exactly the sexes the participants table can hold", () => {
    const [blank, ...options] = page().querySelectorAll<HTMLOptionElement>("#subjectSex option");
    expect(blank.value).toBe("");
    expect(options.map((option) => [option.value, option.textContent])).toEqual(Object.entries(SEX_LEVELS));
  });

  it("#slpFile accepts exactly the extensions the app routes to a pose reader", () => {
    const accept = page().querySelector("#slpFile")?.getAttribute("accept") ?? "";
    expect(accept.split(",").sort()).toEqual(Object.keys(POSE_FILE_EXTENSIONS).sort());
  });
});
