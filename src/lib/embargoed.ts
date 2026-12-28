import { ApiError, apiFetch, listedTitle, nextPagePath, type ArchiveConfig, type DandisetListResponse } from "@brain-bbqs/ember-client";
import type { ArchiveDandiset, ArchiveSource, ArchiveVideo } from "./archives";
import { isVideoAsset } from "./archives";

// The half of the browse pane that the public S3 bucket cannot answer.
//
// An embargoed dataset's manifests are listed in the public bucket but refuse anonymous reads
// (that is what the embargo is) so nothing about it can be read the way lib/archives.ts reads a
// public dataset. What a signed-in visitor owns is asked of the archive's API instead, against the
// same OAuth token the upload side already holds: which datasets they own, what is in one, and a
// signed URL for the bytes of a chosen video.
//
// Under `?sandbox` this is the whole pane rather than half of it: the sandbox's datasets are in no
// bucket this app lists, so its public datasets are read the same way (see listPublicDandisets and
// listApiVideos), just without a token.

interface DandisetOwner {
  username?: string;
}

/** Pages read while listing every public dandiset before the walk gives up, at the page size below. */
const MAX_PUBLIC_LIST_PAGES = 50;
const PUBLIC_LIST_PAGE_SIZE = 1000;

/**
 * Every dandiset identifier the archive will hand an anonymous caller: the authoritative set of
 * what is actually public. lib/archives.ts finds *candidate* datasets by listing the public S3
 * bucket, but a dataset embargoed against everyone but its owner is listed there too, indistinguishable
 * from a public one, because reading its manifest does not reliably fail the way an embargo is meant
 * to enforce. The archive's own API is the one place that actually enforces the embargo: called with
 * no token, exactly as a signed-out visitor would be, it only ever returns what is genuinely public,
 * so a bucket candidate is trusted only once its identifier turns up here too.
 */
export async function listPublicDandisetIds(cfg: ArchiveConfig, signal?: AbortSignal): Promise<Set<string>> {
  return new Set((await listPublicDandisets(cfg, signal)).map((d) => d.id));
}

/**
 * The same anonymous listing, as browse rows: what the pane lists in place of the bucket's
 * candidates under `?sandbox`. Each row carries its title from the listing, so nothing is read from
 * a manifest to name it, and names the draft, which is the version its file list is read from (see
 * listApiVideos).
 */
export async function listPublicDandisets(cfg: ArchiveConfig, signal?: AbortSignal): Promise<ArchiveDandiset[]> {
  const anonymous: ArchiveConfig = { ...cfg, accessToken: "" };
  const datasets: ArchiveDandiset[] = [];
  let path: string | null = `/dandisets/?page_size=${PUBLIC_LIST_PAGE_SIZE}`;
  for (let page = 0; path && page < MAX_PUBLIC_LIST_PAGES; page++) {
    if (signal?.aborted) throw new Error("Listing cancelled.");
    const body: DandisetListResponse = (await apiFetch<DandisetListResponse>(anonymous, path)) ?? {};
    for (const d of body.results ?? []) {
      datasets.push({ id: d.identifier, version: "draft", manifestBytes: 0, embargoed: false, name: listedTitle(d) });
    }
    path = nextPagePath(cfg, body.next);
  }
  return datasets;
}

/**
 * Whether `username` appears in the dandiset's own owner list.
 *
 * `?user=me` is not enough to answer this. The archive resolves it through object permissions, and
 * a superuser holds those globally, so an EMBER or BBQS admin gets back every embargoed dataset in
 * the archive, not the ones they are actually listed against. The owner list is the archive's own
 * record of who a dataset belongs to, so that is what is read.
 */
async function isListedOwner(cfg: ArchiveConfig, identifier: string, username: string): Promise<boolean> {
  const owners = await apiFetch<DandisetOwner[]>(cfg, `/dandisets/${identifier}/users/`);
  return (owners ?? []).some((owner) => owner.username === username);
}

/** The signed-in account's own datasets, embargoed ones included, in one page of the archive's
 * maximum size, which comfortably covers any one person's, so further pages are never followed. */
const OWNED_DANDISETS_PATH = "/dandisets/?user=me&embargoed=true&page_size=1000";

/** A dataset the signed-in account owns, as the upload destination list shows it. */
export interface OwnedDandiset {
  identifier: string;
  title: string;
  embargoed: boolean;
}

/** Every dataset the signed-in account owns: where an upload may go. Whether a clip fits one is asked
 * of the dataset once it is picked, and whether it may be written to is the archive's to enforce. */
export async function listOwnedDandisets(cfg: ArchiveConfig): Promise<OwnedDandiset[]> {
  const resp = await apiFetch<DandisetListResponse>(cfg, OWNED_DANDISETS_PATH);
  return (resp?.results ?? []).map((d) => ({
    identifier: d.identifier,
    title: listedTitle(d),
    // One that is being released (UNEMBARGOING) is not public yet either.
    embargoed: d.embargo_status !== "OPEN",
  }));
}

/**
 * The embargoed datasets `username` is listed as an owner of.
 *
 * Fails closed throughout: with no username to check against, and for any dataset whose owner list
 * cannot be read, nothing is offered. Someone else's embargoed data is not a thing to show on a
 * guess.
 */
export async function listOwnedEmbargoedDandisets(cfg: ArchiveConfig, username: string): Promise<ArchiveDandiset[]> {
  if (!username) return [];
  const resp = await apiFetch<DandisetListResponse>(cfg, OWNED_DANDISETS_PATH);
  const candidates = (resp?.results ?? [])
    .filter((d) => d.embargo_status === "EMBARGOED")
    .map((d) => ({
      id: d.identifier,
      // An embargoed dataset has nothing published, so the draft is the only version there is.
      version: "draft",
      // No manifest is read for it, so there is no manifest size to report.
      manifestBytes: 0,
      embargoed: true,
      name: listedTitle(d),
    }));

  const owned = await Promise.all(
    candidates.map((d) =>
      isListedOwner(cfg, d.id, username).catch((e: unknown) => {
        console.warn(`Could not read the owners of dandiset ${d.id}:`, e);
        return false;
      }),
    ),
  );
  return candidates.filter((_, i) => owned[i]).sort((a, b) => a.id.localeCompare(b.id));
}

interface AssetListItem {
  asset_id?: string;
  path?: string;
  size?: number;
}

interface AssetListResponse {
  results?: AssetListItem[];
  next?: string | null;
}

/** Asset pages read for one dataset before the walk gives up, at the page size below. */
const MAX_ASSET_PAGES = 20;
const ASSET_PAGE_SIZE = 1000;

/**
 * Every video in one dataset's draft, from the API's asset listing: an embargoed dataset's, or under
 * `?sandbox` any dataset's (`embargoed` false, read without a token by a signed-out visitor).
 *
 * `metadata=false` keeps the response to the identifier, path and size of each asset, which is all
 * a list of videos needs; asking for each asset's full metadata would multiply the payload for
 * nothing. The listing has no `encodingFormat` either way, so what counts as video here is decided
 * by the file's own extension.
 */
export async function listApiVideos(
  cfg: ArchiveConfig,
  dandisetId: string,
  { embargoed = true, signal }: { embargoed?: boolean; signal?: AbortSignal } = {},
): Promise<ArchiveVideo[]> {
  const videos: ArchiveVideo[] = [];
  let path: string | null = `/dandisets/${dandisetId}/versions/draft/assets/?metadata=false&page_size=${ASSET_PAGE_SIZE}`;
  for (let page = 0; path && page < MAX_ASSET_PAGES; page++) {
    if (signal?.aborted) throw new Error("Listing cancelled.");
    const body: AssetListResponse = (await apiFetch<AssetListResponse>(cfg, path)) ?? {};
    for (const asset of body.results ?? []) {
      if (!asset.asset_id || !asset.path || !isVideoAsset(asset.path)) continue;
      videos.push({
        dandisetId,
        path: asset.path,
        size: typeof asset.size === "number" ? asset.size : null,
        // The download endpoint, which is both the citable URL for the asset and the thing that
        // hands out a signed URL for its bytes (see resolveAssetStreamUrl).
        assetUrl: `${cfg.api}/assets/${asset.asset_id}/download/`,
        streamUrl: null,
        embargoed,
      });
    }
    path = nextPagePath(cfg, body.next);
  }
  return videos.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Whether `url` is this archive's own download endpoint for an asset.
 *
 * That is the address a video picked out of the browse pane is recorded against, and so the one a
 * shared link carries: it names the asset rather than its content hash, and for an embargoed file
 * it is the only one still resolving tomorrow. The bytes are somewhere else (see below) so an
 * address of this shape has to be exchanged for a bucket URL before a player can read it.
 */
export function isAssetDownloadUrl(cfg: ArchiveConfig, url: string): boolean {
  return url.startsWith(`${cfg.api}/assets/`) && /\/assets\/[^/]+\/download\/?$/.test(url);
}

/**
 * Where in the archive a linked asset sits, asked of the archive because its download URL names only
 * the asset. `dandisetId` is what the link says holds it, and is only believed if that dandiset lists
 * the asset: it may have been removed since, or the link been edited. The asset is then described
 * without one.
 */
export async function describeLinkedAsset(cfg: ArchiveConfig, assetUrl: string, dandisetId: string | null): Promise<ArchiveSource> {
  const assetId = /\/assets\/([^/]+)\/download\/?$/.exec(assetUrl)?.[1];
  if (!assetId) throw new Error("This address does not name a file in the archive.");
  const info = await apiFetch<{ path?: string; blob?: string | null }>(cfg, `/assets/${assetId}/info/`);
  if (!info?.path) throw new Error("The archive did not say where this file sits.");
  const held = dandisetId !== null && (await listsAsset(cfg, dandisetId, assetId, info.path));
  return { dandisetId: held ? dandisetId : null, path: info.path, blobId: info.blob ?? null };
}

/** Whether a dandiset's draft holds an asset, read off its own listing: the archive's per-dandiset
 * address for one asset answers for any asset at all, whichever dandiset is asked. */
async function listsAsset(cfg: ArchiveConfig, dandisetId: string, assetId: string, path: string): Promise<boolean> {
  try {
    const query = new URLSearchParams({ metadata: "false", path });
    const listing = await apiFetch<{ results?: { asset_id?: string }[] }>(cfg, `/dandisets/${dandisetId}/versions/draft/assets/?${query}`);
    return (listing?.results ?? []).some((asset) => asset.asset_id === assetId);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return false;
    throw e;
  }
}

/**
 * Turns an asset's download URL into the signed bucket URL its bytes are actually at.
 *
 * The archive answers the download endpoint with a redirect to a short-lived signed URL. The
 * browser follows that redirect itself (dropping the `Authorization` header on the way, as it
 * must, since the signature in the URL is the bucket's only accepted credential) and reports
 * where it landed as `response.url`. Only the first byte is asked for, because the point of the
 * request is the address it ends at rather than anything in the body; the player opens the file
 * again from there.
 *
 * An embargoed asset needs the token. A public one, which only comes this way under `?sandbox`, is
 * asked for with no `Authorization` header at all when signed out, as a real anonymous request.
 */
export async function resolveAssetStreamUrl(cfg: ArchiveConfig, assetUrl: string, signal?: AbortSignal): Promise<string> {
  const headers: Record<string, string> = { Range: "bytes=0-0" };
  if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;
  const resp = await fetch(assetUrl, { headers, signal });
  // Nothing reads the body; releasing it keeps the connection from being held open for a byte.
  void resp.body?.cancel().catch(() => {});
  if (!resp.ok) throw new Error(`The archive refused to hand out this file (HTTP ${resp.status}).`);
  if (!resp.url || resp.url === assetUrl) {
    throw new Error("The archive did not redirect this file to a signed URL, so it cannot be streamed.");
  }
  return resp.url;
}
