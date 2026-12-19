# Nexus Mods V2 GraphQL API Reference

This document covers the Nexus Mods GraphQL API implementation used by NC Zoning Board: the two queries we use, the limitations of the public API, caching strategy, and known risks.

## Overview

**Endpoint:** `https://api.nexusmods.com/v2/graphql`

**Official Documentation:** https://graphql.nexusmods.com/

**Authentication:** None required. The V2 API returns only public mod data; no credentials are needed.

**Status:** ⚠️ **Technically Unsupported**

The V2 API is not officially supported by Nexus Mods. Per direct conversation with Nexus Mods staff (Pickysaurus), they intend to eventually migrate back to REST. The auto-discovery + thumbnail fetches run **entirely server-side** in [`worker/src/nexus.js`](../worker/src/nexus.js) (the Data API cron); the client-side copy that once lived in `services.js` has been removed, so the browser makes **no Nexus calls at all** — it consumes the server-built `/v1` dataset. The queries below are what the worker sends. Monitor [Nexus announcements](https://www.nexusmods.com) for any V2 retirement notices.

**Rate Limits:** No rate limits are publicly documented for V2 GraphQL, and none have been encountered in practice. For scale: the REST API's documented limits are **20,000 requests/day + 500 requests/hour**. Our 5-minute cron makes ~8 Nexus requests/run → ~96/hour (~2,300/day), comfortably under either figure.

### Nexus API v3 (REST): reviewed 2026-07-05, NOT a replacement for our discovery

Nexus published an official REST **API v3** (`https://api.nexusmods.com/v3`; OpenAPI at `https://api.nexusmods.com/openapi.yaml`; docs at <https://api-docs.nexusmods.com/>). It requires authentication (API key or OAuth JWT) and has a real stability + deprecation policy (stable endpoints get a 90-day notice). **But it does not replace what we depend on.** v3 is a mod *publishing / management* API: uploads, mod-files, versions, collections. Its only read operations are `getMod` / `getModsBatch` (by id) and `getTrendingMods`; there is **no "mods by tag" or mod-search endpoint**, and the spec surfaces no mod image/description fields. Our auto-discovery ("find every mod tagged `NCZoning`") exists **only** in V2 GraphQL, so V2 stays required and there is no v3 migration path for it today.

**Watch for:** (a) v3 gaining a mods-by-tag / search endpoint → a migration becomes possible; or (b) a V2 GraphQL retirement announcement → we'd need a new discovery mechanism (e.g. author self-registration), since v3 can't do tag discovery. Note: if we ever adopt v3, its API key must live **server-side** in the Worker cron (it can't go in the browser), which the B7 server-side move already accommodates.

## Queries Used

### 1. `modsByUid`: Thumbnail Fetch for Manual Mods

**Purpose:** Fetches featured images (`pictureUrl`, `thumbnailUrl`) for manually registered mods.

**Query:**

```graphql
query modsByUid($uids: [ID!]!, $count: Int!) {
  modsByUid(uids: $uids, count: $count) {
    nodes {
      modId
      name
      status
      pictureUrl
      thumbnailUrl
      updatedAt
    }
  }
}
```

**⚠️ `modsByUid` does NOT filter by status; the `mods` search query does.**

Measured against the live API on 2026-08-02. A deleted or hidden mod comes back from `modsByUid` looking like any other node, and only `status` says otherwise. The tag-search query returns published mods only, which is why an auto-discovered mod used to drop off the map by itself while a manually pinned one never does.

| `status` | Means | Where it comes from |
| --- | --- | --- |
| `published` | On the site | The normal case |
| `hidden` | Not visible to visitors. Author-hidden **or** staff-hidden, and the API does not distinguish them | Only the reason on the mod page says which |
| `wastebinned` | Deleted | Mod 17513 (Starfield) is a live example; its `name` also carries " - DELETED" |
| `removed` | Gone for good. The most common of these | Sampled 2026-12-20, 238 of 2000 Cyberpunk ids. Names usually carry " - DELETED" too |
| `not_published` | Unpublished, no public page | Same sample, 131 of 2000 |

`status` is a `String`, not an enum, so the values above are observed rather than exhaustive. Treat anything that is not `published` as not-published, and treat **null as published**: a missing field must never be read as evidence.

**The reason a mod is hidden is not reachable.** `Mod` has no moderation field, `moderationWarnings` requires a login ("You must be logged in to retrieve moderation warnings"), and the mod page returns 403 to a non-browser. `moderationReasons()` is readable anonymously but is only the catalogue (7 entries, including "Under review" and "DMCA investigation"), not any given mod's record.

**`updatedAt` is not "when it went away".** For a deleted mod it is the deletion; for a hidden one it can be the last real file update months earlier. `nexus_mod_status.first_seen_at` records when the sweep first saw the status, which is the only timestamp that means one thing.

Consumed by `worker/src/nexus-status.js`; see [`architecture.md`](architecture.md).

**Input Variables:**
- `uids`: Array of composite Nexus UIDs (see UID Construction below)
- `count`: **Must equal the number of UIDs requested** ⚠️

**UID Construction:**

Nexus V2 uses a composite BigInt UID format. From [`constants.js`](../assets/js/constants.js), the conversion is:

```javascript
toNexusUid(modId) {
  return (BigInt(3333) << BigInt(32)) + BigInt(modId)
}.toString()
```

Where `3333` is the game ID for Cyberpunk 2077.

**Output Fields per Node:**
- `modId`: The numeric Nexus mod ID
- `pictureUrl`: URL to the featured image (full resolution)
- `thumbnailUrl`: URL to a thumbnail version of the featured image
- `updatedAt`: ISO 8601 timestamp of the mod's last update on Nexus; used to drive the recently-updated badge

**Pagination:** Chunked into batches of `NCZ.NEXUS_BATCH_SIZE` (50), dispatched in parallel via `Promise.all`. Single large requests are silently truncated by the API even when `count` is set correctly (see Silent Result Cap below).

**⚠️ Silent Result Cap:**

The Nexus API silently truncates `modsByUid` responses for large batches:

- **Fixed 2026-03-13:** If the `count` variable is omitted, only the first 20 results are returned regardless of UID count. Mitigation: always pass `count: validIds.length`.
- **Fixed 2026-05-04:** Even with `count` set correctly, batches of ~250 UIDs return only a partial subset of nodes, manifesting as missing pin thumbnails on first page load that "self-heal" on subsequent reloads (incremental cache fills the gaps as each retry sends a smaller batch). Mitigation: chunk into 50-UID batches before dispatch. Live testing showed *residual* per-UID flakiness even at chunk sizes well below 50, so each chunk also gets a single in-flight retry of just the dropped UIDs before the result is returned. Two warnings are logged for visibility:
  - `Thumbnails: chunk dropped X/Y UIDs (...); retrying`: first attempt dropped some UIDs; will be retried automatically.
  - `Thumbnails: N UIDs still missing after retry (...); likely deleted or hidden on Nexus`: both attempts failed for these UIDs. Persistent appearance of the same UIDs across reloads indicates a stale `nexus_id` on a D1 record (mod hidden or deleted).

**Caching:** Handled server-side by the Data API cron (the browser no longer caches Nexus responses); see [Caching Strategy](#caching-strategy) below.

**Implementation:** [`fetchNexusThumbnails()` in worker/src/nexus.js](../worker/src/nexus.js)

---

### 2. `NCZoningMods` (`mods`): Auto-Discovery Query

**Purpose:** Finds all mods on Nexus Mods for Cyberpunk 2077 that have been tagged `NCZoning` by their authors. **The tag is prefill only.** A tagged mod that is neither a location nor dismissed becomes a *candidate*: it appears in the submit form's picker and in the dashboard's Candidates tab. Nothing here publishes a pin.

**Query:**

```graphql
query NCZoningMods($filter: ModsFilter!, $count: Int!, $offset: Int!) {
  mods(filter: $filter, count: $count, offset: $offset) {
    nodes {
      modId
      name
      summary
      description
      pictureUrl
      thumbnailUrl
      updatedAt
      uploader {
        name
      }
    }
    totalCount
  }
}
```

**Input Variables:**
- `filter.gameId`: `[{ value: "3333" }]` (Cyberpunk 2077)
- `filter.tag`: `[{ value: "NCZoning" }]`
- `count`: Results per page (see Pagination below)
- `offset`: Current page offset

**Output Fields per Node:**
- `modId`: Numeric Nexus mod ID
- `name`: Mod title
- `summary`: Short description; used as the pin popup description (truncated to 500 chars)
- `description`: Full mod description. No longer read for content; the block parser runs only to populate the `skipped` monitoring list
- `pictureUrl`: Featured image URL (full resolution)
- `thumbnailUrl`: Featured image thumbnail URL
- `updatedAt`: ISO 8601 timestamp of the mod's last update on Nexus; used to drive the recently-updated badge
- `uploader.name`: Nexus username of the mod author (used as first author)
- `totalCount`: Total number of mods matching the filter (used for pagination loop)

**Pagination: Offset-Based (Undocumented)**

The Nexus API does not document pagination for the `mods` query, but it supports offset-based paging:

- Page size: 50 mods per request (`NCZ.NEXUS_BATCH_SIZE`)
- Loop: `while (offset < totalCount)`
- Exit conditions:
  - `nodes.length === 0` (empty page)
  - `nodes.length < COUNT` (short final page)
  - `page` is absent from response
  - Network or parse error

**Caching:** Handled server-side by the Data API cron (the browser no longer caches Nexus responses); see [Caching Strategy](#caching-strategy) below.

**Post-Fetch Processing:**
1. A tagged mod that already has a location contributes nothing further here: its images and `updatedAt` reach the record through `nexus_cache` like every other record's
2. A tagged mod that is neither a location nor dismissed is a **candidate**, offered in the submit form's picker and the dashboard
3. `name`, `summary` (truncated to 500 characters) and `uploader.name` prefill the submit form when a candidate is selected. All three stay editable
4. `updatedAt` is served as each record's `updated_at`, from which every consumer computes recency itself: the site shows an `UPDATED` badge in the popup, sidebar and cluster flyout

> **Retired at 2.0.0.** `node.description` used to be parsed for an `[NCZoning]`
> metadata block, and a valid block published a pin with no human step. The
> parser (`parseNcZoningBlock()`) still runs, but **only** to collect the
> `skipped` list on `/v1/meta`; it never creates a record. The synthetic
> `nczoning` tag it used to prepend is gone from the served payload. Nothing
> alerts on `skipped` any more either: with the block retired, a tagged mod
> having no block is the normal case, so the list is now close to a restatement
> of the dashboard's candidates panel and is kept only as an informational field.

The function returns `{ mods, meta }` where `meta` contains image/timestamp data for registered mods that are also NCZoning-tagged. Server-side, the cron folds both channels into `nexus_cache` in one sweep ([`worker/src/nexus-cache.js`](../worker/src/nexus-cache.js)) and the materializer reads images from there, so a mod covered by the tagged query is not fetched again by `modsByUid`.

**Implementation:** [`fetchNexusTaggedMods()` in worker/src/nexus.js](../worker/src/nexus.js)

---

### 3. `modFiles` + file-contents: Archive-name Fetch (installed-mod detection)

**Purpose:** Collect the `.archive` filenames each mod ships, published on every
location record as `archives` so an in-game consumer can match them against the
player's `archive/pc/mod/` folder and detect which location mods are installed.

Two hops per mod, both **unauthenticated**, on **different hosts** from the V2
endpoint above:

**Hop 1 — `modFiles` (list a mod's downloadable files).** Endpoint:
`https://api-router.nexusmods.com/graphql` (the newer public router; the
`api.nexusmods.com/v2` endpoint does not expose `modFiles`).

```graphql
query ModFiles($modId: ID!, $gameId: ID!) {
  modFiles(modId: $modId, gameId: $gameId) { uri }
}
```

- **`modId` and `gameId` are `ID!`, not `Int!`** — pass them as strings
  (`"27618"`, `"3333"`). Passing ints returns a `variableMismatch` error.
- Returns a flat array of files (main + optional). We take every file's `uri`
  (e.g. `Atari Canyon AIO-27618-1-0-1771273179.7z`).

**Hop 2 — file contents.** Each file's contents live at **one of two hosts**,
because Nexus changed its storage scheme around mid-2026. Route by the shape of
the file's `uri`:

- **Old scheme — `uri` is the friendly filename** (`Atari Canyon AIO-27618-…-.7z`):

  ```text
  https://file-metadata.nexusmods.com/file/nexus-files-s3-meta/{gameId}/{modId}/{uri}.json
  ```

  A recursive **tree** of `{ name, type: "directory"|"file", children }` (root is
  `{ children: [...] }`). Walk it; collect every `type:"file"` whose `name` ends
  in `.archive`.

- **New scheme — `uri` is a UUID storage path** (contains `/`, e.g.
  `b9/e3/70/b9e37068-…`):

  ```text
  https://file-manifests.nexusmods.com/{uri}.json
  ```

  A **flat array** of `{ file_path, file_size, file_hashes }`. Take the basename
  of each `file_path` ending in `.archive` (e.g.
  `archive/pc/mod/Foo.archive` → `Foo.archive`).

(The friendly `uri` does *not* work on the manifest host and vice-versa — each
scheme is served by exactly one host.) We collect both **`.archive`** load files
and **`.xl`** (ArchiveXL) files — both install to `archive/pc/mod/` and are
readable by an in-game mod, and `.xl` is the only fingerprint a removal-only mod
has. CET/AMM `.json` files are NOT collected (they live in CET's sandboxed
folder, unreadable by other mods). Names are unioned across the mod's fetched
files, deduped and sorted.

**Which files we fetch:** both schemes are fetchable, so we **prefer current
categories** (`MAIN`/`OPTIONAL`/`UPDATE`), falling back to older files
(`ARCHIVED`/`OLD_VERSION`) only when a mod has no current file, and cap contents
fetches per mod (`ARCHIVE_FILES_PER_MOD`) so one mod with many optional variants
can't exhaust the run's subrequest budget. Coverage is **near-total**; the
residual `[]` are loose-file mods with no `.archive`, WIP/Dummy entries (no Nexus
page), or not-yet-filled records.

> **History:** the first cut fetched *all* files via the file-metadata host and
> got `[]` for every mod, because new-scheme (UUID) files 404 there. A second cut
> skipped UUID files (~94% coverage). The `file-manifests` host — which serves the
> new scheme — closed the gap to near-total. See
> [[NC-Zoning-Board/wiki/learnings/nexus-file-contents-two-hosts-by-scheme]].

**Output field:** `archives: string[]` on each `LocationFull` record (bare
filenames, not paths). Always present; `[]` means "not determinable / not yet
fetched", never "ships no archives".

**Caching & cadence (the load-bearing part):** archive names are near-static —
they only change on a re-upload, which bumps the mod's `updatedAt`. So the cron
caches them in KV (`dataset:v1:archives`, keyed by `nexus_id`) and refetches a
mod **only when its `updatedAt` moves**. Steady state makes **zero** archive
requests. A cold cache (or a fresh dataset) is filled **incrementally**, capped
per cron run (`ARCHIVE_MOD_BUDGET` mods / `ARCHIVE_SUBREQUEST_BUDGET`
subrequests in [`worker/src/refresh.js`](../worker/src/refresh.js)) so archive
work can never breach the Worker's 50-subrequest-per-invocation limit alongside
discovery + thumbnails.

**Error handling:** entirely **non-throwing / non-fatal**. `modFiles` returns
`{ ok:false }` on failure and a partial file-contents read marks the whole mod
`ok:false`; either way the cron leaves that mod's cached archives untouched and
retries next run — it **never** marks the dataset `discovery_stale` (unlike the
tagged-discovery query, whose failure is fatal). Archives are supplementary.

**Implementation:** `fetchModArchiveNames()` (+ `fetchModFileUris`,
`fetchArchiveNamesForFile`) in [`worker/src/nexus.js`](../worker/src/nexus.js);
budgeted refresh in [`worker/src/refresh.js`](../worker/src/refresh.js).

---

## Image Availability Limitation ⚠️

**Only the featured/header image is available via the public API, for now.**

Both `modsByUid()` and `mods()` queries return only:
- `pictureUrl`: the mod's featured image (full resolution)
- `thumbnailUrl`: a thumbnail-sized version of the same featured image

**Full mod image galleries are NOT currently accessible** without authenticated/private API access.

This limitation has been **confirmed directly with Nexus Mods staff (Pickysaurus)**. Per Pickysaurus, featured image only is a "for now" limitation: full mod image galleries may be added to the public API in the future.

**Current design implication:** The UI can only display the single featured image per mod from Nexus. Manual mod entries can link to external image galleries in their `description` field or credits if needed.

---

## Caching Strategy

These Nexus calls now run only inside the Data API cron (`worker/`), not the browser — the old client-side `localStorage` caches (`nc_nexus_thumbs`, `nc_nexus_autodiscovery`) are gone. Freshness for the site is driven by the Data API instead:

- **Server side:** the cron re-runs auto-discovery + thumbnail fetches on its schedule and bakes the result into the `/v1` dataset. Nexus responses are not persisted between runs.
- **Browser side:** the site fetches `/v1/locations` once per load and revalidates with `If-None-Match`/`304` against a single `localStorage` entry (`nc_api_locations`). See `fetchLocationsFromApi()` in [`services.js`](../assets/js/services.js).

---

## Error Handling

**`modsByUid` (Thumbnail Fetch):**
- Network/parse errors → `console.warn()` + return empty object `{}`
- No retry logic

**`mods` (Auto-Discovery):**
- GraphQL errors in response → logged with `console.warn()`, loop continues collecting partial results
- Network/parse errors → logged with `console.warn()`, loop stops
- Partial results are still cached and returned

**No automatic retries** are implemented for either query. Transient failures silently return whatever was collected before the error.

---

## Known Risks & Future Considerations

1. **API Retirement Risk:** V2 is unsupported. Monitor for Nexus announcements of REST migration.
2. **Undocumented Pagination:** The `mods` query's offset-based pagination is not documented. Page size and behaviour may change without notice.
3. **No Retry Logic:** Transient network failures don't trigger retries; silent partial results are returned.
4. **Image URLs:** If Nexus changes URL formats or removes images, thumbnails will break without warning.
5. **Image Galleries (Future):** Full mod image galleries may be added to the public API in the future (per Pickysaurus). When that happens, the thumbnail fetch and auto-discovery queries should be revisited to consider caching and displaying gallery images.

---

## References

- **Nexus GraphQL API Docs:** https://graphql.nexusmods.com/
- **The NCZoning tag:** See [`docs/nczoning-auto-discovery.md`](./nczoning-auto-discovery.md) for what tagging prefills, and what it no longer does
- **Nexus fetch implementation (server-side):** [`worker/src/nexus.js`](../worker/src/nexus.js), image/archive sweep in [`worker/src/nexus-cache.js`](../worker/src/nexus-cache.js), dataset build in [`worker/src/materialize.js`](../worker/src/materialize.js). The `merge.js` static-build path and the `parse.js` block parser were deleted at Phase 6.
- **Site data loader:** `fetchLocationsFromApi()` in [`assets/js/services.js`](../assets/js/services.js)
