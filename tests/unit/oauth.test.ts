import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";
import { EMBER_INSTANCE } from "@brain-bbqs/ember-client";
import {
  OAUTH_CLIENT_ID,
  OAUTH_PKCE_STORAGE_KEY,
  oauth,
  SANDBOX_OAUTH_CLIENT_ID,
  SANDBOX_OAUTH_PKCE_STORAGE_KEY,
  sandboxOAuth,
} from "../../src/lib/oauth";

// jsdom's Crypto has getRandomValues but no SubtleCrypto, which the PKCE challenge needs.
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  sessionStorage.clear();
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function tokenResponse(body: unknown, ok = true, status = 200): Response {
  return { ok, status, json: () => Promise.resolve(body), text: () => Promise.resolve("") } as unknown as Response;
}

describe("startLogin", () => {
  it("redirects to the archive's authorize page with an S256 PKCE challenge", async () => {
    let navigated = "";
    await oauth.startLogin((url) => (navigated = url));
    const url = new URL(navigated);
    expect(url.origin + url.pathname).toBe(`${EMBER_INSTANCE.oauth}/authorize/`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(OAUTH_CLIENT_ID);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(url.searchParams.get("redirect_uri")).toBe(`${window.location.origin}/`);
  });

  it("stashes the verifier and state for the callback to pick up", async () => {
    let navigated = "";
    await oauth.startLogin((url) => (navigated = url));
    const pending = JSON.parse(sessionStorage.getItem(OAUTH_PKCE_STORAGE_KEY) ?? "null") as {
      verifier: string;
      state: string;
    } | null;
    expect(pending?.verifier).toBeTruthy();
    expect(pending?.state).toBe(new URL(navigated).searchParams.get("state"));
  });
});

describe("handleRedirectCallback", () => {
  it("returns null when the URL isn't a callback", async () => {
    expect(await oauth.handleRedirectCallback()).toBe(null);
  });

  it("exchanges the code for tokens and strips the OAuth params from the URL", async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(tokenResponse({ access_token: "at", refresh_token: "rt", expires_in: 3600 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    await oauth.startLogin(() => {});
    const state = (JSON.parse(sessionStorage.getItem(OAUTH_PKCE_STORAGE_KEY) ?? "{}") as { state: string }).state;
    window.history.replaceState({}, "", `/?keep=1&code=the-code&state=${state}&scope=read`);

    const tokens = await oauth.handleRedirectCallback();
    expect(tokens?.accessToken).toBe("at");
    expect(tokens?.refreshToken).toBe("rt");
    expect(tokens?.expiresAt).toBeGreaterThan(Date.now());
    // Only the OAuth params are stripped; anything else the page was opened with survives.
    expect(window.location.search).toBe("?keep=1");
    const body = String((fetchMock.mock.calls[0][1] as RequestInit).body);
    expect(new URLSearchParams(body).get("grant_type")).toBe("authorization_code");
    expect(new URLSearchParams(body).get("code_verifier")).toBeTruthy();
  });

  it("treats a corrupted pending-login stash as no pending login at all", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({ access_token: "at", expires_in: 3600 })));
    vi.stubGlobal("fetch", fetchMock);
    sessionStorage.setItem(OAUTH_PKCE_STORAGE_KEY, "{not json");
    window.history.replaceState({}, "", "/?code=the-code&state=some-state");
    expect(await oauth.handleRedirectCallback()).toBe(null);
    expect(fetchMock).not.toHaveBeenCalled();
    // Consumed either way: a corrupted stash is not left around to confuse the next callback.
    expect(sessionStorage.getItem(OAUTH_PKCE_STORAGE_KEY)).toBe(null);
  });

  it("refuses a callback whose state doesn't match the one it sent (CSRF guard)", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({ access_token: "at", expires_in: 3600 })));
    vi.stubGlobal("fetch", fetchMock);
    await oauth.startLogin(() => {});
    window.history.replaceState({}, "", "/?code=the-code&state=not-the-state");
    expect(await oauth.handleRedirectCallback()).toBe(null);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ensureFreshToken", () => {
  it("keeps a token that is not near expiry", async () => {
    const tokens = { accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 3_600_000 };
    expect(await oauth.ensureFreshToken(tokens)).toBe(tokens);
  });

  it("refreshes an expired token", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(tokenResponse({ access_token: "fresh", refresh_token: "rt2", expires_in: 3600 }))),
    );
    const refreshed = await oauth.ensureFreshToken({ accessToken: "old", refreshToken: "rt", expiresAt: Date.now() - 1 });
    expect(refreshed.accessToken).toBe("fresh");
  });

  it("keeps an expired token that has no refresh token to spend", async () => {
    const tokens = { accessToken: "at", expiresAt: Date.now() - 1 };
    expect(await oauth.ensureFreshToken(tokens)).toBe(tokens);
  });

  it("throws when the refresh is rejected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(tokenResponse({}, false, 400))),
    );
    await expect(oauth.ensureFreshToken({ accessToken: "at", refreshToken: "rt", expiresAt: 0 })).rejects.toThrow(/HTTP 400/);
  });
});

describe("revokeToken", () => {
  it("asks the archive to revoke the access token", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({})));
    vi.stubGlobal("fetch", fetchMock);
    await oauth.revokeToken({ accessToken: "at", expiresAt: Date.now() });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe(`${EMBER_INSTANCE.oauth}/revoke_token/`);
    const body = new URLSearchParams(String(init.body));
    expect(body.get("token")).toBe("at");
    expect(body.get("token_type_hint")).toBe("access_token");
    expect(body.get("client_id")).toBe(OAUTH_CLIENT_ID);
  });

  it("swallows a failure, the local state being cleared regardless", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("network down"))),
    );
    await expect(oauth.revokeToken({ accessToken: "at", expiresAt: Date.now() })).resolves.toBeUndefined();
  });
});

describe("the sign-in identity the archive knows this app by", () => {
  // A sign-in is bound to the registered application, the redirect URI and the PKCE stash's key.
  // Any drift would strand a login that is mid-redirect across a deploy, or fail every new one.
  it("keeps the registered client id and the pending-login key", () => {
    expect(OAUTH_CLIENT_ID).toBe("PjanEFNTu8cZDRvnS8aUbF5rZZyzJhwSeks9nc8X");
    expect(OAUTH_PKCE_STORAGE_KEY).toBe("clip-extractor.oauth-pkce.v1");
  });

  it("asks for no scope beyond the application's default", async () => {
    let navigated = "";
    await oauth.startLogin((url) => (navigated = url));
    expect([...new URL(navigated).searchParams.keys()].sort()).toEqual(
      ["client_id", "code_challenge", "code_challenge_method", "redirect_uri", "response_type", "state"].sort(),
    );
  });

  it("completes a login the previous release started, from the stash it left in sessionStorage", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({ access_token: "at", refresh_token: "rt", expires_in: 3600 })));
    vi.stubGlobal("fetch", fetchMock);
    // Exactly what the app's own savePendingLogin wrote before it moved into the shared client.
    sessionStorage.setItem("clip-extractor.oauth-pkce.v1", JSON.stringify({ verifier: "old-verifier", state: "old-state" }));
    window.history.replaceState({}, "", "/clips/?code=the-code&state=old-state");

    expect(await oauth.handleRedirectCallback()).toEqual({ accessToken: "at", refreshToken: "rt", expiresAt: expect.any(Number) });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${EMBER_INSTANCE.oauth}/token/`);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ "Content-Type": "application/x-www-form-urlencoded" });
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: `${window.location.origin}/clips/`,
      client_id: OAUTH_CLIENT_ID,
      code_verifier: "old-verifier",
    });
  });

  it("refreshes with the stored refresh token under the same client id", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({ access_token: "fresh", refresh_token: "rt2", expires_in: 3600 })));
    vi.stubGlobal("fetch", fetchMock);
    const before = Date.now();
    const refreshed = await oauth.ensureFreshToken({ accessToken: "old", refreshToken: "rt", expiresAt: before + 59_000 });
    expect(refreshed.accessToken).toBe("fresh");
    expect(refreshed.refreshToken).toBe("rt2");
    expect(refreshed.expiresAt).toBeGreaterThanOrEqual(before + 3_600_000);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${EMBER_INSTANCE.oauth}/token/`);
    expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
      grant_type: "refresh_token",
      refresh_token: "rt",
      client_id: OAUTH_CLIENT_ID,
    });
  });

  it("leaves a token with more than a minute to run alone", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const tokens = { accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 61_000 };
    expect(await oauth.ensureFreshToken(tokens)).toBe(tokens);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("the sandbox sign-in (`?sandbox`)", () => {
  it("keeps its own registered client id and pending-login key", () => {
    expect(SANDBOX_OAUTH_CLIENT_ID).toBe("h3l5j28tbqLma0eg2tvRLkhGonI3FVYOjQXjiDla");
    expect(SANDBOX_OAUTH_PKCE_STORAGE_KEY).toBe("clip-extractor.sandbox.oauth-pkce.v1");
  });

  it("redirects to the sandbox archive's authorize page under the sandbox client id", async () => {
    let navigated = "";
    await sandboxOAuth.startLogin((url) => (navigated = url));
    const url = new URL(navigated);
    expect(url.origin + url.pathname).toBe("https://api-dandi.sandbox.emberarchive.org/oauth/authorize/");
    expect(url.searchParams.get("client_id")).toBe(SANDBOX_OAUTH_CLIENT_ID);
    // The same bare page address production returns to.
    expect(url.searchParams.get("redirect_uri")).toBe(`${window.location.origin}/`);
    expect(sessionStorage.getItem(SANDBOX_OAUTH_PKCE_STORAGE_KEY)).not.toBe(null);
    expect(sessionStorage.getItem(OAUTH_PKCE_STORAGE_KEY)).toBe(null);
  });

  it("refreshes and revokes against the sandbox archive", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(tokenResponse({ access_token: "at", refresh_token: "rt", expires_in: 3600 })));
    vi.stubGlobal("fetch", fetchMock);
    await sandboxOAuth.ensureFreshToken({ accessToken: "old", refreshToken: "rt", expiresAt: 0 });
    await sandboxOAuth.revokeToken({ accessToken: "at", expiresAt: Date.now() });
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url]) => url)).toEqual([
      "https://api-dandi.sandbox.emberarchive.org/oauth/token/",
      "https://api-dandi.sandbox.emberarchive.org/oauth/revoke_token/",
    ]);
    for (const [, init] of calls) expect(new URLSearchParams(String(init.body)).get("client_id")).toBe(SANDBOX_OAUTH_CLIENT_ID);
  });
});
