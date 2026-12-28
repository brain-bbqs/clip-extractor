import type { ClipExtractorElements } from "./elements";
import { bindAccountMenu, createHumanSubjectsGate, refreshIdentity, renderAuthState, type AccountElements } from "@brain-bbqs/ui";
import {
  containsHumanSubjects,
  fetchArchiveUser,
  fetchDraftMetadata,
  listIncomingDandisets,
  resolveConfig,
  type ArchiveConfig,
  type ArchiveUser,
  type DandiInstance,
  type IncomingDandiset,
  type OAuthClient,
  type OAuthTokenSet,
  type StoredArchiveSettings,
} from "@brain-bbqs/ember-client";
import { errorMessage } from "@brain-bbqs/utils";
import { readDatasetLayout } from "../lib/datasetDescription";
import type { DeliveryMode } from "../lib/delivery";
import { listSandboxIncomingDandisets, rememberSandboxLogin } from "../lib/sandbox";
import { fakeIncomingDatasets, type TestInjection } from "../lib/testInjection";
import { stashUrlState } from "../lib/urlState";

// Who is signed in and where an upload goes: the sign-in itself, the picker of incoming datasets,
// and the human-subjects gate a flagged dataset raises. The three sit together because each reads
// the other two: the picker lists what the signed-in account owns, and the gate asks about the
// dataset the picker holds. The tokens, the account and the dataset list are held here and nowhere
// else. The rest of the page reads them through what this returns, and writes only the account, when
// it has had to resolve one itself.

/** What sign-in and the destination picker need from the page around them. */
export interface DestinationHost {
  /** The archive being signed in to and uploaded to: production's, or the sandbox's under `?sandbox`. */
  archiveInstance: DandiInstance;
  /** That archive's OAuth client. */
  oauth: OAuthClient;
  /** Whether this is `?sandbox`, whose datasets need no task force member among their owners. */
  sandbox: boolean;
  /** The `?test` plan, or null on an ordinary load. */
  testInjection: TestInjection | null;
  /** How many datasets `?test&num_datasets=` asks the picker to fake, or null when it was not given. */
  fakedDatasetCount: () => number | null;
  log: (message: string, cls?: "err" | "warn" | "") => void;
  /** Stores the page's settings, `settingsToSave()` below among them. */
  saveSettings: () => void;
  /** Writes the session into the address bar now, ahead of leaving for the archive's sign-in page. */
  writeUrl: () => void;
  /** Which side of the delivery card is on screen. */
  deliveryMode: () => DeliveryMode;
  /** Re-derives which side of the delivery card leads, which follows the sign-in and the dataset list. */
  applyDeliveryMode: () => void;
  /** Re-derives the delivery card, whose Upload button follows the destination and the gate. */
  updateDeliveryGate: () => void;
  /** Takes down the delivery card's line about the last delivery. */
  clearDeliveryOutcomes: () => void;
  /** Tells the browse pane the sign-in may have changed, which changes what it can list. */
  syncBrowsePane: () => void;
  /** Redraws the blur tool, which arrives and leaves with the human-subjects warning. */
  renderBlurTool: () => void;
}

/** Whether a clip can be added to the picked dataset: `other` is a dataset that is not a BIDS one. */
export type DestinationLayout = "checking" | "ok" | "other";

export interface Destination {
  /** The archive config calls about the picked dataset run under. */
  currentConfig: () => ArchiveConfig;
  /** Whether every auth-dependent surface should read as signed in, `?test` stand-ins included. */
  isSignedIn: () => boolean;
  renderAuthUI: () => void;
  /** Refreshes the access token first if it is near expiry. */
  ensureFreshOAuth: () => Promise<void>;
  /** Finishes a sign-in that is landing on this load. */
  resumeSignIn: () => Promise<void>;
  /** Re-lists the signed-in account's incoming datasets and redraws everything that follows them. */
  refreshDandisetOptions: () => Promise<void>;
  /** The signed-in account's tokens, or null while signed out. */
  tokens: () => OAuthTokenSet | null;
  /** The signed-in account, or null until it has been resolved. */
  user: () => ArchiveUser | null;
  /** Holds an account resolved elsewhere on the page, for a caller that could not wait for the
   * header's own lookup. */
  setUser: (user: ArchiveUser | null) => void;
  /** How many incoming datasets the picker holds. */
  datasetCount: () => number;
  /** Takes back what `settingsToSave` handed over in an earlier session. */
  restoreSettings: (settings: StoredArchiveSettings) => void;
  /** This module's share of the page's settings: the dataset last picked, and the sign-in. */
  settingsToSave: () => StoredArchiveSettings;
  /** True while a flagged dataset is in play: signed in, on the Upload side, with a dataset picked. */
  humanSubjectsFlagged: () => boolean;
  /** True while that dataset's warning has not been confirmed for this session. */
  humanSubjectsUnconfirmed: () => boolean;
  /** Whether the picked dataset's layout lets a clip be added to it. */
  destinationLayout: () => DestinationLayout;
  renderHumanSubjectsBanner: () => void;
}

/**
 * Wires the header's account menu, the destination picker and the human-subjects banner, and returns
 * what the host drives them by. Called once at boot; every listener below lives for the life of the
 * page. `account` is the shared shell's account menu, which is not among this app's own elements.
 */
export function createDestination(els: ClipExtractorElements, account: AccountElements, host: DestinationHost): Destination {
  // Authorization Code + PKCE against the EMBER archive, then the same "Incoming: " dataset
  // discovery the uploader uses: datasets the signed-in user owns whose title carries the BBQS
  // staging-dataset prefix and that a data ingest task force member co-owns (see `listIncomingDandisets`).
  let oauthTokens: OAuthTokenSet | null = null;
  // The dandiset id restored from a previous session, applied once the dropdown holds the signed-in
  // user's incoming datasets (a <select> can't carry a value before its options exist).
  let storedDandisetId = "";
  // The picker's current option list, kept around so currentConfig() can read the selected
  // dataset's embargo status without a second API round-trip.
  let currentDatasets: IncomingDandiset[] = [];
  // The signed-in account, resolved once for the header avatar and reused to name the uploader in
  // each upload's provenance record.
  let currentUser: ArchiveUser | null = null;

  function currentConfig(): ArchiveConfig {
    const selected = currentDatasets.find((d) => d.identifier === els.dandisetId.value);
    return resolveConfig(
      {
        dandisetId: els.dandisetId.value,
        oauthAccessToken: oauthTokens?.accessToken,
        embargoed: selected?.embargoed,
      },
      host.archiveInstance,
    );
  }

  /**
   * Whether every auth-dependent render should read as signed in: real tokens, or a live-smoketest
   * stand-in. `?test&signed_out` forces this false regardless of a real stored token, without touching
   * that token: it is a render-time override, not a sign-out. `?test&num_datasets=` forces it true so
   * the destination picker, the delivery toggle and the human-subjects gate can be previewed without a
   * real sign-in; `signed_out` wins if both are somehow given, since a request to look signed out is
   * the more conservative one to honor.
   */
  function isSignedIn(): boolean {
    if (host.testInjection?.signedOut) return false;
    if (host.fakedDatasetCount() !== null) return true;
    return oauthTokens !== null;
  }

  function renderAuthUI(): void {
    const signedIn = isSignedIn();
    // Also retires the pre-paint script's stand-in attribute (see configs/vite.config.ts).
    renderAuthState(account, signedIn);
    // Upload is the only thing the delivery toggle leads to, and there is nowhere to upload to while
    // signed out, so the choice is not offered at all rather than offered and then refused.
    els.deliverToggleRow.hidden = !signedIn;
  }

  // Refreshes the access token first if it's near expiry, so the config used for the request that
  // follows always carries a live token instead of one that's about to be rejected.
  async function ensureFreshOAuth(): Promise<void> {
    if (!oauthTokens) return;
    const current = oauthTokens;
    const fresh = await host.oauth.ensureFreshToken(current).catch(() => current);
    if (fresh !== current) {
      oauthTokens = fresh;
      host.saveSettings();
    }
  }

  // The destination picker has three mutually exclusive views: a plain-text status message (signed
  // out, loading, no datasets, error), plain text naming the one dataset there's nothing to choose
  // between, or a dropdown when there's an actual choice to make.
  function showDandisetView(view: "message" | "single" | "dropdown"): void {
    els.dandisetMessage.hidden = view !== "message";
    els.dandisetSingle.hidden = view !== "single";
    els.dandisetId.hidden = view !== "dropdown";
    host.updateDeliveryGate();
  }

  function setDandisetPlaceholder(text: string): void {
    els.dandisetMessage.textContent = text;
    showDandisetView("message");
  }

  function showDandisetSingle(dataset: IncomingDandiset): void {
    showDandisetView("single");
    const idCode = document.createElement("code");
    idCode.textContent = dataset.identifier;
    els.dandisetSingleText.replaceChildren("Uploading directly to EMBER Dandiset ", idCode, `, "${dataset.title}"`);
  }

  function applyDatasetList(datasets: IncomingDandiset[], unverified = 0): void {
    currentDatasets = datasets;
    if (!datasets.length) {
      // "Nothing to offer" has two very different causes: the owner check answered no (or the user
      // genuinely owns no incoming datasets), or it never answered at all. Telling someone to ask
      // for access when the check simply could not be made sends them after the wrong bug.
      setDandisetPlaceholder(
        unverified > 0
          ? "Could not check who owns your incoming datasets; datasets that cannot be verified are never offered. See the browser console for details."
          : "You have not been added to any direct-upload datasets; please reach out to the BBQS data ingest task force to request this.",
      );
      return;
    }
    // Dropdown mode always ranks options by ascending integer id, oldest dandiset first, regardless
    // of the order the archive returned them in.
    const ordered = datasets.length > 1 ? [...datasets].sort((a, b) => Number(a.identifier) - Number(b.identifier)) : datasets;
    els.dandisetId.replaceChildren(
      ...ordered.map((d) => {
        const opt = document.createElement("option");
        opt.value = d.identifier;
        opt.textContent = `(${d.identifier}) ${d.title}`;
        return opt;
      }),
    );
    const match = ordered.find((d) => d.identifier === storedDandisetId);
    const selected = match ?? ordered[0];
    // The select stays populated even while hidden (single-dataset view) so currentConfig() keeps
    // reading a real dandiset id from it.
    els.dandisetId.value = selected.identifier;
    if (datasets.length === 1) showDandisetSingle(selected);
    else showDandisetView("dropdown");
  }

  function updateViewDatasetLink(): void {
    const cfg = currentConfig();
    els.viewDatasetLink.hidden = !cfg.dandisetId;
    if (cfg.dandisetId) els.viewDatasetLink.href = `${cfg.web}/dandiset/${cfg.dandisetId}/draft`;
  }

  async function refreshDandisetOptions(): Promise<void> {
    if (!isSignedIn()) {
      currentDatasets = [];
      setDandisetPlaceholder("Please sign in to see your incoming datasets.");
      updateViewDatasetLink();
      host.applyDeliveryMode();
      host.syncBrowsePane();
      return;
    }
    // `?test&num_datasets=` fakes the destination list in place of the real listIncomingDandisets
    // call, the one EMBER API round trip a live smoketest must never make, since there is no real
    // sign-in behind it. Everything downstream of applyDatasetList (the embargo warning, the
    // human-subjects gate, the delivery toggle) is real code reading these fakes like any other list.
    const fakedDatasets = host.fakedDatasetCount();
    if (fakedDatasets !== null && host.testInjection) {
      currentUser = { username: "test-user", name: "Live Smoketest" };
      account.oauthUsername.textContent = currentUser.name;
      applyDatasetList(fakeIncomingDatasets(fakedDatasets, host.testInjection.embargoed, host.testInjection.humanSubjects));
      updateViewDatasetLink();
      host.applyDeliveryMode();
      refreshDatasetChecks();
      host.syncBrowsePane();
      return;
    }
    await ensureFreshOAuth();
    // Deliberately not awaited: the dataset listing below is the slow part visitors are waiting on,
    // and the header avatar can fill in whenever the identity call lands.
    const cfg = currentConfig();
    void refreshIdentity(account, () => fetchArchiveUser(cfg)).then((user) => {
      currentUser = user;
    });
    setDandisetPlaceholder("Loading your incoming datasets…");
    try {
      // Task force members need not have accounts on the sandbox, so it offers every "Incoming: "
      // dataset the account owns there instead (see lib/sandbox.ts).
      const { datasets, unverified } = host.sandbox
        ? await listSandboxIncomingDandisets(currentConfig())
        : await listIncomingDandisets(currentConfig());
      applyDatasetList(datasets, unverified);
    } catch (e) {
      host.log(`Could not load your datasets: ${errorMessage(e)}`, "err");
      currentDatasets = [];
      setDandisetPlaceholder("Could not load your datasets");
    }
    host.saveSettings();
    updateViewDatasetLink();
    host.applyDeliveryMode();
    refreshDatasetChecks();
    host.syncBrowsePane();
  }

  /** Finishes a sign-in that is landing on this load: the redirect back from the archive's authorize
   * page arrives as an ordinary page load carrying a `code`. Kept apart from the dataset listing that
   * follows it, so that anything needing only a token can wait for only the token (see
   * main.ts's streamUrlFor, which opens a link naming an embargoed asset). */
  async function resumeSignIn(): Promise<void> {
    const callbackTokens = await host.oauth.handleRedirectCallback().catch((e) => {
      host.log(`OAuth sign-in callback failed: ${errorMessage(e)}`, "err");
      return null;
    });
    if (callbackTokens) {
      oauthTokens = callbackTokens;
      host.saveSettings();
      renderAuthUI();
    }
  }

  bindAccountMenu(account, {
    onSignIn: () => {
      // The archive can only return to the bare page address (see lib/oauth.ts's redirect URI), so the session in the
      // bar is held here for the load that comes back: signing in to upload a clip is no way to lose
      // the clip. Written out first, since a keystroke or a nudge of a handle may still be coalesced.
      host.writeUrl();
      stashUrlState(location.search);
      void host.oauth.startLogin((url) => {
        if (host.sandbox) rememberSandboxLogin(url);
        window.location.assign(url);
      });
    },
    onSignOut: () => {
      const tokens = oauthTokens;
      oauthTokens = null;
      currentUser = null;
      host.saveSettings();
      renderAuthUI();
      if (tokens) void host.oauth.revokeToken(tokens);
      void refreshDandisetOptions();
    },
  });
  els.dandisetId.addEventListener("change", () => {
    // The completion line names a dataset, so it does not survive a change of destination.
    host.clearDeliveryOutcomes();
    updateViewDatasetLink();
    host.saveSettings();
    // Whether the warning applies is a property of the dataset, so it is re-read for the new one.
    // The re-read starts by redrawing the banner, which redraws the delivery card for the new
    // dataset with it (see the gate's own callback below), so the card is not redrawn here as well.
    refreshDatasetChecks();
  });

  // ---- Layout check ----
  // The files this app writes are BIDS ones, so they go only into a dandiset that is a BIDS dataset, or
  // still empty (see lib/datasetDescription.ts's `readDatasetLayout`).
  let layout: DestinationLayout = "ok";
  let layoutSeq = 0;

  /** Re-reads how the selected dataset is laid out. One that cannot be read is let through here, since
   * the upload asks again before it sends anything, and says there what went wrong. */
  async function refreshLayout(): Promise<void> {
    const seq = ++layoutSeq;
    const cfg = currentConfig();
    // The fake datasets of `?test&num_datasets=` are not in any archive to ask about.
    if (!cfg.dandisetId || !oauthTokens || host.fakedDatasetCount() !== null) {
      layout = "ok";
      host.updateDeliveryGate();
      return;
    }
    layout = "checking";
    host.updateDeliveryGate();
    let found: DestinationLayout = "ok";
    try {
      if ((await readDatasetLayout(cfg)) === "other") found = "other";
    } catch (e) {
      host.log(`Could not check how the selected dataset is laid out: ${errorMessage(e)}`, "warn");
    }
    if (seq !== layoutSeq) return;
    layout = found;
    host.updateDeliveryGate();
  }

  /** Re-reads what decides whether the selected dataset can be uploaded to. */
  function refreshDatasetChecks(): void {
    void refreshLayout();
    void refreshHumanSubjectsGate();
  }

  // ---- Human-subjects gate (mirrors bbqs-uploader) ----
  // A dataset holding recordings of people is flagged by admins in its draft description (see
  // `containsHumanSubjects`). Picking one as the upload destination raises the same warning the uploader
  // raises, holds the Upload button until it is confirmed, and brings out the blur tool
  // (main.ts withholds it for a video that is on EMBER already), which is what makes the "properly
  // de-identified" the warning asks for something that can be done here.

  // Whether the selected dataset's draft description carries the marker phrase. The gate keeps the
  // dandiset ids already confirmed this session, so flipping between datasets does not demand
  // re-confirming one already confirmed, and redraws the blur tool and the delivery gate whenever its
  // banner changes (its "I confirm" click included). The counter guards the fetch, so a slow answer
  // cannot apply to a newer selection.
  let humanSubjectsRequired = false;
  let humanSubjectsRefreshSeq = 0;
  const humanSubjectsGate = createHumanSubjectsGate(
    {
      banner: els.humanSubjectsBanner,
      unconfirmed: els.humanSubjectsUnconfirmed,
      confirmBtn: els.humanSubjectsConfirmBtn,
      confirmed: els.humanSubjectsConfirmed,
    },
    () => {
      // The blur tool, where main.ts offers it, arrives with the warning, and leaves with it unless something has been blurred.
      host.renderBlurTool();
      host.updateDeliveryGate();
    },
  );

  /** True while a flagged dataset is actually in play: signed in, on the Upload side, with a dataset
   * picked. Saving a selection to a computer sends nothing anywhere, so the warning about what may be
   * uploaded to that dataset has nothing to say about it. */
  function humanSubjectsFlagged(): boolean {
    return humanSubjectsRequired && isSignedIn() && host.deliveryMode() === "upload" && els.dandisetId.value !== "";
  }

  /** True while that dataset's warning has not been confirmed for this session. */
  function humanSubjectsUnconfirmed(): boolean {
    return humanSubjectsFlagged() && humanSubjectsGate.isBlocking(els.dandisetId.value);
  }

  /** Hidden for an ordinary dataset, the full warning with its "I confirm" for an unconfirmed flagged
   * one, or a slimmed "confirmed" notice once confirmed. */
  function renderHumanSubjectsBanner(): void {
    humanSubjectsGate.render(els.dandisetId.value, humanSubjectsFlagged());
  }

  /**
   * Re-resolves whether the selected dataset needs the gate, by reading the marker phrase out of its
   * draft description. While the fetch is in flight the banner is hidden and the gate open; if the
   * fetch fails the gate deliberately stays open too (the marker is a best-effort convention, and
   * holding every upload on a transient metadata hiccup would be worse) with a warning left in the
   * console.
   */
  async function refreshHumanSubjectsGate(): Promise<void> {
    const seq = ++humanSubjectsRefreshSeq;
    humanSubjectsRequired = false;
    renderHumanSubjectsBanner();
    // The fake datasets from `?test&num_datasets=&human_subjects` have no real draft description to
    // read the marker phrase out of, so the flag they were built with is applied directly instead of
    // asking fetchDraftMetadata about an id that does not exist.
    if (host.fakedDatasetCount() !== null && host.testInjection) {
      humanSubjectsRequired = host.testInjection.humanSubjects;
      renderHumanSubjectsBanner();
      return;
    }
    const cfg = currentConfig();
    if (!cfg.dandisetId || !oauthTokens) return;
    try {
      const metadata = await fetchDraftMetadata(cfg);
      if (seq !== humanSubjectsRefreshSeq) return;
      humanSubjectsRequired = containsHumanSubjects(metadata);
    } catch (e) {
      if (seq !== humanSubjectsRefreshSeq) return;
      host.log(`Could not check the selected dataset for human-subjects data: ${errorMessage(e)}`, "warn");
    }
    renderHumanSubjectsBanner();
  }

  // ---- What the rest of the page reads and stores ----
  function restoreSettings(settings: StoredArchiveSettings): void {
    if (settings.dandisetId) storedDandisetId = settings.dandisetId;
    if (settings.oauth) oauthTokens = settings.oauth;
  }

  function settingsToSave(): StoredArchiveSettings {
    // The picker is empty whenever it has no options yet (signed out, or still loading), which is not
    // the same as "no dataset chosen". Keep the last known id instead of blanking it.
    const selected = els.dandisetId.value.trim();
    if (selected) storedDandisetId = selected;
    return { dandisetId: storedDandisetId, oauth: oauthTokens ?? undefined };
  }

  return {
    currentConfig,
    isSignedIn,
    renderAuthUI,
    ensureFreshOAuth,
    resumeSignIn,
    refreshDandisetOptions,
    tokens: () => oauthTokens,
    user: () => currentUser,
    setUser: (user) => {
      currentUser = user;
    },
    datasetCount: () => currentDatasets.length,
    restoreSettings,
    settingsToSave,
    humanSubjectsFlagged,
    humanSubjectsUnconfirmed,
    destinationLayout: () => layout,
    renderHumanSubjectsBanner,
  };
}
