// @vitest-environment jsdom
// Boots the real app as a returning visitor whose stored EMBER sign-in is about to expire, against a
// stubbed archive: the access token is traded in for a new one before anything else is asked of the
// archive, and the new sign-in is what is kept for the next visit.
import { TASK_FORCE_URL } from "@brain-bbqs/ember-client";
import { jsonResponse, routeFetch } from "@brain-bbqs/test-utils/vitest";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { OAUTH_CLIENT_ID } from "../../src/lib/oauth";
import { STORAGE_KEY } from "../../src/lib/settings";
import { bootMain, el } from "./helpers/mainHarness";

const ARCHIVE = "https://api-dandi.emberarchive.org";
const API = `${ARCHIVE}/api`;

/** What storage held when the archive was first asked for the datasets, which is the first thing the
 * app asks once it has a token it can use. */
let storedAtListing: string | null = null;

const archive = routeFetch([
  {
    match: `${ARCHIVE}/oauth/token/`,
    respond: () => jsonResponse({ access_token: "fresh-token", refresh_token: "fresh-refresh", expires_in: 3600 }),
  },
  { match: `${API}/users/me/`, respond: () => jsonResponse({ username: "ada", name: "Ada Lovelace" }) },
  {
    match: `${API}/dandisets/?user=me&embargoed=true&page_size=1000`,
    respond: () => {
      storedAtListing ??= localStorage.getItem(STORAGE_KEY);
      return jsonResponse({
        count: 1,
        next: null,
        previous: null,
        results: [{ identifier: "000123", draft_version: { name: "Incoming: Test Lab" }, embargo_status: "EMBARGOED" }],
      });
    },
  },
  { match: `${API}/dandisets/000123/users/`, respond: () => jsonResponse([{ username: "a-member" }]) },
  { match: TASK_FORCE_URL, respond: () => jsonResponse({ members: ["a-member"] }) },
  { match: `${API}/dandisets/000123/versions/draft/assets/`, respond: () => jsonResponse({ results: [], next: null }) },
  {
    match: `${API}/dandisets/000123/versions/draft/`,
    respond: () => jsonResponse({ name: "Incoming: Test Lab", description: "A test dataset." }),
  },
]);

// Thirty seconds left: inside the minute before expiry in which the client refreshes rather than
// sending a token that may lapse mid-request.
const stored = JSON.stringify({
  oauth: { accessToken: "stale-token", refreshToken: "stored-refresh", expiresAt: Date.now() + 30_000 },
});

let bootedAt = 0;

beforeAll(async () => {
  bootedAt = Date.now();
  await bootMain({ fetch: archive, localStorage: { [STORAGE_KEY]: stored } });
  await vi.waitFor(() => expect(el("dandisetSingle").hidden).toBe(false));
  await vi.waitFor(() => expect(archive.callsTo("/versions/draft/").length).toBe(3));
});

describe("main.ts boot with a stored sign-in about to expire", () => {
  it("trades the stored refresh token for a new sign-in, once", () => {
    const refreshes = archive.callsTo(`${ARCHIVE}/oauth/token/`);
    expect(refreshes.length).toBe(1);
    expect(Object.fromEntries(new URLSearchParams(String(refreshes[0].init?.body)))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "stored-refresh",
      client_id: OAUTH_CLIENT_ID,
    });
  });

  it("sends the new token, and never the old one, with everything it then asks of the archive", () => {
    const archiveCalls = archive.callsTo(API);
    expect(archiveCalls.map((c) => c.url.slice(API.length)).sort()).toEqual([
      "/dandisets/000123/users/",
      "/dandisets/000123/versions/draft/",
      "/dandisets/000123/versions/draft/assets/?metadata=false&page_size=1",
      "/dandisets/000123/versions/draft/assets/?path=dataset_description.json&metadata=false&page_size=100",
      "/dandisets/?user=me&embargoed=true&page_size=1000",
      "/users/me/",
    ]);
    for (const call of archiveCalls) expect(new Headers(call.init?.headers).get("Authorization")).toBe("Bearer fresh-token");
  });

  // Kept the moment it is obtained rather than whenever the settings are next saved: a refresh made
  // outside of boot (before an upload, or to open an embargoed link) has no later save to rely on.
  it("has already kept the new sign-in by the time it asks the archive for anything else", () => {
    expect((JSON.parse(storedAtListing ?? "null") as { oauth?: Record<string, unknown> } | null)?.oauth?.accessToken).toBe("fresh-token");
  });

  it("keeps the new sign-in for the next visit, in place of the old one", () => {
    const kept = (JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as { oauth?: Record<string, unknown> } | null)?.oauth;
    expect(kept?.accessToken).toBe("fresh-token");
    expect(kept?.refreshToken).toBe("fresh-refresh");
    // An hour from the refresh, as the archive said, not the thirty seconds the old one had left.
    expect(kept?.expiresAt).toBeGreaterThanOrEqual(bootedAt + 3_600_000);
  });

  it("stays signed in throughout, with the upload destination listed", () => {
    expect(el("oauthSigninBtn").hidden).toBe(true);
    expect(el("oauthSignedIn").hidden).toBe(false);
    expect(el("dandisetSingleText").textContent).toBe('Uploading directly to EMBER Dandiset 000123, "Incoming: Test Lab"');
  });
});
