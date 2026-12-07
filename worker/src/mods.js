/**
 * Mods: the fields a Nexus mod's locations share, stored once (migration 0013).
 *
 * ## Inheritance is by value, written through
 *
 * Every location row keeps its complete values, so nothing that reads
 * `locations` knows mods exist. Editing a mod's field from A to B rewrites that
 * field on each of the mod's locations still holding A. A location holding
 * anything else has its own value, and keeps it. There is deliberately no
 * per-location list of overridden fields: a list is a second record of the
 * same fact, and it goes stale the first time a row is written by anything that
 * does not know to update it.
 *
 * ## Where a mod row comes from
 *
 * The migration backfilled one per numeric nexus id. After that, any write that
 * gives a location a numeric nexus id with no mod creates one from that
 * location's values (`ensureModStatements`). WIP and Dummy never get one: they
 * are shared placeholders, and grouping two unrelated WIP records would be wrong.
 */

import { validateLocationInput } from './validate.js';

/** The location fields a mod holds and its locations inherit. */
export const SHARED_FIELDS = ['category', 'authors', 'credits', 'description', 'tags'];

/** Fields that belong to the mod alone. */
const MOD_ONLY = ['display_name', 'admin_notes'];

const DISPLAY_NAME_MAX = 200;

/** True for an id that names a real Nexus mod. */
export const isModId = (nexusId) => /^\d+$/.test(String(nexusId ?? ''));

/** How a shared field is stored in a row, so mod and location compare equal. */
function stored(field, value) {
  if (field === 'authors') return JSON.stringify(value);
  if (field === 'credits') return value || null;
  if (field === 'description') return value ?? '';
  return value;
}

/** The mod row and its tags, as the admin dashboard shows it. Null when absent. */
export async function readMod(env, nexusId) {
  const row = await env.DB.prepare('SELECT * FROM mods WHERE nexus_id = ?').bind(String(nexusId)).first();
  if (!row) return null;
  const { results } = await env.DB.prepare(
    'SELECT tag_slug FROM mod_tags WHERE nexus_id = ? ORDER BY tag_slug',
  ).bind(String(nexusId)).all();
  let authors = [];
  try { authors = JSON.parse(row.authors); } catch { /* a malformed cell reads as no authors */ }
  return {
    nexus_id: row.nexus_id,
    display_name: row.display_name ?? null,
    category: row.category,
    authors,
    credits: row.credits ?? null,
    description: row.description ?? '',
    tags: (results ?? []).map((r) => r.tag_slug),
    admin_notes: row.admin_notes ?? null,
    added_at: row.added_at,
    modified_at: row.modified_at,
  };
}

/**
 * Statements that create a mod from a location payload, if it has none.
 * Unrun, so they ride the same batch as the location insert.
 *
 * INSERT OR IGNORE, so an existing mod is untouched: a new location for a mod
 * that is already on the map does not get to redefine it. The tags are written
 * only when the mod row is the one this batch created, recognised by its
 * timestamps; otherwise a second location could add its tags to an existing
 * mod's set.
 *
 * The caller passes each new mod's FIRST location only, for the same reason.
 */
export function ensureModStatements(env, payload, nowIso) {
  const nexusId = String(payload.nexus_id ?? '');
  if (!isModId(nexusId)) return [];
  const tags = [...new Set(payload.tags ?? [])].sort();
  return [
    env.DB.prepare(`
      INSERT OR IGNORE INTO mods (nexus_id, category, authors, credits, description, added_at, modified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(
      nexusId, payload.category, stored('authors', payload.authors),
      stored('credits', payload.credits), stored('description', payload.description),
      nowIso, nowIso,
    ),
    ...tags.map((slug) => env.DB.prepare(`
      INSERT OR IGNORE INTO mod_tags (nexus_id, tag_slug)
      SELECT ?, ? WHERE EXISTS (
        SELECT 1 FROM mods WHERE nexus_id = ? AND added_at = ? AND modified_at = ?)
    `).bind(nexusId, slug, nexusId, nowIso, nowIso)),
  ];
}

/**
 * Create the mod for an existing location, if it has none. For a location
 * whose nexus id was just changed, and for a mod first written by a Worker
 * that predates this table.
 */
export async function ensureModForLocation(env, location, nowIso = new Date().toISOString()) {
  if (!isModId(location?.nexus_id)) return;
  const statements = ensureModStatements(env, location, nowIso);
  if (statements.length) await env.DB.batch(statements);
}

/**
 * Every mod, with what the Mods tab needs to sort and filter on: how many
 * locations it has, how many of those hold their own value on at least one
 * shared field, and the Nexus title to fall back on.
 *
 * Computed here from whole-table reads rather than per mod: a few hundred mods
 * and locations, and five queries beat one per row.
 */
export async function listMods(env) {
  const all = async (sql) => (await env.DB.prepare(sql).all()).results ?? [];
  const [mods, modTags, locs, locTags, titles] = await Promise.all([
    all('SELECT * FROM mods'),
    all('SELECT nexus_id, tag_slug FROM mod_tags ORDER BY tag_slug'),
    all('SELECT id, nexus_id, status, category, authors, credits, description FROM locations'),
    all('SELECT location_id, tag_slug FROM location_tags ORDER BY tag_slug'),
    all('SELECT nexus_id, name FROM nexus_cache'),
  ]);
  const group = (rows, key) => {
    const map = new Map();
    for (const r of rows) {
      if (!map.has(r[key])) map.set(r[key], []);
      map.get(r[key]).push(r.tag_slug);
    }
    return map;
  };
  const modTagMap = group(modTags, 'nexus_id');
  const locTagMap = group(locTags, 'location_id');
  const titleMap = new Map(titles.map((t) => [String(t.nexus_id), t.name]));
  const locsByMod = new Map();
  for (const l of locs) {
    const k = String(l.nexus_id);
    if (!locsByMod.has(k)) locsByMod.set(k, []);
    locsByMod.get(k).push(l);
  }

  return mods.map((m) => {
    const mine = locsByMod.get(m.nexus_id) ?? [];
    const tags = (modTagMap.get(m.nexus_id) ?? []).join(',');
    const ownValues = mine.filter((l) => l.category !== m.category
      || l.authors !== m.authors
      || (l.credits || null) !== (m.credits || null)
      || (l.description ?? '') !== (m.description ?? '')
      || (locTagMap.get(l.id) ?? []).join(',') !== tags).length;
    return {
      nexus_id: m.nexus_id,
      display_name: m.display_name ?? null,
      nexus_title: titleMap.get(m.nexus_id) ?? null,
      category: m.category,
      locations: mine.length,
      published: mine.filter((l) => l.status === 'published').length,
      own_values: ownValues,
      has_notes: Boolean(m.admin_notes),
      modified_at: m.modified_at,
    };
  });
}

/**
 * Delete a mod that no location points at any more, returning what it was, or
 * null when it still has locations (or is not a mod).
 *
 * Left alone, an empty mod keeps its tag links, and a tag a mod still links to
 * cannot be deleted: the refusal would name a mod nothing in the dashboard
 * leads to. So the routes that can empty a mod call this straight after.
 */
export async function removeModIfEmpty(env, nexusId) {
  if (!isModId(nexusId)) return null;
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM locations WHERE nexus_id = ?')
    .bind(String(nexusId)).first();
  if ((left?.n ?? 0) > 0) return null;
  const before = await readMod(env, nexusId);
  if (!before) return null;
  // mod_tags goes with it: ON DELETE CASCADE (migration 0013).
  await env.DB.prepare('DELETE FROM mods WHERE nexus_id = ?').bind(String(nexusId)).run();
  return before;
}

/**
 * Validate a mod patch. The shared fields go through the location validator,
 * so a mod can never hold a value its locations would be refused for.
 */
export function validateModInput(payload, { tagNames }) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['body must be a JSON object'] };
  }
  const errors = [];
  for (const key of Object.keys(payload)) {
    if (!SHARED_FIELDS.includes(key) && !MOD_ONLY.includes(key)) errors.push(`unknown field: ${key}`);
  }
  const shared = Object.fromEntries(Object.entries(payload).filter(([k]) => SHARED_FIELDS.includes(k)));
  errors.push(...validateLocationInput(shared, { tagNames, partial: true }).errors);

  for (const key of MOD_ONLY) {
    if (!Object.prototype.hasOwnProperty.call(payload, key) || payload[key] === null) continue;
    if (typeof payload[key] !== 'string') errors.push(`${key} must be a string or null`);
  }
  if (typeof payload.display_name === 'string'
    && (!payload.display_name.trim() || payload.display_name.length > DISPLAY_NAME_MAX)) {
    errors.push(`display_name must be 1 to ${DISPLAY_NAME_MAX} characters, or null to use the Nexus title`);
  }
  if (!Object.keys(payload).length) errors.push('payload must contain at least one field');
  return { ok: errors.length === 0, errors };
}

/**
 * Edit a mod and write the change through to its locations, in ONE transaction.
 *
 * GUARDED like a location PATCH: `ifMatch` is the mod's `modified_at` as the
 * editor read it. Every statement in the batch carries the same guard, so a
 * stale edit writes nothing at all rather than updating some locations and not
 * the mod, which would lose the old value inheritance is matched against.
 *
 * @returns {{conflict: true} | {mod: object, changed: string[]}}  `changed` is
 *   the ids of the locations the write reached.
 */
export async function patchMod(env, nexusId, payload, nowIso = new Date().toISOString(), { ifMatch = null } = {}) {
  const current = await readMod(env, nexusId);
  if (!current) return { missing: true };
  const guardAt = ifMatch ?? current.modified_at;
  const guard = 'EXISTS (SELECT 1 FROM mods WHERE nexus_id = ? AND modified_at = ?)';
  const statements = [];
  const changed = new Set();

  // Scalar shared fields: rewrite the locations still holding the old value.
  const { results: locs } = await env.DB.prepare(
    'SELECT id, category, authors, credits, description FROM locations WHERE nexus_id = ?',
  ).bind(String(nexusId)).all();
  for (const field of ['category', 'authors', 'credits', 'description']) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
    const from = stored(field, current[field]);
    const to = stored(field, payload[field]);
    if (from === to) continue;
    for (const loc of locs ?? []) {
      // A NULL description reads as '', matching the coalesce in the UPDATE.
      const value = field === 'description' ? (loc.description ?? '') : (loc[field] ?? null);
      if (value === from) changed.add(loc.id);
    }
    statements.push(env.DB.prepare(`
      UPDATE locations SET ${field} = ?, modified_at = ?
       WHERE nexus_id = ? AND ${field === 'description' ? "coalesce(description, '')" : field} IS ? AND ${guard}
    `).bind(to, nowIso, String(nexusId), from, String(nexusId), guardAt));
  }

  // Tags: a location follows the mod when its whole SET equals the mod's old set.
  if (Object.prototype.hasOwnProperty.call(payload, 'tags')) {
    const oldSet = [...current.tags].sort().join(',');
    const newTags = [...new Set(payload.tags)].sort();
    if (newTags.join(',') !== oldSet) {
      const { results: links } = await env.DB.prepare(`
        SELECT l.id, coalesce((SELECT group_concat(tag_slug, ',') FROM
          (SELECT tag_slug FROM location_tags WHERE location_id = l.id ORDER BY tag_slug)), '') AS s
          FROM locations AS l WHERE l.nexus_id = ?
      `).bind(String(nexusId)).all();
      for (const { id, s } of links ?? []) {
        if (s !== oldSet) continue;
        changed.add(id);
        statements.push(env.DB.prepare(`DELETE FROM location_tags WHERE location_id = ? AND ${guard}`)
          .bind(id, String(nexusId), guardAt));
        for (const slug of newTags) {
          statements.push(env.DB.prepare(`INSERT INTO location_tags (location_id, tag_slug) SELECT ?, ? WHERE ${guard}`)
            .bind(id, slug, String(nexusId), guardAt));
        }
        statements.push(env.DB.prepare(`UPDATE locations SET modified_at = ? WHERE id = ? AND ${guard}`)
          .bind(nowIso, id, String(nexusId), guardAt));
      }
      statements.push(env.DB.prepare(`DELETE FROM mod_tags WHERE nexus_id = ? AND ${guard}`)
        .bind(String(nexusId), String(nexusId), guardAt));
      for (const slug of newTags) {
        statements.push(env.DB.prepare(`INSERT INTO mod_tags (nexus_id, tag_slug) SELECT ?, ? WHERE ${guard}`)
          .bind(String(nexusId), slug, String(nexusId), guardAt));
      }
    }
  }

  // The mod row itself, LAST: it moves modified_at, which every statement above
  // is guarded on.
  const sets = [];
  const binds = [];
  for (const field of ['category', 'authors', 'credits', 'description', 'display_name', 'admin_notes']) {
    if (!Object.prototype.hasOwnProperty.call(payload, field)) continue;
    sets.push(`${field} = ?`);
    binds.push(SHARED_FIELDS.includes(field) ? stored(field, payload[field]) : (payload[field] ?? null));
  }
  sets.push('modified_at = ?');
  statements.push(env.DB.prepare(`UPDATE mods SET ${sets.join(', ')} WHERE nexus_id = ? AND modified_at = ?`)
    .bind(...binds, nowIso, String(nexusId), guardAt));

  const results = await env.DB.batch(statements);
  if ((results.at(-1)?.meta?.changes ?? 0) === 0) return { conflict: true };
  return { mod: await readMod(env, nexusId), changed: [...changed] };
}
