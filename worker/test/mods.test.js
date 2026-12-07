import test from 'node:test';
import assert from 'node:assert/strict';
import { signSession, SESSION_COOKIE } from '../src/session.js';
import { sqliteD1 } from '../test-support/d1-sqlite.mjs';
import worker from '../src/index.js';

// Mods (migration 0013), through the real HTTP surface on real SQLite. The
// claims are about what the database holds after a write, so they are asserted
// against the rows, not against the responses alone.

const SECRET = 'mods-test-secret';
const fakeKv = () => ({ async get() { return null; }, async put() {} });

const USER = {
  id: 7, login: 'spuddeh', is_collaborator: 1,
  checked_at: new Date().toISOString(), first_seen_at: '2026-01-01T00:00:00Z',
};

const loc = (id, over = {}) => ({
  id, name: `Place ${id}`, nexus_id: '500', category: 'location-overhaul',
  x: 1, y: 2, z: 3, yaw: null, description: 'Shared words.', credits: null,
  authors: '["Spud"]', status: 'published', admin_notes: null,
  added_at: `2026-01-0${id.slice(-1)}T00:00:00Z`, modified_at: '2026-01-01T00:00:00Z',
  ...over,
});

// Three locations of mod 500: two follow the shared description and tag set,
// the third has its own of both.
const SEED = {
  locations: [loc('a1'), loc('a2'), loc('a3', { description: 'Its own words.' })],
  locationTags: [['a1', 'house'], ['a2', 'house'], ['a3', 'shop']],
  users: [USER],
  backfillMods: true,
};

const envFor = (seed = SEED) => ({ SESSION_SECRET: SECRET, DATASET: fakeKv(), DB: sqliteD1(seed) });

async function hit(env, method, path, body, headers = {}) {
  const token = await signSession(SECRET, { sub: 7, login: 'spuddeh', collaborator: true });
  return worker.fetch(new Request(`https://api.nczoning.net${path}`, {
    method,
    headers: { Cookie: `${SESSION_COOKIE}=${token}`, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, {});
}

const row = (env, id) => env.DB.one('SELECT * FROM locations WHERE id = ?', id);
const tagsOf = (env, id) => env.DB.rows('SELECT tag_slug FROM location_tags WHERE location_id = ? ORDER BY tag_slug', id).map((r) => r.tag_slug);
const modTags = (env, id) => env.DB.rows('SELECT tag_slug FROM mod_tags WHERE nexus_id = ? ORDER BY tag_slug', id).map((r) => r.tag_slug);

// ------------------------------------------------------------- backfill ---

test('the backfill gives each mod its locations\' most common values, and changes no location', () => {
  const env = envFor();
  const mod = env.DB.one('SELECT * FROM mods WHERE nexus_id = ?', '500');
  assert.equal(mod.description, 'Shared words.', 'two of three hold it');
  assert.equal(mod.category, 'location-overhaul');
  assert.equal(mod.authors, '["Spud"]');
  assert.deepEqual(modTags(env, '500'), ['house']);
  assert.equal(row(env, 'a3').description, 'Its own words.', 'the outlier keeps its own value');
  assert.deepEqual(tagsOf(env, 'a3'), ['shop']);
});

test('WIP and Dummy never become a mod', () => {
  const env = envFor({ ...SEED, locations: [...SEED.locations, loc('a4', { nexus_id: 'WIP' })] });
  assert.equal(env.DB.one("SELECT COUNT(*) AS n FROM mods WHERE nexus_id = 'WIP'").n, 0);
});

// ------------------------------------------------------------ editing ---

test('editing a mod writes through to the locations that still hold the old value', async () => {
  const env = envFor();
  const res = await hit(env, 'PATCH', '/admin/mods/500', { description: 'New shared words.' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.locations_updated.sort(), ['a1', 'a2']);

  assert.equal(row(env, 'a1').description, 'New shared words.');
  assert.equal(row(env, 'a2').description, 'New shared words.');
  assert.equal(row(env, 'a3').description, 'Its own words.', 'a location with its own value keeps it');
  assert.notEqual(row(env, 'a1').modified_at, '2026-01-01T00:00:00Z', 'a rewritten location records the write');
  assert.equal(row(env, 'a3').modified_at, '2026-01-01T00:00:00Z');

  const audit = env.DB.rows("SELECT * FROM audit_log WHERE action = 'mod.update'");
  assert.equal(audit.length, 1, 'one audit row for the mod, not one per location');
  assert.deepEqual(JSON.parse(audit[0].after).locations_updated.sort(), ['a1', 'a2']);
});

test('editing a mod\'s tags rewrites only the locations holding its old tag set', async () => {
  const env = envFor();
  const res = await hit(env, 'PATCH', '/admin/mods/500', { tags: ['house', 'apartment'] });
  assert.equal(res.status, 200);
  assert.deepEqual(tagsOf(env, 'a1'), ['apartment', 'house']);
  assert.deepEqual(tagsOf(env, 'a2'), ['apartment', 'house']);
  assert.deepEqual(tagsOf(env, 'a3'), ['shop']);
  assert.deepEqual(modTags(env, '500'), ['apartment', 'house']);
});

test('a stale edit writes nothing at all', async () => {
  const env = envFor();
  const res = await hit(env, 'PATCH', '/admin/mods/500', { description: 'Late.', tags: ['shop'] },
    { 'If-Match': '"1999-01-01T00:00:00Z"' });
  assert.equal(res.status, 409);
  assert.equal(row(env, 'a1').description, 'Shared words.');
  assert.deepEqual(tagsOf(env, 'a1'), ['house']);
  assert.deepEqual(modTags(env, '500'), ['house']);
  assert.equal(env.DB.one("SELECT description FROM mods WHERE nexus_id = '500'").description, 'Shared words.');
});

test('a mod edit is refused for an unknown field or a blank display name', async () => {
  const env = envFor();
  assert.equal((await hit(env, 'PATCH', '/admin/mods/500', { name: 'x' })).status, 422);
  assert.equal((await hit(env, 'PATCH', '/admin/mods/500', { display_name: '   ' })).status, 422);
  assert.equal((await hit(env, 'PATCH', '/admin/mods/500', { tags: ['no-such-tag'] })).status, 422);
  assert.equal((await hit(env, 'PATCH', '/admin/mods/WIP', { description: 'x' })).status, 404);
});

test('a display name and admin notes change the mod and no location', async () => {
  const env = envFor();
  const res = await hit(env, 'PATCH', '/admin/mods/500', { display_name: 'Better Title', admin_notes: 'author asked' });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).locations_updated, []);
  assert.equal(env.DB.one("SELECT display_name FROM mods WHERE nexus_id = '500'").display_name, 'Better Title');
});

// ----------------------------------------------------- where mods come from ---

test('reading a mod that predates its row creates it from its first location', async () => {
  const env = envFor({ ...SEED, backfillMods: false });
  const res = await hit(env, 'GET', '/admin/mods/500');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.mod.nexus_id, '500');
  assert.equal(body.locations.length, 3);
});

test('a new location for a new mod creates the mod; for an existing mod it changes nothing', async () => {
  const env = envFor();
  const payload = {
    name: 'Fresh Place', authors: ['Someone'], coordinates: [10, 20, 30], nexus_id: '600',
    description: 'A new one.', category: 'new-location', tags: ['shop'],
  };
  assert.equal((await hit(env, 'POST', '/admin/locations', payload)).status, 201);
  const created = env.DB.one("SELECT * FROM mods WHERE nexus_id = '600'");
  assert.equal(created.description, 'A new one.');
  assert.deepEqual(modTags(env, '600'), ['shop']);

  assert.equal((await hit(env, 'POST', '/admin/locations', { ...payload, nexus_id: '500', tags: ['apartment'] })).status, 201);
  assert.equal(env.DB.one("SELECT description FROM mods WHERE nexus_id = '500'").description, 'Shared words.');
  assert.deepEqual(modTags(env, '500'), ['house'], 'a new location does not get to redefine an existing mod');
});

test('moving a location to a new nexus id creates that mod', async () => {
  const env = envFor();
  assert.equal((await hit(env, 'PATCH', '/admin/locations/a3', { nexus_id: '700' })).status, 200);
  const mod = env.DB.one("SELECT * FROM mods WHERE nexus_id = '700'");
  assert.equal(mod.description, 'Its own words.');
  assert.deepEqual(modTags(env, '700'), ['shop']);
});

// ---------------------------------------------------------------- tags ---

test('a tag only a mod still holds cannot be deleted', async () => {
  const env = envFor();
  // Every location of mod 500 off `house`, so only the mod holds it.
  for (const id of ['a1', 'a2']) await hit(env, 'PATCH', `/admin/locations/${id}`, { tags: ['shop'] });
  const res = await hit(env, 'DELETE', '/admin/tags/house');
  assert.equal(res.status, 409);
  assert.deepEqual((await res.json()).mods, ['500']);
});


// ------------------------------------------------------------- the list ---

test('the mod list counts each mod\'s locations and how many hold their own values', async () => {
  const env = envFor();
  const res = await hit(env, 'GET', '/admin/mods');
  assert.equal(res.status, 200);
  const mod = (await res.json()).mods.find((m) => m.nexus_id === '500');
  assert.equal(mod.locations, 3);
  assert.equal(mod.published, 3);
  assert.equal(mod.own_values, 1, 'a3 holds its own description and tags');
});

// ------------------------------------------------------------ deleting ---

test('deleting a mod\'s last location deletes the mod, and audits both', async () => {
  const env = envFor({ ...SEED, locations: [loc('a1', { nexus_id: '800' })], locationTags: [['a1', 'house']] });
  assert.equal((await hit(env, 'DELETE', '/admin/locations/a1')).status, 200);
  assert.equal(env.DB.one("SELECT COUNT(*) AS n FROM mods WHERE nexus_id = '800'").n, 0);
  assert.deepEqual(modTags(env, '800'), [], 'its tag links go with it');
  assert.deepEqual(env.DB.rows('SELECT action FROM audit_log ORDER BY id').map((r) => r.action), ['location.delete', 'mod.delete']);
});

test('deleting one of several locations leaves the mod', async () => {
  const env = envFor();
  assert.equal((await hit(env, 'DELETE', '/admin/locations/a1')).status, 200);
  assert.equal(env.DB.one("SELECT COUNT(*) AS n FROM mods WHERE nexus_id = '500'").n, 1);
});

test('moving a mod\'s only location to another mod removes the emptied one', async () => {
  const env = envFor({ ...SEED, locations: [...SEED.locations, loc('a4', { nexus_id: '900' })] });
  assert.equal((await hit(env, 'PATCH', '/admin/locations/a4', { nexus_id: '500' })).status, 200);
  assert.equal(env.DB.one("SELECT COUNT(*) AS n FROM mods WHERE nexus_id = '900'").n, 0);
});

test('a mod with locations cannot be deleted directly; an empty one can', async () => {
  const env = envFor({ ...SEED, mods: [{
    nexus_id: '950', category: 'other', authors: '["X"]', description: '', added_at: 'seed', modified_at: 'seed',
  }] });
  assert.equal((await hit(env, 'DELETE', '/admin/mods/500')).status, 409);
  assert.equal((await hit(env, 'DELETE', '/admin/mods/950')).status, 200);
  assert.equal(env.DB.one("SELECT COUNT(*) AS n FROM mods WHERE nexus_id = '950'").n, 0);
});