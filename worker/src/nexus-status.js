/**
 * nexus_mod_status: pinned mods Nexus no longer calls published.
 *
 * A location whose mod is deleted or hidden on Nexus keeps its pin, because
 * with D1 as the registry it is a row and rows persist (#900). This module
 * decides how long a bad answer has to persist before it counts, and what each
 * kind of bad answer is allowed to do.
 *
 * ## Nexus says it outright
 *
 * The `Mod` type carries `status`, and `modsByUid` does NOT filter on it: a
 * deleted mod comes back looking like any other node. So the primary signal is
 * a string, not an absence, and it is available on the first sweep.
 *
 * That inverts what the issue assumed. Absence is the weak, rare case:
 * `fetchModsByUidThumbs` returns {} on failure, so an id that is simply not in
 * the response cannot be told apart from a Nexus outage, and only persistence
 * can settle it. A `status` of `wastebinned` needs no such argument.
 *
 * ## What each state does
 *
 * | status        | confirmed after | what it does                    |
 * |---------------|-----------------|---------------------------------|
 * | `wastebinned` | 3 sweeps        | pin withheld from the dataset   |
 * | `removed`     | 3 sweeps        | pin withheld from the dataset   |
 * | `hidden`      | 3 sweeps        | review list, pin stays up       |
 * | `hidden`      | 7 days          | pin withheld from the dataset   |
 * | `not_published` | as `hidden`   | as `hidden`                     |
 * | `absent`      | 6 sweeps + 24h  | review list, pin stays up       |
 * | `absent`      | 7 days          | pin withheld from the dataset   |
 *
 * **`hidden` waits a week.** It covers an author mid-upload and a DMCA
 * investigation equally, and the API will not say which: `Mod` has no
 * moderation field, `moderationWarnings` requires a login, and the mod page
 * refuses a machine. A week covers the first case without anyone having to
 * tell them apart. `absent` waits the same week.
 *
 * **Nobody has to act, and nobody can override.** There was a "dismiss" that
 * kept a pin up. It was permanent and shown nowhere, so dismissed pins led to
 * dead pages for good. The pin follows Nexus. The `dismissed_*` columns remain
 * in the table and nothing reads them.
 *
 * **`wastebinned` does not wait**, because deleted is deleted. Both withhold
 * at build time rather than writing `locations.status`: the row stays exactly
 * as the admin left it, and if Nexus ever says published again the pin returns
 * with nobody involved. Writing the column would need a human to undo.
 *
 * ## Nothing here fails closed
 *
 * A null or unrecognised `status` reads as published. A pin must never come
 * down because a field went missing from a response, and Nexus changing the
 * vocabulary is a thing that can happen without warning on an API they
 * describe as unsupported.
 */

/** The one value that means "still on the site". Everything else is tracked. */
export const PUBLISHED = 'published';

/** Nexus's word for deleted. Withheld as soon as it is confirmed. */
export const WASTEBINNED = 'wastebinned';

/**
 * Gone for good, like `wastebinned`: Nexus suffixes both names " - DELETED".
 * Sampled 2026-12-20: of 2000 Cyberpunk mod ids, 238 were `removed`, 131
 * `not_published`, 100 `wastebinned` and 89 `hidden`.
 */
export const REMOVED = 'removed';

/** Taken back to unpublished by its author. No page for a visitor, as `hidden`. */
export const NOT_PUBLISHED = 'not_published';

/** Local marker for "not in the response at all". Never a value Nexus sends. */
export const ABSENT = 'absent';

/** Nexus's word for hidden, by the author or by staff. It does not say which. */
export const HIDDEN = 'hidden';

/**
 * How long a mod must stay hidden, or missing, before its pin is withheld.
 *
 * Long enough for an author to finish an update. Past that the pin only leads
 * visitors to a page they cannot open.
 */
export const HIDDEN_WITHHOLD_DAYS = 7;

/** Statuses that withhold a pin as soon as they are confirmed. */
const GONE = new Set([WASTEBINNED, REMOVED]);

/** Reversible by the author, so these wait. */
const UNLISTED = new Set([HIDDEN, NOT_PUBLISHED]);

/** Statuses that withhold a pin once they have lasted HIDDEN_WITHHOLD_DAYS. */
const WAITING = new Set([...UNLISTED, ABSENT]);

/** Statuses the registry handles by itself. Any other needs a person. */
export const AUTOMATIC = new Set([...GONE, ...WAITING]);

const sameGroup = (a, b) => [GONE, UNLISTED].some((g) => g.has(a) && g.has(b));

const HIDDEN_WITHHOLD_MS = HIDDEN_WITHHOLD_DAYS * 24 * 60 * 60 * 1000;

/**
 * Sweeps a status must repeat before it is acted on.
 *
 * Three, and it is confirmation rather than patience: one anomalous response
 * must not be able to pull a pin off the public map. It is deliberately NOT a
 * grace period for an author to finish an upload. A mod hidden for twenty
 * minutes and a mod hidden for a month both need a person to read the reason,
 * and waiting only delays the ones that matter.
 */
export const CONFIRM_SWEEPS = 3;

/**
 * Absence is held to the older, stricter rule, because it is the only one of
 * the three that a Nexus outage can manufacture.
 */
export const ABSENT_STREAK = 6;
export const ABSENT_MIN_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * The partial-outage guard for ABSENCE. A sweep is not believed when this many
 * ids came back empty AND they are this large a share of what was asked for:
 * `modsByUid` is chunked, and a chunk that fails after its retry returns {} for
 * its whole share, which looks exactly like a mass deletion.
 *
 * The floor matters as much as the ratio: with three pinned mods, one genuine
 * deletion is 33% and must still count.
 */
export const SWEEP_MIN_SUSPECT = 5;
export const SWEEP_MAX_RATIO = 0.25;

/**
 * The second guard, and the one that protects the MAP rather than the alert:
 * no single event may withhold more than this many mods' pins. See
 * decideWithheld for what counts as one event.
 *
 * A status-driven mass withdrawal has no innocent explanation the way an absent
 * batch does, which is exactly why it should stop and ask instead of acting.
 * Five is above any plausible real event and far below anything that would
 * empty the map.
 */
export const MAX_WITHHELD = 5;

/**
 * Does this sweep's absent set look like Nexus failing rather than mods going
 * away? Pure, and exported, because it decides whether a whole sweep is thrown
 * away and is worth testing directly.
 */
export function sweepLooksUnreliable({ missing, requested }) {
  if (missing < SWEEP_MIN_SUSPECT) return false;
  return missing >= requested * SWEEP_MAX_RATIO;
}

/**
 * Is this what Nexus says about a mod that is still on the site?
 *
 * Null included, and that is the point: an absent field is not evidence of
 * anything, and treating it as evidence would pull pins the first time the
 * schema moved.
 */
export const isPublished = (status) => status == null || String(status) === PUBLISHED;

/** Every tracked row, keyed by nexus_id. One query, no bound parameters. */
async function readRows(env) {
  const { results } = await env.DB.prepare(
    `SELECT nexus_id, status, streak, first_seen_at, last_seen_at, flagged_at
       FROM nexus_mod_status`,
  ).all();
  const map = new Map();
  for (const r of results ?? []) map.set(String(r.nexus_id), r);
  return map;
}

/**
 * Has this row repeated its status long enough to act on, and not been acted on
 * already? `flagged_at` set means the alert went out and the review list has
 * it, whether or not anyone has looked.
 */
function crossesThreshold(row, nowMs) {
  if (row.flagged_at) return false;
  if (row.status !== ABSENT) return row.streak >= CONFIRM_SWEEPS;

  if (row.streak < ABSENT_STREAK) return false;
  const since = Date.parse(row.first_seen_at);
  if (!Number.isFinite(since)) return false;
  return nowMs - since >= ABSENT_MIN_AGE_MS;
}

/** Seen in this state across the whole wait. Measured between sweeps, not
 *  against the clock, so a stalled cron cannot age a run nobody re-checked. */
const waitedLongEnough = (r) => (
  Date.parse(r.last_seen_at) - Date.parse(r.first_seen_at) >= HIDDEN_WITHHOLD_MS
);

/**
 * Which mods' pins must not be served. Pure, and the only place this is
 * decided: the build, the review list and the recovery report all ask here.
 *
 * Capped per event, because a mass withdrawal has no innocent explanation: past
 * the cap that event withholds NOTHING, since a gutted map is worse than a
 * stale pin. One event is the mods that went on the SAME
 * sweep, deletions counted apart from the rest. Not a running total: these rows accumulate for as long as the mods
 * stay gone, so a total would reach the cap in normal use and put every one of
 * them back.
 *
 * @param {Iterable<object>} rows  nexus_mod_status rows
 * @returns {{withhold:Set<string>, refused:Set<string>}}
 */
function decideWithheld(rows) {
  const events = new Map();
  for (const r of rows) {
    if (!r.flagged_at || !AUTOMATIC.has(r.status)) continue;
    const key = `${GONE.has(r.status)} ${r.first_seen_at}`;
    if (!events.has(key)) events.set(key, []);
    events.get(key).push(r);
  }

  const withhold = new Set();
  const refused = new Set();
  for (const event of events.values()) {
    const target = event.length > MAX_WITHHELD ? refused : withhold;
    for (const r of event) {
      if (GONE.has(r.status) || waitedLongEnough(r)) target.add(String(r.nexus_id));
    }
  }
  return { withhold, refused };
}

/**
 * When a hidden or missing mod's pin is due to come down, or null when it is
 * not going to: part of an event over the cap, or a status that does not wait.
 */
function withholdDue(row, refused) {
  if (!WAITING.has(row.status) || refused.has(String(row.nexus_id))) return null;
  const since = Date.parse(row.first_seen_at);
  return Number.isFinite(since) ? new Date(since + HIDDEN_WITHHOLD_MS).toISOString() : null;
}

/**
 * Fold one sweep's verdicts into the table.
 *
 * @param {object} env
 * @param {object} opts
 * @param {Map<string,string>} opts.unavailable  nexus_id -> status, for every
 *   pinned mod this sweep did NOT get a published answer for. `absent` is this
 *   module's own value; everything else is Nexus's own string, stored verbatim
 *   so an unrecognised vocabulary is recorded rather than discarded.
 * @param {Set<string>} opts.considered  every pinned mod id this sweep had an
 *   answer about. A tracked row inside this set and outside `unavailable` is
 *   published again; a tracked row OUTSIDE it is simply no longer pinned, which
 *   is not the same fact and must not be reported as the same one.
 * @param {string} opts.nowIso
 * @returns {Promise<{tracked:number, cleared:number, flagged:string[]}>}
 *   `flagged` is the ids that crossed on THIS sweep, which is what the caller
 *   alerts on. Already-flagged ids are not repeated.
 *
 * NOT called on a sweep the caller does not trust: this prunes every row it was
 * not told about, so a failed sweep passed through here would clear the table.
 */
export async function recordSweep(env, { unavailable = new Map(), considered = null, nowIso }) {
  const stamp = nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(stamp);
  const existing = await readRows(env);
  const { withhold: wasDown } = decideWithheld(existing.values());

  const upsert = env.DB.prepare(
    `INSERT INTO nexus_mod_status
       (nexus_id, status, streak, first_seen_at, last_seen_at, flagged_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(nexus_id) DO UPDATE SET
       status        = excluded.status,
       streak        = excluded.streak,
       first_seen_at = excluded.first_seen_at,
       last_seen_at  = excluded.last_seen_at,
       flagged_at    = excluded.flagged_at`,
  );
  const remove = env.DB.prepare('DELETE FROM nexus_mod_status WHERE nexus_id = ?');

  const statements = [];
  const flagged = [];

  for (const [rawId, status] of unavailable) {
    const id = String(rawId);
    const prev = existing.get(id);
    // Silence does not overrule something Nexus has said and we have confirmed.
    // One dropped node would otherwise restart the wait and put a long-hidden
    // mod's pin back for a week. The row is left exactly as it was.
    if (status === ABSENT && prev?.flagged_at && prev.status !== ABSENT) continue;
    // A different status is a different fact, so the run restarts: carrying a
    // `hidden` clock into a deletion would withhold a pin on a confirmation it
    // never got. Two exceptions, where the mod is as unreachable as it was:
    // moving within a group (the bin being emptied turns `wastebinned` into
    // `removed`), and any known status once the pin is already down.
    const continues = Boolean(prev) && (prev.status === status
      || sameGroup(prev.status, status)
      || (wasDown.has(id) && AUTOMATIC.has(status)));
    const row = {
      status,
      streak: continues ? prev.streak + 1 : 1,
      first_seen_at: continues ? prev.first_seen_at : stamp,
      flagged_at: continues ? (prev.flagged_at ?? null) : null,
    };
    if (crossesThreshold(row, nowMs)) {
      row.flagged_at = stamp;
      flagged.push(id);
    }
    statements.push(upsert.bind(
      id, row.status, row.streak, row.first_seen_at, stamp, row.flagged_at,
    ));
  }

  // Every row this sweep did not name is deleted, whatever the reason, so an
  // untracked mod costs no write at all in the steady state.
  let cleared = 0;
  for (const id of existing.keys()) {
    if (unavailable.has(id)) continue;
    statements.push(remove.bind(id));
    cleared += 1;
  }

  // The up edge, captured BEFORE the delete, because the row is the only record
  // that anything was ever wrong.
  //
  // A row can stop being named for two unrelated reasons, and only ONE of them
  // is a recovery:
  //
  //   * the mod is in `considered` and not in `unavailable` -- this sweep asked
  //     Nexus about it and got `published`. That is the mod coming back.
  //   * the mod is not in `considered` at all -- nothing points at it any more.
  //     The pin was repointed at a successor mod, or the location was deleted.
  //     THE MOD IS EXACTLY AS BROKEN AS IT WAS; the registry simply stopped
  //     caring. Reporting that as "back on Nexus" states something false about
  //     the outside world, which is worse than saying nothing.
  //
  // Both were reported as recoveries until 2026-08-02, and both fired in
  // production the first time an admin dealt with a flagged mod: repointing
  // Jig Jig Revolution at its successor announced that mod 28736 was back, and
  // deleting the Silicon Mirage Villa pin announced the same for a mod whose
  // author had deleted their account.
  //
  // A null `considered` means the caller did not say, and nothing is treated as
  // a recovery. Silence is the safe default here: a missed recovery costs an
  // alert, an invented one costs the reader's trust in the whole channel.
  //
  // FLAGGED rows only. A mod that looked odd for one sweep and was fine on the
  // next is noise, and announcing it teaches people to skip the alerts that
  // matter.
  //
  // The pins go with it. Withholding reverses itself, but an admin who HID the
  // record while the mod was down has made a write that no sweep will undo, and
  // the only moment anyone can be told is this one.
  const recovering = [...existing.values()].filter((r) => {
    const id = String(r.nexus_id);
    if (unavailable.has(id) || !r.flagged_at) return false;
    return considered instanceof Set && considered.has(id);
  });
  const pins = recovering.length ? await readPinsForTracked(env) : new Map();
  const recovered = recovering.map((r) => ({
    nexus_id: String(r.nexus_id),
    was: r.status,
    wasWithheld: wasDown.has(String(r.nexus_id)),
    locations: pins.get(String(r.nexus_id)) ?? [],
  }));

  if (statements.length) await env.DB.batch(statements);
  return { tracked: unavailable.size, cleared, flagged, recovered };
}

/**
 * Pins for every currently tracked mod, keyed by nexus_id.
 *
 * `IN (SELECT ...)` rather than an id list, for the reason readCandidates uses
 * it: no bound parameter per mod, no 100-parameter ceiling to grow into. Read
 * only when something is recovering, which is rare.
 */
async function readPinsForTracked(env) {
  const { results } = await env.DB.prepare(
    `SELECT id, name, status, nexus_id FROM locations
      WHERE nexus_id IN (SELECT nexus_id FROM nexus_mod_status)
      ORDER BY name`,
  ).all();
  const byMod = new Map();
  for (const l of results ?? []) {
    const key = String(l.nexus_id);
    if (!byMod.has(key)) byMod.set(key, []);
    byMod.get(key).push({ id: l.id, name: l.name, status: l.status });
  }
  return byMod;
}

/**
 * The nexus_ids whose pins the dataset must NOT be built from, and how many
 * more the cap declined to act on. See decideWithheld.
 *
 * @returns {Promise<{withhold:Set<string>, refused:number}>}
 */
export async function readWithheld(env) {
  const { withhold, refused } = decideWithheld((await readRows(env)).values());
  return { withhold, refused: refused.size };
}

/**
 * The review list: every tracked mod, with the pins that point at it.
 *
 * Serves the unflagged rows too. The dashboard shows the confirmed ones and
 * counts the rest, which is the house rule that a display derives rather than
 * asking the API to have already decided.
 *
 * The locations query is an `IN (SELECT ...)` rather than an id list from the
 * caller, for the same reason readCandidates is: no bound parameter per mod, no
 * 100-parameter ceiling to grow into.
 */
export async function readModStatuses(env) {
  const { results } = await env.DB.prepare(
    `SELECT m.nexus_id, m.status, m.streak, m.first_seen_at, m.last_seen_at,
            m.flagged_at, c.name AS mod_name
       FROM nexus_mod_status m
       LEFT JOIN nexus_cache c ON c.nexus_id = m.nexus_id
      ORDER BY m.first_seen_at`,
  ).all();
  const rows = results ?? [];
  if (!rows.length) return [];

  const { results: locs } = await env.DB.prepare(
    `SELECT id, name, status, nexus_id FROM locations
      WHERE nexus_id IN (SELECT nexus_id FROM nexus_mod_status)
      ORDER BY name`,
  ).all();
  const byMod = new Map();
  for (const l of locs ?? []) {
    const key = String(l.nexus_id);
    if (!byMod.has(key)) byMod.set(key, []);
    byMod.get(key).push({ id: l.id, name: l.name, status: l.status });
  }

  const { withhold, refused } = decideWithheld(rows);

  return rows.map((r) => ({
    nexus_id: String(r.nexus_id),
    mod_name: r.mod_name ?? null,
    status: r.status,
    streak: Number(r.streak ?? 0),
    first_seen_at: r.first_seen_at,
    last_seen_at: r.last_seen_at,
    flagged_at: r.flagged_at ?? null,
    // Says outright whether this pin is off the map, rather than leaving three
    // consumers to re-derive it from status, flagged_at and the cap, and one
    // of them to get it wrong. False while the cap is refusing to act, which is
    // the honest answer: the pin IS still being served.
    withheld: withhold.has(String(r.nexus_id)),
    withhold_due_at: withholdDue(r, refused),
    // A tracked mod with no locations is possible and is not an error: the pin
    // can be deleted between one sweep and the next, and the row survives until
    // that next sweep prunes it.
    locations: byMod.get(String(r.nexus_id)) ?? [],
  }));
}
