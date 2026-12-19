import test from 'node:test';
import assert from 'node:assert/strict';
import { runRefresh } from '../src/refresh.js';
import { KEYS } from '../src/store.js';
import { sqliteD1 } from '../test-support/d1-sqlite.mjs';

// Where the dataset comes FROM, and what the cron refuses to serve. The cron
// mechanics (heartbeat, stale/recovery, archive budgeting) are in
// refresh.test.js. D1 is the only source, so the negative cases here carry the
// weight the two-source parity gate used to: a build that cannot be compared
// against a second implementation has to be pinned by what it rejects.

function fakeKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    async get(key, type) {
      const v = store.get(key);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, value) { store.set(key, value); },
  };
}

const SUBDISTRICTS = {
  districts: [
    {
      id: 'testville', name: 'Testville',
      polygon: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]],
      subdistricts: [
        { id: 'little', name: 'Little Fixture', polygon: [[0, 0], [500, 0], [500, 500], [0, 500]] },
      ],
    },
    { id: 'badlands', name: 'Badlands', subdistricts: [] },
  ],
};

// `nexus-888` arrived through auto-discovery before the cutover and is a row
// like any other now. Nothing auto-publishes, so a tagged node cannot add one.
const ROWS = [
  {
    id: 'm1', name: 'Manual Loft', nexus_id: '12345', category: 'new-location',
    x: 250, y: 250, z: 10, yaw: null, description: 'x', credits: null,
    authors: '["Spud"]', status: 'published',
    admin_notes: null, owner_id: null,
    added_at: '2026-01-01T00:00:00Z', modified_at: '2026-01-01T00:00:00Z',
  },
  {
    id: 'nexus-888', name: 'Auto Bar', nexus_id: '888', category: 'other',
    x: 600, y: 600, z: null, yaw: null, description: 'auto', credits: null,
    authors: '["Up888"]', status: 'published',
    admin_notes: null, owner_id: null,
    added_at: '2026-01-01T00:00:00Z', modified_at: '2026-01-01T00:00:00Z',
  },
];

const NEXUS_PAGE = {
  data: {
    mods: {
      nodes: [
        {
          modId: 888, name: 'Auto Bar', summary: 'auto',
          description: 'NCZoning:\ncoords=600,600\ncategory=other',
          uploader: { name: 'Up888' },
        },
        {
          modId: 777, name: 'Mistagged', summary: 'no',
          description: 'NCZoning:\ncoords=1,1\ncategory=other',
          uploader: { name: 'X' },
        },
      ],
      totalCount: 2,
    },
  },
};

/**
 * Subdistricts are the only source file the cron still fetches. mods.json,
 * tags.json and excluded_mods.json have no branch, so a request for one hits
 * the throw at the bottom and fails the test by name.
 *
 * @param {object} opts
 * @param {boolean} opts.nexusKnowsNothing  Nexus answers both queries with an
 *   empty node list, so nothing lands in nexus_cache.
 * @param {object} opts.nexusStatus  extra modsByUid nodes, `{modId: status}`.
 *   A deleted or hidden mod is RETURNED by modsByUid carrying its status, not
 *   omitted, which is the whole basis of the #900 detection.
 */
function fakeFetch({ nexusKnowsNothing = false, nexusStatus = {} } = {}) {
  return async (url, init) => {
    if (url.includes('/subdistricts.json')) return { ok: true, json: async () => SUBDISTRICTS };
    if (url.includes('api-router.nexusmods.com')) return { ok: false, status: 503 };
    if (url.includes('file-metadata.nexusmods.com')) return { ok: false, status: 503 };
    if (url.includes('api.nexusmods.com')) {
      if (JSON.parse(init.body).query.includes('modsByUid')) {
        return { ok: true, json: async () => ({
          data: { modsByUid: { nodes: nexusKnowsNothing ? [] : [
            {
              modId: 12345, status: 'published',
              pictureUrl: 'pm', thumbnailUrl: 'tm', updatedAt: '2026-07-08',
            },
            ...Object.entries(nexusStatus).map(([modId, status]) => ({
              modId: Number(modId), name: `Mod ${modId}`, status,
              pictureUrl: 'px', thumbnailUrl: 'tx', updatedAt: '2026-07-08',
            })),
          ] } },
        }) };
      }
      if (nexusKnowsNothing) {
        return { ok: true, json: async () => ({ data: { mods: { nodes: [], totalCount: 0 } } }) };
      }
      return { ok: true, json: async () => NEXUS_PAGE };
    }
    if (url.includes('discord')) return { ok: true };
    throw new Error(`unexpected fetch: ${url}`);
  };
}

// Real SQLite on the real migrations, not a substring-matching mock. The cron
// now sweeps `nexus_cache` as well as reading the registry, and a mock that
// answers by matching SQL fragments can only restate the belief it was written
// from -- it cannot show that an upsert, a foreign key or a bound-parameter
// count behaves as D1 does.
//
// `apartment` is a real registry slug, so migration 0002 already seeds it and
// location_tags.tag_slug (a real foreign key here) resolves.
function fakeD1({
  rows = ROWS, dismissed = [{ nexus_id: '777' }], count, fail = false,
} = {}) {
  const db = sqliteD1({
    locations: rows,
    locationTags: rows.some((r) => r.id === 'm1') ? [['m1', 'apartment']] : [],
  });
  for (const d of dismissed) {
    db._db.prepare(
      'INSERT INTO dismissed_candidates (nexus_id, reason, dismissed_by, dismissed_at) VALUES (?, ?, ?, ?)',
    ).run(String(d.nexus_id), null, 'test', '2026-01-01T00:00:00Z');
  }
  return {
    ...db,
    prepare(sql) {
      if (fail) throw new Error('D1 unavailable');
      // The truncation fault: a result set that disagrees with the database's
      // own COUNT(*), which is the failure that otherwise looks like success.
      if (count !== undefined && sql.includes('COUNT(*)')) {
        return { ...db.prepare(sql), async first() { return { n: count }; } };
      }
      return db.prepare(sql);
    },
  };
}

test('the dataset is built from D1, and mods.json is never fetched', async () => {
  const env = { DATASET: fakeKV(), DB: fakeD1(), SITE_ORIGIN: 'https://x' };
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.changed, true);
  const full = await env.DATASET.get(KEYS.full, 'json');
  assert.deepEqual(Object.keys(full).sort(), ['m1', 'nexus-888']);
});

test('a row change moves the content hash (the build is not a fixed payload)', async () => {
  // What the two-source parity gate used to prove, minus the second source.
  // Without this, every "unchanged content" assertion elsewhere could hold for
  // the wrong reason: a build that always emits the same bytes.
  const base = { DATASET: fakeKV(), DB: fakeD1(), SITE_ORIGIN: 'https://x' };
  await runRefresh(base, fakeFetch());
  const a = await base.DATASET.get(KEYS.full, 'json');
  assert.ok(Object.keys(a).length > 0, 'an empty dataset would compare equal for free');

  const mutated = {
    DATASET: fakeKV(),
    DB: fakeD1({ rows: [{ ...ROWS[0], name: 'Manual Loft ' }, ROWS[1]] }),
    SITE_ORIGIN: 'https://x',
  };
  await runRefresh(mutated, fakeFetch());
  const c = await mutated.DATASET.get(KEYS.full, 'json');
  assert.notEqual(JSON.stringify(c), JSON.stringify(a), 'a changed name must be detected');
});

test('no DB binding fails the refresh rather than serving a locationless map', async () => {
  // There is no static file to degrade to, so the failure must be loud.
  const env = { DATASET: fakeKV(), SITE_ORIGIN: 'https://x' };
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.stale, true);
  assert.equal(r.version, null);
});

test('a D1 failure keeps last-known-good and flags stale, never an empty map', async () => {
  const env = {
    DATASET: fakeKV(), DB: fakeD1(), SITE_ORIGIN: 'https://x',
  };
  await runRefresh(env, fakeFetch());                 // seed a good dataset
  const before = await env.DATASET.get(KEYS.full, 'json');

  env.DB = fakeD1({ fail: true });
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.stale, true);

  const after = await env.DATASET.get(KEYS.full, 'json');
  assert.deepEqual(after, before, 'last-known-good must survive');
  const meta = await env.DATASET.get(KEYS.meta, 'json');
  assert.equal(meta.discovery_stale, true);
});

test('a failed nexus_cache sweep is reported as itself, not as an empty cache', async () => {
  // The sweep rethrows rather than degrading to an empty index. Both spellings
  // end in `stale`, so the assertion that distinguishes them is the REPORTED
  // ERROR: swallowing the sweep failure makes the refresh blame
  // "nexus_cache is empty", which sends the next reader to the wrong table.
  const db = fakeD1();
  const env = {
    DATASET: fakeKV(),
    DB: {
      ...db,
      prepare(sql) {
        if (sql.includes('nexus_cache')) throw new Error('nexus_cache write refused');
        return db.prepare(sql);
      },
    },
    SITE_ORIGIN: 'https://x',
  };
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.stale, true);
  assert.match(r.error, /nexus_cache write refused/);
  assert.doesNotMatch(r.error, /nexus_cache is empty/, 'the symptom must not replace the cause');
});

test('a pin whose mod Nexus calls deleted is withheld, alerted once, and never hidden', async () => {
  // The end of #900, through the real cron. `nexusStatus` makes modsByUid
  // answer for 99999 with `wastebinned`, which is what the live API does for a
  // deleted mod: it returns the node, it does not omit it.
  const gone = { ...ROWS[0], id: 'm2', name: 'Deleted Mod Pin', nexus_id: '99999' };
  const db = fakeD1({ rows: [...ROWS, gone] });
  // Two sweeps' worth of history, so the third confirms it. Written directly
  // because the point under test is the cron's response to a confirmation, not
  // the counting, which nexus-status.test.js covers.
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('99999', 'wastebinned', 2, new Date(Date.now() - 900_000).toISOString(),
    new Date(Date.now() - 300_000).toISOString());

  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  const r = await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'wastebinned' } }));
  assert.equal(r.stale, false, 'one mod being deleted is not a broken refresh');

  const full = await env.DATASET.get(KEYS.full, 'json');
  assert.deepEqual(Object.keys(full).sort(), ['m1', 'nexus-888'], 'the pin is off the map');
  assert.equal(db.one('SELECT status FROM locations WHERE id = ?', 'm2').status, 'published',
    'and the record is untouched, so Nexus reversing itself needs no human');

  const alerts = db.rows('SELECT * FROM alerts');
  assert.equal(alerts.length, 1, 'one alert for one deletion');
  assert.equal(alerts[0].source, 'refresh');
  assert.equal(alerts[0].severity, 'warn');
  assert.match(alerts[0].title, /99999/);
  assert.match(alerts[0].body, /Deleted Mod Pin/, 'the body names the pin, not just the mod id');
  assert.match(alerts[0].body, /WITHHELD/, 'and says the map has already changed');
  assert.match(alerts[0].body, /https:\/\/www\.nexusmods\.com\/cyberpunk2077\/mods\/99999/,
    'an alert that asks someone to go and look has to link to the thing');

  // Second tick, same day: the flag is already raised, so nothing is said again.
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'wastebinned' } }));
  assert.equal(db.rows('SELECT * FROM alerts').length, 1,
    'alerting every five minutes is how a channel gets muted');

  // And with the stored flag taken away, which is what two overlapping cron
  // runs look like (each crossing before the other has written), the alerts
  // table is the only thing left that can see the duplicate.
  db._db.prepare('UPDATE nexus_mod_status SET flagged_at = NULL WHERE nexus_id = ?').run('99999');
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'wastebinned' } }));
  assert.equal(db.rows('SELECT * FROM alerts').length, 1,
    'alertedSinceUtcMidnight is the backstop when the flag itself cannot dedup');
});

test('a hidden mod is alerted about and its pin stays up', async () => {
  const hiddenPin = { ...ROWS[0], id: 'm2', name: 'Hidden Mod Pin', nexus_id: '99999' };
  const db = fakeD1({ rows: [...ROWS, hiddenPin] });
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('99999', 'hidden', 2, new Date(Date.now() - 900_000).toISOString(),
    new Date(Date.now() - 300_000).toISOString());

  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'hidden' } }));

  const full = await env.DATASET.get(KEYS.full, 'json');
  assert.ok(full.m2, 'a recently hidden mod keeps its pin');
  const alerts = db.rows('SELECT * FROM alerts');
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /hidden on Nexus/);
  assert.match(alerts[0].body, /hidden for 7 days the pin comes off/);
  assert.equal(alerts[0].notify, 0, 'the registry handles it, so Discord is not told');
  assert.match(alerts[0].body, /https:\/\/www\.nexusmods\.com\/cyberpunk2077\/mods\/99999/,
    'and it has to be one click away, or nobody makes the trip');
});

test('a status the registry does not know still goes to Discord', async () => {
  const pin = { ...ROWS[0], id: 'm2', name: 'Odd Pin', nexus_id: '99999' };
  const db = fakeD1({ rows: [...ROWS, pin] });
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('99999', 'under_moderation', 2, new Date(Date.now() - 900_000).toISOString(),
    new Date(Date.now() - 300_000).toISOString());
  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'under_moderation' } }));
  const alerts = db.rows('SELECT * FROM alerts');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].notify, 1, 'nothing else will happen until a person looks');
});

test('a mod hidden for over a week is left out of the served dataset', async () => {
  const hiddenPin = { ...ROWS[0], id: 'm2', name: 'Hidden Mod Pin', nexus_id: '99999' };
  const db = fakeD1({ rows: [...ROWS, hiddenPin] });
  const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at, flagged_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('99999', 'hidden', 2000, eightDaysAgo, new Date(Date.now() - 300_000).toISOString(), eightDaysAgo);

  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'hidden' } }));
  const full = await env.DATASET.get(KEYS.full, 'json');
  assert.equal(full.m2, undefined);
  assert.equal(Object.keys(full).length, ROWS.length, 'and every other pin is still served');
});

test('a mod coming back raises a recovery alert and restores its pin', async () => {
  const gone = { ...ROWS[0], id: 'm2', name: 'Back From The Dead', nexus_id: '99999' };
  const db = fakeD1({ rows: [...ROWS, gone] });
  // Already confirmed deleted and flagged, which is the state the up edge has
  // to fire from.
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at, flagged_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('99999', 'wastebinned', 9, new Date(Date.now() - 3600_000).toISOString(),
    new Date(Date.now() - 300_000).toISOString(), new Date(Date.now() - 1800_000).toISOString());

  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  // Withheld first, so the restoration is a change and not a starting state.
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'wastebinned' } }));
  let full = await env.DATASET.get(KEYS.full, 'json');
  assert.equal(full.m2, undefined, 'precondition: the pin is withheld');

  // Nexus publishes it again.
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'published' } }));
  full = await env.DATASET.get(KEYS.full, 'json');
  assert.ok(full.m2, 'the pin is served again, with nobody involved');
  assert.equal(db.one('SELECT nexus_id FROM nexus_mod_status WHERE nexus_id = ?', '99999'), null);

  const recovery = db.rows("SELECT * FROM alerts WHERE severity = 'recovery'");
  assert.equal(recovery.length, 1, 'a silent recovery is how a hidden record stays hidden forever');
  assert.match(recovery[0].title, /back on Nexus: 99999/);
  assert.match(recovery[0].body, /withheld and is restored automatically/);
  assert.match(recovery[0].body, /https:\/\/www\.nexusmods\.com\/cyberpunk2077\/mods\/99999/);

  // Third tick, still published: the edge has passed and stays quiet.
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'published' } }));
  assert.equal(db.rows("SELECT * FROM alerts WHERE severity = 'recovery'").length, 1);
});

test('a recovery names a record the admin hid, because no sweep will un-hide it', async () => {
  const hiddenRecord = {
    ...ROWS[0], id: 'm2', name: 'Pulled By Hand', nexus_id: '99999', status: 'hidden',
  };
  const db = fakeD1({ rows: [...ROWS, hiddenRecord] });
  db._db.prepare(
    `INSERT INTO nexus_mod_status (nexus_id, status, streak, first_seen_at, last_seen_at, flagged_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('99999', 'hidden', 9, new Date(Date.now() - 3600_000).toISOString(),
    new Date(Date.now() - 300_000).toISOString(), new Date(Date.now() - 1800_000).toISOString());

  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  await runRefresh(env, fakeFetch({ nexusStatus: { 99999: 'published' } }));

  const recovery = db.rows("SELECT * FROM alerts WHERE severity = 'recovery'");
  assert.equal(recovery.length, 1);
  assert.match(recovery[0].body, /Still hidden in the registry: Pulled By Hand \(hidden\)/,
    'the one thing left to do is the one thing the alert has to say');
  assert.equal(db.one('SELECT status FROM locations WHERE id = ?', 'm2').status, 'hidden',
    'and it is still a human decision to reverse');
});

// A refresh that fails must never leave the API reporting itself healthy. On
// 2026-08-02 three consecutive production failures alerted Discord every five
// minutes while `/v1/health` stayed green and `last_refresh_at` sat frozen,
// because `readMeta` came back null and the meta write was skipped.

test('a 200 that is not JSON says which URL and what arrived', async () => {
  const html = '<!DOCTYPE html><html><title>Just a moment...</title></html>';
  const fetchImpl = async (url) => {
    if (String(url).includes('/subdistricts.json')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'text/html' },
        async json() { return JSON.parse(html); },
        async text() { return html; },
        clone() { return this; },
      };
    }
    return fakeFetch()(url, { body: '{"query":""}' });
  };

  const db = fakeD1();
  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  const r = await runRefresh(env, fetchImpl);

  assert.equal(r.stale, true);
  assert.match(r.error, /subdistricts\.json/, 'the alert has to name the fetch that broke');
  assert.match(r.error, /text\/html/);
  assert.match(r.error, /DOCTYPE/);
});

test('a failed cycle records itself even with no previous meta', async () => {
  const db = fakeD1();
  const env = { DATASET: fakeKV(), DB: db, SITE_ORIGIN: 'https://x' };
  // Nothing in KV: the state a first-ever run is in, and the state a null read
  // is indistinguishable from.
  const r = await runRefresh(env, fakeFetch({ nexusKnowsNothing: true }));
  assert.equal(r.stale, true);

  const meta = await env.DATASET.get(KEYS.meta, 'json');
  assert.ok(meta, 'skipping this write is what made an outage invisible');
  assert.equal(meta.discovery_stale, true);
  assert.ok(meta.last_error, 'and the error is kept, not just the flag');
  assert.ok(meta.last_refresh_at, 'the cron RAN: this must read as stale data, not a wedged cron');
});

test('a meta write that throws cannot swallow the alert', async () => {
  const db = fakeD1();
  const env = {
    DATASET: {
      async get() { return null; },
      async put() { throw new Error('KV unavailable'); },
    },
    DB: db,
    SITE_ORIGIN: 'https://x',
  };
  const r = await runRefresh(env, fakeFetch({ nexusKnowsNothing: true }));
  assert.equal(r.stale, true, 'the failure is still reported to the caller');
  assert.equal(db.rows("SELECT * FROM alerts WHERE title = 'Data API refresh failed'").length, 1,
    'the alert is the last line of defence; nothing that can fail may run after it');
});

test('a truncated result set fails the refresh rather than shrinking the map', async () => {
  const env = {
    DATASET: fakeKV(),
    DB: fakeD1({ rows: [ROWS[0]], count: 2 }), // returned 1, COUNT(*) says 2
    SITE_ORIGIN: 'https://x',
  };
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.stale, true);
  assert.match(r.error, /COUNT\(\*\)/);
});

test('an empty nexus_cache is refused rather than served image-less', async () => {
  // Cold table plus a Nexus that answers nothing: every record would serve with
  // thumbnail_url, picture_url and updated_at all null. That hashes cleanly and
  // would replace a good dataset with a stripped one, so it must fail into
  // last-known-good instead.
  const env = {
    DATASET: fakeKV(), DB: fakeD1(), SITE_ORIGIN: 'https://x',
  };
  const r = await runRefresh(env, fakeFetch({ nexusKnowsNothing: true }));
  assert.equal(r.stale, true);
  assert.match(r.error, /nexus_cache is empty/);
});

test('an empty locations table is refused, not materialized', async () => {
  const env = {
    DATASET: fakeKV(), DB: fakeD1({ rows: [] }), SITE_ORIGIN: 'https://x',
  };
  const r = await runRefresh(env, fakeFetch());
  assert.equal(r.stale, true);
  assert.match(r.error, /empty/i);
});

test('dismissed candidates keep a mod off the map under D1', async () => {
  const env = {
    DATASET: fakeKV(),
    DB: fakeD1({ dismissed: [] }), // 777 no longer dismissed
    SITE_ORIGIN: 'https://x',
  };
  await runRefresh(env, fakeFetch());
  const full = await env.DATASET.get(KEYS.full, 'json');
  // Still must not appear: nothing auto-publishes any more, dismissal only
  // controls whether it is reported as a candidate.
  assert.equal('nexus-777' in full, false);
});
