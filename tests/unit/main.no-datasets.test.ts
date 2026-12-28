// @vitest-environment jsdom
// Boots the real app signed in to an account that owns no dataset yet: the page says what to do about it.
import { jsonResponse, routeFetch } from "@brain-bbqs/test-utils/vitest";
import { expect, it, vi } from "vitest";
import { STORAGE_KEY } from "../../src/lib/settings";
import { bootMain, el } from "./helpers/mainHarness";

const API = "https://api-dandi.emberarchive.org/api";

it("tells an account that owns nothing how to get somewhere to upload to", async () => {
  const archive = routeFetch([
    { match: `${API}/users/me/`, respond: () => jsonResponse({ username: "ada", name: "Ada Lovelace" }) },
    { match: `${API}/dandisets/?user=me`, respond: () => jsonResponse({ results: [] }) },
  ]);
  const stored = JSON.stringify({ oauth: { accessToken: "stored-token", expiresAt: Date.now() + 3_600_000 } });
  await bootMain({ fetch: archive, localStorage: { [STORAGE_KEY]: stored } });
  await vi.waitFor(() => expect(el("dandisetMessage").textContent).toContain("You do not own any dataset on EMBER yet. Create one there"));
  expect(el("dandisetId").hidden).toBe(true);
  expect(el("dandisetSingle").hidden).toBe(true);
  expect(el("dandisetPublicNote").hidden).toBe(true);
});
