/*
 * NC Zoning Board admin dashboard.
 *
 * Phase 4c. The server side already exists (worker/src/admin.js); this is the
 * surface for it. No framework and no build step, matching the rest of the
 * site: a few hundred lines of DOM against a JSON API does not need one.
 *
 * Three rules run through the whole file:
 *
 * 1. A response is a success only when it says so. `res.ok` is checked
 *    explicitly and an unrecognised status is an error, never a fall-through to
 *    the happy path. Treating an unrecognised status as success renders
 *    "Signed in as undefined, collaborator access confirmed" against a 404.
 * 2. 403 and 503 are different things. 403 is "you are not a collaborator".
 *    503 `check_unavailable` is "GitHub could not be reached", which is not a
 *    refusal and is never worded as one.
 * 3. Writes send only fields that actually changed. The API rejects unknown
 *    keys with a 422 rather than ignoring them, so a typo is loud, but only if
 *    the client does not paper over it by resending everything.
 */

(() => {
  'use strict';

  // ------------------------------------------------------------- config --

  // Resolve by hostname, NOT "always production" the way the map does.
  //
  // The map reads the production API from every origin because there has never
  // been a deliberate dev dataset. Auth is the opposite case: the auth routes
  // reach dev before they reach main, so a dev page pointed at production would
  // call routes that do not exist there yet. dev talks to dev.
  const API = (() => {
    const override = new URLSearchParams(location.search).get('api');
    if (override === 'dev') return 'https://api-dev.nczoning.net';
    if (override === 'prod') return 'https://api.nczoning.net';
    return location.hostname === 'dev.nczoning.net'
      ? 'https://api-dev.nczoning.net'
      : 'https://api.nczoning.net';
  })();

  const CATEGORIES = ['location-overhaul', 'new-location', 'other'];
  const STATUSES = ['published', 'hidden', 'draft'];

  /** Exactly the fields the API will accept. Anything else is a 422. */
  const WRITABLE = [
    'name', 'authors', 'credits', 'coordinates', 'yaw', 'nexus_id',
    'description', 'category', 'tags', 'status', 'admin_notes',
    // Only ever sent for a record whose Nexus page holds another location; the
    // picker that produces it is not rendered otherwise, and readForm leaves
    // the key off entirely rather than sending null and clearing a mapping.
    'nexus_files',
  ];

  // Reasons the OAuth callback can bounce back with. `check_unavailable` is
  // deliberately worded as "cannot tell", not "denied". GitHub being
  // unreachable is not a statement about who you are, and telling an admin they
  // lack access because of a transient blip is a lie the UI should not tell.
  const CALLBACK_ERRORS = {
    bad_state: ['error', 'Login could not be verified. Start again from this page.'],
    oauth_failed: ['error', 'GitHub sign-in failed. Try again.'],
    not_authorised: ['error', 'That account is not a collaborator on the repository.'],
    check_unavailable: ['warn', 'Could not reach GitHub to confirm access. This is not a refusal. Try again shortly.'],
  };

  // --------------------------------------------------------------- state --

  const state = {
    login: null,
    locations: [],
    tags: [],
    submissions: [],
    candidates: [],
    dismissed: [],
    // What the Alerts tab last loaded, and the server's own count of what is
    // still unacknowledged. The count is kept separately because the list is
    // subject to the tab's limit and filter, and the Overview must not report
    // "3 open" when it merely fetched 3 of them.
    alerts: [],
    alertsUnacknowledged: 0,
    // What the Audit tab last fetched, held so a filter change re-renders
    // instead of re-fetching. The filter is applied to these rows and nowhere
    // else: `decisions/api-per-location-records` derives rather than asking the
    // server for a narrower answer, and at 14 rows the whole log is one fetch.
    audit: [],
    auditFilter: { actor: '', action: '', target: '' },
    // Pinned mods Nexus no longer calls published, with the pins that point at
    // them. Server state, not derived from the locations list: how many
    // consecutive sweeps have said so is a fact about a run of cron ticks, and
    // nothing in the browser can see it.
    nexusMods: [],
    // Set when this page has done something that changes what the map serves
    // and the rebuild is still in flight. Only the mod-status dismissal does:
    // it is the one control here whose effect lands in KV a moment after the
    // response comes back, so for that moment the registry and the origin
    // disagree BY DESIGN. Without this the drift row calls that a fault and
    // tells the reader to rebuild, which is exactly what is already happening.
    awaitingRebuild: false,
    selectedLocation: null,   // id, or '' for a new record
    selectedTag: null,        // slug, or '' for a new tag
    selectedSubmission: null, // submission id
    mods: [],                 // GET /admin/mods, loaded when the Mods tab opens
    selectedMod: null,        // nexus id
    // Which tab's detail pane the stacked layout is currently showing, so the
    // one back control and the one history entry know what to close. Null on a
    // wide screen, where the pane is beside the list rather than over it.
    detailTab: null,          // 'locations' | 'tags' | 'queue' | null
    queueStatus: 'pending',   // '' for every status
    // Each pane's mini-map, keyed by tab, held so it can be torn down before
    // its container is replaced. A Leaflet map on a removed node keeps its
    // resize and zoom handlers, and every record opened would leave one behind.
    miniMaps: { queue: null, locations: null },
    editing: false,           // detail view vs. the form; see selectLocation
    // District is computed by the materializer, not stored on the record, so it
    // is learned from /v1/locations when the Overview loads. Published records
    // only, which is what "district" means anyway.
    districtById: new Map(),
    // Structured rather than "shove it in the search box": the Overview tiles
    // filter by things free text cannot express (untagged, district),
    // and each one has to be individually removable from the chip row.
    filter: {
      q: '', status: '', category: '', tag: '', district: '', special: '',
    },
    // The API returns locations ordered by name, which is the default here too.
    // Sorting is client-side: the whole registry is already in memory, so a
    // round trip per sort would be slower and would fight the active filter.
    sort: { key: 'name', dir: 'asc' },
  };

  /** Human label for a filter, used on the chips. */
  const FILTER_LABELS = {
    q: 'search',
    status: 'status',
    category: 'category',
    tag: 'tag',
    district: 'district',
    special: '',
  };

  const SPECIAL_LABELS = {
    untagged: 'no tags',
    wip: 'WIP / Dummy id',
  };

  // ----------------------------------------------------------- DOM utils --

  const $ = (sel) => document.querySelector(sel);

  /**
   * Element builder. Text goes in via textContent, never innerHTML, so mod
   * names and admin notes cannot inject markup. This page renders strings
   * written by third parties on Nexus.
   */
  function h(tag, attrs = {}, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
  const replace = (el, ...nodes) => { clear(el).append(...nodes.flat().filter(Boolean)); return el; };

  // ------------------------------------------------------------- the clock --

  /**
   * Every timestamp the API returns is UTC. Every one rendered here is local
   * AND CARRIES ITS ZONE NAME.
   *
   * The zone name is part of the format rather than an option, because
   * `toLocaleString()` alone renders "28/07/2026, 15:00:00" with no marker at
   * all. Collaborators are spread across AEST and the northern hemisphere, so
   * one event reads as three different unmarked numbers ten hours apart.
   *
   * The canonical UTC value stays in `datetime` and on the `title`, where it
   * can be copied into a query or matched against a log line.
   *
   * `dateStyle`/`timeStyle` are unusable here: ECMA-402 throws a TypeError when
   * either is combined with `timeZoneName`, so the components are listed out.
   */
  const TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: 'short', day: '2-digit',
    hour: '2-digit', minute: '2-digit',
    timeZoneName: 'short',
  });

  /** A UTC timestamp as a labelled local string. Unparseable input passes through. */
  function formatTime(iso) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return String(iso ?? '');
    return TIME_FORMAT.format(ms);
  }

  /**
   * A `<time>` for a stored timestamp: local and labelled on screen, UTC in
   * `datetime` and on hover.
   */
  function timeEl(iso, attrs = {}) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return h('span', { class: 'muted', text: 'unknown' });
    return h('time', {
      datetime: iso,
      title: `${iso} (UTC, as stored)`,
      text: formatTime(iso),
      ...attrs,
    });
  }

  /**
   * A nexus id as a link to the mod page, wherever one is shown.
   *
   * Reviewing anything here almost always means looking at the mod: checking
   * the images, reading the description, seeing whether it is a location mod at
   * all. Retyping a six-digit number into a browser is the friction that stops
   * that happening.
   *
   * NOT every nexus_id is a mod. `WIP` and `Dummy` are valid values for a
   * record with no Nexus page (validate.js accepts them), and linking those
   * would send a reviewer to a 404 that looks like a deleted mod. Only digits
   * become links; the rest render as plain text.
   */
  const isRealNexusId = (id) => /^\d+$/.test(String(id ?? ''));

  const nexusUrl = (id) => `https://www.nexusmods.com/cyberpunk2077/mods/${id}`;

  function nexusLink(id, { label } = {}) {
    const text = label ?? String(id ?? '');
    if (!isRealNexusId(id)) return h('span', { class: 'mono', text });
    return h('a', {
      class: 'mono nexus-link',
      href: nexusUrl(id),
      target: '_blank',
      rel: 'noopener noreferrer',
      title: 'Open this mod on Nexus in a new tab',
    }, text);
  }

  // ------------------------------------------------------------ requests --

  /**
   * One JSON call. Always credentialed: the session is an HttpOnly cookie, and
   * the origin has to be in ADMIN_ORIGINS (worker/src/auth.js) for the browser
   * to send it. `*.pages.dev` preview URLs are NOT on that list, so a PR
   * preview cannot exercise auth; test on dev.nczoning.net.
   *
   * Never throws on an HTTP error: the status IS the information here, and
   * callers have to branch on 403 vs 503 vs 409 rather than on "it failed".
   */
  async function api(path, { method = 'GET', body, headers } = {}) {
    let res;
    try {
      res = await fetch(`${API}${path}`, {
        method,
        credentials: 'include',
        ...(body === undefined
          ? (headers ? { headers } : {})
          : {
            headers: { 'Content-Type': 'application/json', ...(headers || {}) },
            body: JSON.stringify(body),
          }),
      });
    } catch (err) {
      // Network-level: no status at all. Distinct from every HTTP status, and
      // in particular NOT reported as a refusal.
      return { ok: false, status: 0, body: {}, offline: true, error: String(err) };
    }
    const parsed = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body: parsed };
  }

  /**
   * Turn any non-2xx into a message, keeping the distinctions that matter.
   * Returns `[kind, message]` where kind is 'error' or 'warn'.
   */
  function describeFailure(res) {
    if (res.offline) return ['error', `Could not reach ${API}. Check your connection and retry.`];
    switch (res.status) {
      case 401:
        return ['error', 'Your session has expired. Reload the page and sign in again.'];
      case 403:
        return ['error', 'Refused: your account is not a collaborator on the repository.'];
      case 503:
        // Not a refusal. See rule 2 at the top of this file.
        return ['warn', 'GitHub could not be reached to confirm your access. This is not a refusal. Try again shortly.'];
      case 404:
        return ['error', 'Not found. It may have been deleted in another tab.'];
      case 409:
        // `detail` where the server sent one: the review routes use 409 for
        // several distinct conflicts, and one of them (another reviewer won the
        // race after this request had already written the location) is
        // specifically NOT "nothing was changed".
        if (res.body?.error === 'stale_write') {
          return ['error', 'This record changed after you opened it, so nothing was saved. '
            + 'The current version has been loaded; reapply your change and save again.'];
        }
        // The fallback only. An approval refused this way is handled where it
        // happens, because the submission is still pending and the reviewer can
        // approve it over the current record; see staleSubmission.
        if (res.body?.error === 'stale_submission') {
          return ['warn', 'The location changed after this submission was made, so nothing was '
            + 'applied and the submission is still pending. Reload and review it against the '
            + 'current record.'];
        }
        return ['error', res.body?.error === 'tag_exists'
          ? `A tag with the slug "${res.body.slug}" already exists.`
          : res.body?.detail || 'Conflict. Nothing was changed.'];
      case 422:
        return ['error', 'The server rejected this: ' + (res.body?.errors || ['validation failed']).join('; ')];
      case 400:
        return ['error', res.body?.error === 'empty_patch'
          ? 'Nothing changed, so nothing was sent.'
          : 'The request was malformed.'];
      case 500:
        // cascade_failed is the one 500 with something useful to say: the tag
        // was renamed but its links did not follow, which needs a person.
        return ['error', res.body?.error === 'cascade_failed'
          ? `The rename did not propagate: ${res.body.detail}. The registry and the location links are now out of step; do not retry, check the database.`
          : 'The server failed on this request. Nothing is guaranteed to have been written.'];
      default:
        // Anything unrecognised is an error, never a silent success.
        return ['error', `Unexpected response from ${API} (HTTP ${res.status}).`];
    }
  }

  function banner(kind, message, extra) {
    const box = h('div', { class: `notice ${kind}` }, message, extra || null);
    replace($('#banner'), box);
    box.scrollIntoView({ block: 'nearest' });
    return box;
  }

  const clearBanner = () => clear($('#banner'));

  // ---------------------------------------------------------------- gate --

  function renderGate(nodes) {
    document.body.classList.add('gate');
    replace($('#gate-body'), nodes);
  }

  const signInButton = (label = 'Sign in with GitHub') => h('button', {
    class: 'btn',
    type: 'button',
    text: label,
    onclick: () => {
      location.href = `${API}/auth/login?return_to=${encodeURIComponent(location.pathname)}`;
    },
  });

  async function signOut() {
    await api('/auth/logout', { method: 'POST' });
    location.replace(location.pathname);
  }

  /**
   * Decide whether this browser gets a dashboard.
   *
   * Success requires an explicit 200 AND collaborator === true. Everything
   * else falls to the final branch, including statuses this page has never
   * seen. Treating "not one of the failures I listed" as success is how the
   * stub once greeted a 404 with "Signed in as undefined".
   */
  async function checkSession(callbackBanner) {
    const res = await api('/auth/me');

    if (res.offline) {
      return renderGate([
        h('div', { class: 'notice error', text: `Could not reach ${API}.` }),
        signInButton('Retry'),
      ]);
    }

    if (res.status === 401) {
      return renderGate([
        callbackBanner,
        h('p', { class: 'muted', text: 'Sign in with a GitHub account that is a collaborator on the repository.' }),
        signInButton(),
      ]);
    }

    if (res.status === 503) {
      // Distinct from 403 on purpose.
      return renderGate([
        callbackBanner,
        h('div', { class: 'notice warn' },
          'Signed in as ', h('span', { class: 'who', text: res.body.login ?? 'unknown' }),
          ', but GitHub could not be reached to confirm access. This is not a refusal.'),
        signInButton('Retry'),
      ]);
    }

    if (res.status === 403) {
      return renderGate([
        callbackBanner,
        h('div', { class: 'notice error' },
          'Signed in as ', h('span', { class: 'who', text: res.body.login ?? 'unknown' }),
          ', which is not a collaborator on the repository.'),
        h('button', { class: 'btn secondary', type: 'button', text: 'Sign out', onclick: signOut }),
      ]);
    }

    if (res.status === 200 && res.body.collaborator === true) {
      state.login = res.body.login;
      return true;
    }

    return renderGate([
      callbackBanner,
      h('div', { class: 'notice error' },
        `Unexpected response from ${API} (HTTP ${res.status}). The auth routes may not be deployed there.`),
      signInButton('Retry'),
    ]);
  }

  // ----------------------------------------------------------- locations --

  const tagsOf = (loc) => loc.tags;

  /** Category, in the map's own pin colours. See .cat in admin.css. */
  const categoryTag = (category) => h('span', {
    class: `cat cat-${category}`,
    text: category.replace(/-/g, ' '),
  });

  function locationMatches(loc, f) {
    if (f.status && loc.status !== f.status) return false;
    if (f.category && loc.category !== f.category) return false;
    if (f.tag && !(loc.tags || []).includes(f.tag)) return false;
    if (f.district && state.districtById.get(loc.id) !== f.district) return false;
    if (f.special === 'untagged' && (loc.tags || []).length) return false;
    if (f.special === 'wip' && /^\d+$/.test(String(loc.nexus_id))) return false;
    // Trimmed here rather than on input: `q` is echoed back into the search box
    // by setFilter, so trimming on the way in deletes the space the moment it is
    // typed and no multi-word query can ever be entered.
    const q = f.q.trim().toLowerCase();
    if (!q) return true;
    const hay = [loc.name, loc.nexus_id, ...(loc.authors || []), ...(loc.tags || [])]
      .join(' ').toLowerCase();
    return hay.includes(q);
  }

  // Trimmed: `q` now holds the raw box contents, so a lone space is "no filter"
  // rather than a chip with nothing visible in it.
  const activeFilters = () => Object.entries(state.filter).filter(([, v]) => String(v).trim() !== '');

  /**
   * Apply a filter and show the result.
   *
   * `patch` merges, so a tile can narrow an existing filter rather than
   * replacing it. Pass `reset: true` for the Overview tiles, which mean "show
   * me these" rather than "and also these".
   */
  function setFilter(patch, { reset = false, go = false } = {}) {
    if (reset) {
      state.filter = { q: '', status: '', category: '', tag: '', district: '', special: '' };
    }
    Object.assign(state.filter, patch);
    // The selects are a second view of the same state, so they follow it.
    $('#loc-search').value = state.filter.q;
    $('#loc-status').value = state.filter.status;
    $('#loc-category').value = state.filter.category;
    renderLocations();
    if (go) switchTab('locations');
  }

  function renderChips() {
    const active = activeFilters();
    if (!active.length) return replace($('#loc-chips'));

    const chips = active.map(([key, value]) => h('span', { class: 'chip' },
      `${FILTER_LABELS[key] ? `${FILTER_LABELS[key]}: ` : ''}${
        key === 'special' ? SPECIAL_LABELS[value] ?? value : value}`,
      h('button', {
        type: 'button', text: '✕', title: `Remove this filter`,
        onclick: () => setFilter({ [key]: '' }),
      })));

    if (active.length > 1) {
      chips.push(h('button', {
        class: 'btn secondary', type: 'button', text: 'Clear all',
        onclick: () => setFilter({}, { reset: true }),
      }));
    }
    replace($('#loc-chips'), chips);
  }

  /**
   * Value to sort a row on. Dates compare as plain strings because they are all
   * ISO in UTC: the backfill normalises git's local offsets to `Z` precisely so
   * this holds. Mixed offsets would sort by their text, not by their instant.
   */
  function sortValue(loc, key) {
    if (key === 'added_at' || key === 'modified_at') return loc[key] ?? '';
    return String(loc[key] ?? '').toLowerCase();
  }

  function sortLocations(rows) {
    const { key, dir } = state.sort;
    const sign = dir === 'desc' ? -1 : 1;
    const isDate = key === 'added_at' || key === 'modified_at';
    return [...rows].sort((a, b) => {
      const av = sortValue(a, key);
      const bv = sortValue(b, key);
      // Ties fall back to name, so a re-sort of the same data cannot reshuffle
      // rows that compare equal.
      if (av === bv) return String(a.name).localeCompare(String(b.name));
      // Dates compare by codepoint, NOT localeCompare. They are fixed-format
      // ISO in UTC, so codepoint order is chronological order, whereas locale
      // collation is free to reorder the punctuation these are full of.
      if (isDate) return sign * (av < bv ? -1 : 1);
      // Text does use localeCompare: names carry accents and case that a
      // codepoint comparison orders in ways nobody reading the table expects.
      return sign * av.localeCompare(bv);
    });
  }

  /**
   * Click a header to sort by it, click the same one again to reverse.
   *
   * A new column starts descending for the dates and ascending for the text
   * ones, because "most recently modified" is the question a date column is
   * there to answer, and "A first" is the question a name column is.
   */
  function setSort(key) {
    const dateKey = key === 'added_at' || key === 'modified_at';
    state.sort = state.sort.key === key
      ? { key, dir: state.sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: dateKey ? 'desc' : 'asc' };
    renderLocations();
  }

  /** Wire the sortable headers once, and keep aria-sort in step with state. */
  function renderSortHeaders() {
    for (const th of document.querySelectorAll('#loc-table th[data-sort]')) {
      const key = th.dataset.sort;
      const active = state.sort.key === key;
      th.setAttribute('aria-sort', active
        ? (state.sort.dir === 'asc' ? 'ascending' : 'descending')
        : 'none');
      th.classList.toggle('sorted', active);
      th.classList.toggle('desc', active && state.sort.dir === 'desc');
      if (!th.dataset.wired) {
        th.dataset.wired = '1';
        th.tabIndex = 0;
        th.addEventListener('click', () => setSort(key));
        // Keyboard parity: a header that only responds to a mouse is a control
        // half the people using it cannot reach.
        th.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSort(key); }
        });
      }
    }
  }

  function renderLocations() {
    renderSortHeaders();
    const shown = sortLocations(state.locations.filter((l) => locationMatches(l, state.filter)));

    replace($('#loc-rows'), shown.map((loc) => h('tr', {
      'aria-selected': loc.id === state.selectedLocation ? 'true' : 'false',
      onclick: () => selectLocation(loc.id),
      style: 'cursor:pointer',
    },
    h('td', {}, loc.name),
    h('td', {}, categoryTag(loc.category)),
    h('td', {}, tagsOf(loc).map((t) => h('span', {
      class: 'badge',
      text: t,
    }))),
    h('td', {},
      h('span', { class: `badge status-${loc.status}`, text: loc.status })),
    h('td', {}, whenCell(loc.added_at)),
    h('td', {}, whenCell(loc.modified_at)),
    // stopPropagation, or opening the mod page also selects the row behind it.
    h('td', { onclick: (e) => e.stopPropagation() }, nexusLink(loc.nexus_id)))));

    $('#loc-count').textContent = shown.length === state.locations.length
      ? `${shown.length} locations`
      : `${shown.length} of ${state.locations.length} locations`;
    renderChips();
  }

  /** @returns {Promise<boolean>} whether the read succeeded. See refreshAll. */
  async function loadLocations() {
    const res = await api('/admin/locations');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      return false;
    }
    state.locations = res.body.locations || [];
    renderLocations();
    return true;
  }

  // -------------------------------------------------------- record editor --

  /** Read the editor form into a payload of writable fields only. */
  function readLocationForm(form) {
    const val = (name) => form.elements[name]?.value ?? '';
    const trimmed = (name) => val(name).trim();

    // A blank X or Y becomes null, NOT 0. `Number('')` is 0, which would place
    // a new record at the world origin and look like a deliberate coordinate;
    // null fails the server's finite-number check and says so against the field.
    const num = (raw) => (raw === '' ? null : Number(raw));
    const nums = ['x', 'y', 'z'].map((k) => trimmed(`coord_${k}`));
    const coordinates = nums[2] === ''
      ? [num(nums[0]), num(nums[1])]
      : [num(nums[0]), num(nums[1]), num(nums[2])];

    const yawRaw = trimmed('yaw');
    const creditsRaw = trimmed('credits');
    const notesRaw = trimmed('admin_notes');

    return {
      name: trimmed('name'),
      nexus_id: trimmed('nexus_id'),
      category: val('category'),
      status: val('status'),
      coordinates,
      // Blank means "no value", which the API models as null, not as 0 or "".
      yaw: yawRaw === '' ? null : Number(yawRaw),
      credits: creditsRaw === '' ? null : creditsRaw,
      admin_notes: notesRaw === '' ? null : notesRaw,
      description: val('description'),
      authors: trimmed('authors').split(',').map((a) => a.trim()).filter(Boolean),
      tags: [...form.querySelectorAll('input[name="tag"]:checked')].map((i) => i.value),
      // Present only when the download picker was rendered, i.e. only when this
      // record shares its Nexus page with another. Everywhere else the key is
      // absent and diffPayload skips it, so the stored mapping is untouched.
      ...(form.querySelector('[data-field="nexus_files"]')
        ? (() => {
          const picked = [...form.querySelectorAll('input[name="nexus_file"]:checked')]
            .map((i) => i.value);
          // Nothing ticked is null, not [], matching what the server stores.
          // Otherwise every save of an unmapped record would look like a change.
          return { nexus_files: picked.length ? picked : null };
        })()
        : {}),
    };
  }

  const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  /**
   * Only what changed.
   *
   * This is why the API's reject-unknown-keys behaviour stays useful: if the
   * client resent the whole record every time, a field the server does not
   * know about would come back on every save and the 422 would be noise rather
   * than a signal. It also makes `modified_at` mean something.
   */
  function diffPayload(current, original) {
    const patch = {};
    for (const key of WRITABLE) {
      // A key the form did not produce at all is not "changed to undefined".
      // `nexus_files` is only present when the download picker was rendered,
      // and a missing picker must leave the stored mapping alone.
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
      if (!sameValue(current[key], original[key])) patch[key] = current[key];
    }
    return patch;
  }

  const field = (label, control, hint, extra) => h('div', { class: 'field', 'data-field': control.name || control.dataset?.field },
    h('label', { text: label }), control,
    hint ? h('p', { class: 'muted', text: hint }) : null,
    extra || null);

  const input = (name, value, attrs = {}) => h('input', { name, value: value ?? '', ...attrs });

  const select = (name, options, value) => h('select', { name },
    options.map((o) => {
      const opt = h('option', { value: o, text: typeof o === 'string' ? o.replace(/-/g, ' ') : o });
      if (o === value) opt.selected = true;
      return opt;
    }));

  function tagPicker(selected) {
    return h('div', { class: 'tag-picker', 'data-field': 'tags' },
      state.tags.map((t) => {
        const box = h('input', { type: 'checkbox', name: 'tag', value: t.slug });
        box.checked = selected.includes(t.slug);
        return h('label', { title: t.description || '' }, box, t.name || t.slug);
      }));
  }

  /**
   * The download picker, for a record that shares its Nexus page with another.
   *
   * Rendered only in that case. A page with several downloads and one location
   * is the normal shape (229 of 294 pages) and needs no mapping: it takes the
   * whole listing. Asking there would be a question with one right answer on
   * three quarters of the registry.
   *
   * The download list is a live Nexus fact the client does not hold, so it is
   * fetched per record. That request only ever happens for a contested record,
   * which today is two of them.
   */
  function downloadPicker(loc, others) {
    const box = h('div', { class: 'tag-picker', 'data-field': 'nexus_files' },
      h('span', { class: 'muted', text: 'Loading downloads…' }));

    api(`/admin/locations/${encodeURIComponent(loc.id)}`).then((res) => {
      const downloads = res.body?.page?.downloads ?? [];
      replace(box);
      if (!downloads.length) {
        // No breakdown stored yet: the cron refills it on this mod's next
        // listing fetch. Say so rather than showing an empty box that looks
        // like "this page has no downloads".
        box.append(h('span', {
          class: 'muted',
          text: 'No download breakdown cached yet. It appears after the next archive refresh.',
        }));
        return;
      }
      const selected = loc.nexus_files ?? [];
      for (const d of downloads) {
        const cb = h('input', { type: 'checkbox', name: 'nexus_file', value: d.name });
        cb.checked = selected.includes(d.name);
        box.append(h('label', {
          title: (d.files || []).join('\n') || 'no archive files in this download',
        }, cb, d.name));
      }
    }).catch(() => {
      replace(box);
      box.append(h('span', { class: 'muted', text: 'Could not load the download list.' }));
    });

    return field('Which download is this?', box,
      `This Nexus page is also ${others.length === 1 ? 'used by' : 'used by'} `
      + `${others.map((o) => o.name).join(', ')}. Tick the download(s) this record ships, `
      + 'so an installed-mod check cannot match the other record\'s files. '
      + 'Left blank, this record is served no archives at all.');
  }

  const BLANK_LOCATION = {
    id: '', name: '', nexus_id: '', category: 'new-location', status: 'draft',
    coordinates: ['', '', ''], yaw: null, credits: null,
    admin_notes: null, description: '', authors: [], tags: [], nexus_files: null,
  };

  function renderLocationEditor(loc) {
    const isNew = !loc.id;
    const [x, y, z] = loc.coordinates ?? ['', '', ''];

    // A link that follows what is typed, so a nexus id can be checked against
    // the actual mod page before the record is saved. That check is the whole
    // reason the field is hand-entered rather than picked from a list.
    const nexusInput = input('nexus_id', loc.nexus_id, { placeholder: '12345, WIP or Dummy' });
    const nexusOpen = h('a', {
      class: 'field-link', target: '_blank', rel: 'noopener noreferrer', text: 'open on Nexus',
    });
    const syncNexusLink = () => {
      const id = nexusInput.value.trim();
      nexusOpen.hidden = !isRealNexusId(id);
      if (!nexusOpen.hidden) nexusOpen.href = nexusUrl(id);
    };
    nexusInput.addEventListener('input', syncNexusLink);
    syncNexusLink();

    const form = h('form', { autocomplete: 'off', onsubmit: (e) => e.preventDefault() },
      field('Name', input('name', loc.name, { required: true, minlength: '3' })),
      h('div', { class: 'field row' },
        field('Category', select('category', CATEGORIES, loc.category)),
        field('Status', select('status', STATUSES, loc.status))),
      field('Nexus ID', nexusInput, null, nexusOpen),
      // One data-field for all three, because the validator reports on
      // `coordinates` as a unit ("coordinates must all be finite numbers") and
      // an error that cannot find its input is an error nobody sees.
      h('div', { class: 'field row', 'data-field': 'coordinates' },
        field('X', input('coord_x', x, { type: 'number', step: 'any' })),
        field('Y', input('coord_y', y, { type: 'number', step: 'any' })),
        field('Z', input('coord_z', z ?? '', { type: 'number', step: 'any' }))),
      field('Yaw', input('yaw', loc.yaw ?? '', { type: 'number', step: 'any', placeholder: 'blank for none' })),
      field('Authors', input('authors', (loc.authors || []).join(', '), { placeholder: 'comma separated' })),
      field('Credits', input('credits', loc.credits ?? '', { placeholder: 'blank for none' })),
      field('Description', h('textarea', { name: 'description', maxlength: '500' }, loc.description || '')),
      field('Tags', tagPicker(loc.tags || [])),
      // Only when another record already points at this Nexus page. Computed
      // from the list the dashboard already holds, so the extra request the
      // picker makes happens for those records and nowhere else.
      (() => {
        if (isNew || !isRealNexusId(String(loc.nexus_id))) return null;
        const others = (state.locations || [])
          .filter((l) => String(l.nexus_id) === String(loc.nexus_id) && l.id !== loc.id);
        return others.length ? downloadPicker(loc, others) : null;
      })(),
      field('Admin notes', h('textarea', { name: 'admin_notes', placeholder: 'internal, never served on /v1' },
        loc.admin_notes || '')),
    );

    // Under the coordinates it follows, so the pin moves where the eye already is.
    form.querySelector('[data-field="coordinates"]').after(locationMap(loc, form));

    const dirtyLabel = h('span', { class: 'dirty-summary' });
    const saveBtn = h('button', { class: 'btn', type: 'button', text: isNew ? 'Create' : 'Save changes' });

    const refreshDirty = () => {
      if (isNew) { dirtyLabel.textContent = ''; return; }
      const patch = diffPayload(readLocationForm(form), loc);
      const keys = Object.keys(patch);
      dirtyLabel.textContent = keys.length ? `will send: ${keys.join(', ')}` : 'no changes';
      saveBtn.disabled = keys.length === 0;
    };
    form.addEventListener('input', refreshDirty);
    form.addEventListener('change', refreshDirty);

    saveBtn.onclick = () => saveLocation(loc, form, saveBtn);

    const actions = h('div', { class: 'editor-actions' },
      saveBtn,
      h('button', {
        // Cancel goes back to reading the record, not to nothing. You were
        // looking at it before you chose to edit.
        class: 'btn secondary', type: 'button', text: 'Cancel',
        onclick: () => {
          state.editing = false;
          if (isNew) selectLocation(null);
          else renderLocationDetail(loc);
        },
      }),
      dirtyLabel,
      h('span', { class: 'spacer' }),
      isNew ? null : h('button', {
        class: 'btn danger', type: 'button', text: 'Delete',
        onclick: () => deleteLocation(loc),
      }),
    );

    replace($('#loc-editor'),
      h('h2', { text: isNew ? 'New location' : `Editing: ${loc.name}` }),
      isNew ? null : h('p', { class: 'muted' }, `id ${loc.id} · modified `, timeEl(loc.modified_at)),
      form, actions);

    refreshDirty();
    if (isNew) saveBtn.disabled = false;
  }

  const TAG_FIELDS = ['slug', 'name', 'description', 'sort_order'];

  /**
   * Paint server-side field errors next to the inputs they belong to.
   *
   * `fields` is the form's own writable set: the location list for the record
   * editor, the tag list for the tag editor. Using one shared list would leave
   * "slug must be lowercase…" with nowhere to land, and an error the admin has
   * to hunt for reads as "the save just did not work".
   */
  function applyFieldErrors(form, errors, fields = WRITABLE) {
    form.querySelectorAll('.field.invalid').forEach((el) => {
      el.classList.remove('invalid');
      el.querySelector('.msg')?.remove();
    });
    for (const message of errors) {
      // The validator's messages lead with the field name where there is one
      // ("name must be…"), with two shapes that do not. Anything still
      // unmatched shows in the banner, so nothing is swallowed.
      const key = message.startsWith('unknown tag(s)') ? 'tags'
        : message.startsWith('id cannot be set') ? null
          : fields.find((k) => message.startsWith(k) || message.startsWith(`unknown field: ${k}`));
      const target = key && form.querySelector(`.field[data-field="${key}"]`);
      if (!target) continue;
      target.classList.add('invalid');
      target.append(h('p', { class: 'msg', text: message }));
    }
  }

  async function saveLocation(loc, form, button) {
    const isNew = !loc.id;
    const current = readLocationForm(form);
    const payload = isNew ? current : diffPayload(current, loc);

    if (!isNew && Object.keys(payload).length === 0) {
      banner('warn', 'Nothing changed, so nothing was sent.');
      return;
    }

    button.disabled = true;
    const res = isNew
      ? await api('/admin/locations', { method: 'POST', body: payload })
      : await api(`/admin/locations/${encodeURIComponent(loc.id)}`, {
        method: 'PATCH',
        body: payload,
        // The version this editor was opened on. The server applies the write
        // only while the record still carries it, so two admins editing the
        // same record cannot silently overwrite each other.
        headers: { 'If-Match': `"${loc.modified_at}"` },
      });
    button.disabled = false;

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      if (res.status === 422) applyFieldErrors(form, res.body.errors || []);
      // A stale write comes back with the record as it stands now. Load it, so
      // the next save is against a version that exists and the admin can see
      // what they would have overwritten.
      if (res.body?.error === 'stale_write' && res.body.current) {
        await loadLocations();
        renderLocationEditor(res.body.current);
      }
      return;
    }

    await loadLocations();
    // Tag usage counts live on the tag records, and a location's tags just
    // moved. Without this the Tags tab and the slug-rename warning keep
    // showing the count from before the edit. That warning exists to say how
    // many records a rename will re-point, so a stale count there is the one
    // number that must not be wrong.
    if (Object.prototype.hasOwnProperty.call(payload, 'tags')) await loadTags();

    // Back to reading it: the save is done, so the form has nothing left to say.
    state.editing = false;
    selectLocation(res.body.location.id);
    // AFTER selectLocation, not before: it calls clearBanner(), so a
    // confirmation set first is wiped by the navigation that follows it. Every
    // successful save reported nothing at all.
    banner('ok', isNew
      ? `Created "${res.body.location.name}".`
      : `Saved ${Object.keys(payload).join(', ')} on "${res.body.location.name}".`);
  }

  async function deleteLocation(loc) {
    // `hidden` keeps the row and pulls the pin; delete is for records that
    // should never have existed. Say so, rather than asking "are you sure?".
    const ok = confirm(
      `Delete "${loc.name}" outright?\n\n`
      + 'The full record is preserved in the audit log, so this is recoverable. If you only '
      + 'only want it off the map, set the status to "hidden" instead.',
    );
    if (!ok) return;

    const res = await api(`/admin/locations/${encodeURIComponent(loc.id)}`, { method: 'DELETE' });
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    banner('ok', `Deleted "${loc.name}". The record is in the audit log if you need it back.`);
    state.selectedLocation = null;
    // This clears the pane itself rather than going through selectLocation, so
    // it has to unwind the stacked-layout view switch on its own.
    closeDetail();
    releaseMiniMap('locations');
    await loadLocations();
    replace($('#loc-editor'), h('p', { class: 'muted', text: 'Select a location to view it, or create a new one.' }));
  }

  /**
   * Read-only view of a record.
   *
   * Opening a record shows it; changing it is a separate act. A row click that
   * opened a live form would make every browse a potential edit: one stray
   * keystroke in a focused field marks a record dirty that was only being read.
   */
  /**
   * The mod's install-file fingerprint: the `.archive` / `.xl` names a consumer
   * matches against the player's `archive/pc/mod/` to decide whether the mod is
   * installed. Cron-owned and read-only here.
   *
   * Worth a row of its own because `/v1` collapses two different situations
   * into the same empty array on purpose: an unread listing and a mod that
   * ships no archive at all both serve `[]`, and a consumer is told to treat
   * both as unknown. This is the one screen that separates them, which is what
   * makes "why is this pin's file list empty?" answerable.
   */
  function archivesCell(loc) {
    // WIP and Dummy are valid nexus_ids with no mod page behind them, so there
    // is nothing to read and never will be. Saying "not read yet" there would
    // promise a fetch that is never going to happen.
    if (!isRealNexusId(loc.nexus_id)) {
      return h('span', { class: 'muted', text: 'no Nexus page to read files from' });
    }
    const names = loc.archives || [];
    const state = loc.archives_state || 'unknown';
    if (state === 'unknown') {
      return h('span', { class: 'muted', text: 'not read yet; a cron tick will fetch it' });
    }
    if (!names.length) {
      return h('span', { class: 'muted', text: 'none: this mod ships no .archive or .xl' });
    }
    return h('div', {},
      h('ul', { class: 'archive-list' }, names.map((n) => h('li', { class: 'mono', text: n }))),
      state === 'stale'
        ? h('p', {
          class: 'muted archive-note',
          text: 'Read against an earlier upload. The mod has re-uploaded since, so a refetch is pending.',
        })
        : null);
  }

  // ---------------------------------------------------------------- mods --
  //
  // A mod holds the fields its locations share (migration 0013). Inheritance is
  // by value: a location follows the mod on a field while it holds the mod's
  // value, and editing the mod rewrites exactly those. So "follows" is worked
  // out here by comparing, and there is no flag to read or keep in step.

  const MOD_SHARED = ['category', 'authors', 'credits', 'description', 'tags'];
  const isModId = (id) => /^\d+$/.test(String(id ?? ''));

  /** A shared field's value in a form both a mod and a location compare equal in. */
  const sharedValue = (key, v) => {
    if (key === 'tags') return [...(v ?? [])].sort();
    if (key === 'credits') return v || null;
    if (key === 'description') return v ?? '';
    return v;
  };
  const follows = (loc, mod, key) => sameValue(sharedValue(key, loc[key]), sharedValue(key, mod[key]));

  /**
   * The mod a location belongs to, under its details: what it inherits, what
   * it holds for itself, and the way into the mod editor. Loaded after the
   * detail renders, so opening a record is never slowed by it.
   */
  function modSection(loc) {
    const box = h('div', { class: 'mod-summary' }, h('p', { class: 'muted', text: 'Loading the mod…' }));
    (async () => {
      const res = await api(`/admin/mods/${encodeURIComponent(loc.nexus_id)}`);
      if (!box.isConnected) return;
      if (!res.ok) {
        replace(box, h('p', { class: 'muted', text: 'The mod could not be loaded.' }));
        return;
      }
      const { mod, locations } = res.body;
      const own = MOD_SHARED.filter((k) => !follows(loc, mod, k));
      replace(box,
        h('h3', { text: `Mod: ${mod.display_name || mod.nexus_title || mod.nexus_id}` }),
        h('p', { class: 'muted', text: own.length
          ? `One of ${locations.length} location(s). Has its own ${own.map(fieldPhrase).join(', ')}; follows the mod for the rest.`
          : `One of ${locations.length} location(s). Follows the mod on every shared field.` }),
        h('button', {
          class: 'btn secondary', type: 'button', text: 'Edit the mod',
          onclick: () => renderModEditor(loc.nexus_id, loc.id),
        }));
    })();
    return box;
  }

  function readModForm(form) {
    const val = (name) => form.elements[name]?.value ?? '';
    const orNull = (name) => (val(name).trim() === '' ? null : val(name).trim());
    return {
      display_name: orNull('display_name'),
      category: val('category'),
      authors: val('authors').split(',').map((a) => a.trim()).filter(Boolean),
      credits: orNull('credits'),
      description: val('description'),
      tags: [...form.querySelectorAll('input[name="tag"]:checked')].map((i) => i.value),
      admin_notes: orNull('admin_notes'),
    };
  }

  /**
   * Edit a mod. Says, before saving, how many locations each change will
   * rewrite: a mod edit is the one write in the dashboard that reaches records
   * the reviewer is not looking at, so the reach is shown rather than implied.
   *
   * @param {string} nexusId
   * @param {string|null} fromLocation  the location to go back to, if any
   */
  async function renderModEditor(nexusId, fromLocation = null, pane = '#loc-editor') {
    // Opened from the Mods tab it renders there, and its location rows lead
    // across to the Locations tab; opened from a location it replaces that
    // location's pane and leads back to it.
    const inModsTab = pane === '#mod-editor';
    clearBanner();
    const res = await api(`/admin/mods/${encodeURIComponent(nexusId)}`);
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    const { mod, locations } = res.body;

    const form = h('form', { autocomplete: 'off', onsubmit: (e) => e.preventDefault() },
      field('Display name', input('display_name', mod.display_name ?? '', { placeholder: mod.nexus_title || 'the Nexus title' }),
        'Blank uses the Nexus title. Set it only when that title reads badly on the map.'),
      field('Category', select('category', CATEGORIES, mod.category)),
      field('Authors', input('authors', mod.authors.join(', '), { placeholder: 'comma separated' })),
      field('Credits', input('credits', mod.credits ?? '', { placeholder: 'blank for none' })),
      field('Description', h('textarea', { name: 'description', maxlength: '500' }, mod.description || '')),
      field('Tags', tagPicker(mod.tags)),
      field('Admin notes', h('textarea', { name: 'admin_notes', placeholder: 'internal, never served on /v1' }, mod.admin_notes || '')));

    const reach = h('p', { class: 'muted mod-reach' });
    const saveBtn = h('button', { class: 'btn', type: 'button', text: 'Save the mod' });

    const changes = () => {
      const current = readModForm(form);
      return Object.fromEntries(Object.entries(current).filter(([k, v]) => (MOD_SHARED.includes(k)
        ? !sameValue(sharedValue(k, v), sharedValue(k, mod[k]))
        : (v ?? null) !== (mod[k] ?? null))));
    };
    const refresh = () => {
      const patch = changes();
      const keys = Object.keys(patch);
      saveBtn.disabled = keys.length === 0;
      if (!keys.length) { reach.textContent = 'No changes.'; return; }
      const parts = keys.filter((k) => MOD_SHARED.includes(k)).map((k) => {
        const n = locations.filter((l) => follows(l, mod, k)).length;
        return `${fieldPhrase(k)} on ${n} of ${locations.length}`;
      });
      reach.textContent = parts.length
        ? `Saving rewrites ${parts.join('; ')} location(s). Locations with their own value keep it.`
        : 'Saving changes the mod only. No location is rewritten.';
    };
    form.addEventListener('input', refresh);
    form.addEventListener('change', refresh);

    saveBtn.onclick = async () => {
      saveBtn.disabled = true;
      const out = await api(`/admin/mods/${encodeURIComponent(nexusId)}`, {
        method: 'PATCH', body: changes(), headers: { 'If-Match': `"${mod.modified_at}"` },
      });
      saveBtn.disabled = false;
      if (!out.ok) {
        const [kind, message] = describeFailure(out);
        banner(kind, out.status === 409 ? 'Someone else saved this mod since you opened it. It has been reloaded: check it and save again.' : message);
        if (out.status === 409) renderModEditor(nexusId, fromLocation, pane);
        return;
      }
      await loadLocations();
      if (inModsTab) await loadMods();
      await renderModEditor(nexusId, fromLocation, pane);
      banner('ok', `Saved the mod. ${out.body.locations_updated.length} location(s) rewritten.`);
    };

    const rows = locations.map((l) => {
      const own = MOD_SHARED.filter((k) => !follows(l, mod, k));
      return h('tr', {
        style: 'cursor:pointer',
        onclick: () => { if (inModsTab) switchTab('locations'); selectLocation(l.id); },
      },
        h('td', { text: l.name }),
        h('td', { class: own.length ? null : 'muted', text: own.length ? own.map(fieldPhrase).join(', ') : 'follows the mod' }));
    });

    replace($(pane),
      h('h2', { text: `Mod: ${mod.display_name || mod.nexus_title || mod.nexus_id}` }),
      h('p', { class: 'muted' }, 'Nexus ', nexusLink(mod.nexus_id), ` · ${locations.length} location(s) · modified `, timeEl(mod.modified_at)),
      form,
      reach,
      h('div', { class: 'editor-actions' },
        saveBtn,
        h('button', {
          class: 'btn secondary', type: 'button', text: fromLocation ? 'Back to the location' : 'Close',
          onclick: () => (inModsTab ? selectMod(null) : selectLocation(fromLocation ?? null)),
        })),
      h('h3', { text: 'Its locations' }),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', { text: 'Location' }), h('th', { text: 'Own values' }))),
        h('tbody', {}, rows))));
    refresh();
  }

  // ------------------------------------------------------------ mods tab --

  async function loadMods() {
    const res = await api('/admin/mods');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      return;
    }
    state.mods = res.body.mods || [];
    renderMods();
  }

  const modTitle = (m) => m.display_name || m.nexus_title || `mod ${m.nexus_id}`;

  const MOD_FILTERS = {
    several: (m) => m.locations > 1,
    own: (m) => m.own_values > 0,
    empty: (m) => m.locations === 0,
    named: (m) => Boolean(m.display_name) || m.has_notes,
  };

  function renderMods() {
    const q = $('#mod-search').value.trim().toLowerCase();
    const filter = MOD_FILTERS[$('#mod-filter').value] ?? (() => true);
    const all = state.mods ?? [];
    const shown = all
      .filter(filter)
      .filter((m) => !q || modTitle(m).toLowerCase().includes(q) || m.nexus_id.includes(q))
      // Most locations first: the mods worth managing as mods are the big ones.
      .sort((a, b) => b.locations - a.locations || modTitle(a).localeCompare(modTitle(b)));

    replace($('#mod-rows'), shown.map((m) => h('tr', {
      'aria-selected': m.nexus_id === state.selectedMod ? 'true' : 'false',
      style: 'cursor:pointer',
      onclick: () => selectMod(m.nexus_id),
    },
    h('td', {}, modTitle(m), m.display_name ? h('span', { class: 'muted', text: ' (display name)' }) : null),
    h('td', { class: m.locations ? null : 'notice-text', text: m.locations ? String(m.locations) : 'none' }),
    h('td', { class: m.own_values ? null : 'muted', text: m.own_values ? `${m.own_values} of ${m.locations}` : '—' }),
    h('td', {}, nexusLink(m.nexus_id)))));

    const empty = all.filter(MOD_FILTERS.empty).length;
    $('#mod-count').textContent = `${shown.length} shown of ${all.length} mods.${empty ? ` ${empty} with no locations left.` : ''}`;
  }

  /**
   * Open a mod in the Mods tab. A mod with no locations gets a delete button
   * instead of the editor's location list: there is nothing left to inherit
   * from it, and its tag links block deleting those tags.
   */
  async function selectMod(nexusId) {
    state.selectedMod = nexusId;
    clearBanner();
    if (nexusId === null) {
      closeDetail();
      renderMods();
      return replace($('#mod-editor'), h('p', { class: 'muted', text: 'Select a mod to edit it.' }));
    }
    renderMods();
    openDetail('mods');
    const summary = (state.mods ?? []).find((m) => m.nexus_id === nexusId);
    if (summary && summary.locations === 0) {
      return replace($('#mod-editor'),
        h('h2', { text: `Mod: ${modTitle(summary)}` }),
        h('p', { class: 'muted', text: 'No location points at this mod any more. It is kept only by its own row, and its tag links stop those tags being deleted.' }),
        h('div', { class: 'editor-actions' },
          h('button', {
            class: 'btn danger', type: 'button', text: 'Delete this mod',
            onclick: async () => {
              const res = await api(`/admin/mods/${encodeURIComponent(nexusId)}`, { method: 'DELETE' });
              if (!res.ok) {
                const [kind, message] = describeFailure(res);
                return banner(kind, message);
              }
              await loadMods();
              selectMod(null);
              banner('ok', `Deleted the empty mod ${nexusId}. It is in the audit log if it is needed again.`);
            },
          }),
          h('button', { class: 'btn secondary', type: 'button', text: 'Close', onclick: () => selectMod(null) })));
    }
    return renderModEditor(nexusId, null, '#mod-editor');
  }

  function renderLocationDetail(loc) {
    const row = (label, value, cls) => [
      h('dt', { text: label }),
      value === null || value === undefined || value === ''
        ? h('dd', { class: 'empty', text: 'not set' })
        : h('dd', { class: cls || null }, value),
    ];

    const coords = loc.coordinates.map((n) => Number(n).toFixed(3)).join(', ');

    replace($('#loc-editor'),
      h('h2', { text: loc.name }),
      h('div', { class: 'detail' }, h('dl', {},
        row('Status', h('span', { class: `badge status-${loc.status}`, text: loc.status })),
        row('Category', categoryTag(loc.category)),
        row('Tags', tagsOf(loc).length
          ? tagsOf(loc).map((t) => h('span', { class: 'badge', text: t }))
          : null),
        row('Authors', (loc.authors || []).join(', ')),
        row('Credits', loc.credits),
        row('Nexus ID', loc.nexus_id ? nexusLink(loc.nexus_id) : null),
        row('Coordinates', coords, 'mono'),
        row('Yaw', loc.yaw === null || loc.yaw === undefined ? null : String(loc.yaw), 'mono'),
        row('District', state.districtById.get(loc.id)),
        row('Description', loc.description),
        // Internal, and never served on /v1. Worth showing plainly here.
        row('Admin notes', loc.admin_notes),
        row('ID', loc.id, 'mono'),
        row('Added', timeEl(loc.added_at)),
        row('Modified', timeEl(loc.modified_at)),
        row('Updated on Nexus', loc.nexus_updated_at ? timeEl(loc.nexus_updated_at) : null),
        row('Install files', archivesCell(loc)),
      )),
      isModId(loc.nexus_id) ? modSection(loc) : null,
      locationMap(loc),
      h('div', { class: 'editor-actions' },
        h('button', {
          class: 'btn', type: 'button', text: 'Edit',
          onclick: () => { state.editing = true; renderLocationEditor(loc); },
        }),
        h('button', {
          class: 'btn secondary', type: 'button', text: 'Close',
          onclick: () => selectLocation(null),
        }),
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'btn danger', type: 'button', text: 'Delete',
          onclick: () => deleteLocation(loc),
        })));
  }

  /**
   * @param {string|null} id  a location id, '' for a new record, null for none
   * @param {object} [prefill]  fields a new record starts with. The Candidates
   *   tab passes the mod's name and nexus id, which is everything that is known
   *   without a person standing in the location with CET open. Ignored for an
   *   existing record: prefilling over stored values would be an edit disguised
   *   as a navigation.
   */
  function selectLocation(id, prefill) {
    state.selectedLocation = id;
    state.editing = id === '';   // a new record has nothing to view
    clearBanner();
    if (id === null) {
      closeDetail();
      releaseMiniMap('locations');
      renderLocations();
      return replace($('#loc-editor'),
        h('p', { class: 'muted', text: 'Select a location to view it, or create a new one.' }));
    }
    if (id === '') switchTab('locations');
    renderLocations();
    const loc = id === ''
      ? { ...BLANK_LOCATION, ...(prefill || {}) }
      : state.locations.find((l) => l.id === id);
    // Nothing to show, so nothing to navigate to: a stacked layout that switched
    // view here would leave the reader on an empty pane with no list behind it.
    if (!loc) return;
    openDetail('locations');
    if (state.editing) renderLocationEditor(loc);
    else renderLocationDetail(loc);
  }

  // ---------------------------------------------------------------- tags --

  function renderTags() {
    replace($('#tag-rows'), state.tags.map((tag) => h('tr', {
      'aria-selected': tag.slug === state.selectedTag ? 'true' : 'false',
      onclick: () => selectTag(tag.slug),
      style: 'cursor:pointer',
    },
    h('td', {}, h('code', { text: tag.slug })),
    h('td', {}, tag.name || h('span', { class: 'muted', text: '(falls back to the slug)' })),
    h('td', {}, tag.description),
    h('td', { class: 'num' }, String(tag.usage_count)))));
  }

  async function loadTags() {
    const res = await api('/admin/tags');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      return false;
    }
    state.tags = res.body.tags || [];
    renderTags();
    return true;
  }

  const BLANK_TAG = { slug: '', name: null, description: '', sort_order: null, usage_count: 0 };

  function renderTagEditor(tag) {
    const isNew = !tag.slug;

    const slugInput = input('slug', tag.slug, isNew ? {} : { disabled: true });
    const nameInput = input('name', tag.name ?? '', { placeholder: 'blank falls back to the slug' });
    const descInput = h('textarea', { name: 'description', maxlength: '500' }, tag.description || '');
    const orderInput = input('sort_order', tag.sort_order ?? '', { type: 'number', step: '1' });

    const slugField = field('Slug', slugInput);
    let slugUnlocked = isNew;

    if (!isNew) {
      // Renaming a slug is an ON UPDATE CASCADE through location_tags and a
      // link-breaking event: anything pointing at ?tag=<slug> stops resolving.
      // Routine relabelling is what `name` is for, so the identifier is
      // read-only until it is deliberately unlocked.
      const warning = h('div', { class: 'slug-warning', hidden: true },
        'Renaming the identifier re-points every location that uses it '
        + `(${tag.usage_count} right now) and breaks any existing ?tag=${tag.slug} link. `
        + 'To relabel this tag without breaking anything, edit its Name instead.');
      const unlock = h('button', {
        class: 'btn secondary', type: 'button', text: 'Edit identifier',
        onclick: () => {
          slugUnlocked = !slugUnlocked;
          slugInput.disabled = !slugUnlocked;
          warning.hidden = !slugUnlocked;
          unlock.textContent = slugUnlocked ? 'Keep identifier' : 'Edit identifier';
          if (!slugUnlocked) slugInput.value = tag.slug;
          else slugInput.focus();
        },
      });
      slugField.append(h('div', { class: 'slug-lock' },
        h('span', { class: 'muted', text: 'Locked. Editing it re-points existing records.' }), unlock));
      slugField.append(warning);
    }

    const form = h('form', { autocomplete: 'off', onsubmit: (e) => e.preventDefault() },
      slugField,
      field('Name', nameInput, 'The display label. Safe to change at any time.'),
      field('Description', descInput),
      field('Sort order', orderInput, 'Controls the order tags appear in on the site. Blank sorts last.'),
    );

    const saveBtn = h('button', { class: 'btn', type: 'button', text: isNew ? 'Create tag' : 'Save changes' });
    saveBtn.onclick = () => saveTag(tag, form, saveBtn, () => slugUnlocked);

    const actions = h('div', { class: 'editor-actions' },
      saveBtn,
      h('button', {
        class: 'btn secondary', type: 'button', text: 'Cancel',
        onclick: () => (isNew ? selectTag(null) : renderTagDetail(tag)),
      }),
      h('span', { class: 'spacer' }),
      isNew ? null : h('button', {
        class: 'btn danger', type: 'button', text: 'Delete', onclick: () => deleteTag(tag),
      }),
    );

    replace($('#tag-editor'),
      h('h2', { text: isNew ? 'New tag' : `Editing: ${tag.slug}` }),
      isNew ? null : h('p', { class: 'muted', text: `used by ${tag.usage_count} location(s)` }),
      form, actions);
  }

  async function saveTag(tag, form, button, slugUnlocked) {
    const isNew = !tag.slug;
    const name = form.elements.name.value.trim();
    const order = form.elements.sort_order.value.trim();

    const current = {
      slug: form.elements.slug.value.trim(),
      name: name === '' ? null : name,
      description: form.elements.description.value.trim(),
      sort_order: order === '' ? null : Number(order),
    };

    let payload;
    if (isNew) {
      payload = current;
    } else {
      payload = {};
      for (const key of ['name', 'description', 'sort_order']) {
        if (!sameValue(current[key], tag[key])) payload[key] = current[key];
      }
      // The slug only travels when it was deliberately unlocked AND changed.
      if (slugUnlocked() && current.slug !== tag.slug) payload.slug = current.slug;
      if (Object.keys(payload).length === 0) return banner('warn', 'Nothing changed, so nothing was sent.');
    }

    if (payload.slug && payload.slug !== tag.slug && !isNew) {
      const ok = confirm(
        `Rename "${tag.slug}" to "${payload.slug}"?\n\n`
        + `${tag.usage_count} location(s) will be re-pointed, and any existing `
        + `?tag=${tag.slug} link will stop working.`,
      );
      if (!ok) return;
    }

    button.disabled = true;
    const res = isNew
      ? await api('/admin/tags', { method: 'POST', body: payload })
      : await api(`/admin/tags/${encodeURIComponent(tag.slug)}`, { method: 'PATCH', body: payload });
    button.disabled = false;

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      if (res.status === 422) applyFieldErrors(form, res.body.errors || [], TAG_FIELDS);
      return;
    }

    await Promise.all([loadTags(), loadLocations()]);
    selectTag(res.body.tag.slug);
    // After selectTag for the same reason as saveLocation: it clears the banner.
    banner('ok', isNew ? `Created tag "${res.body.tag.slug}".` : `Saved tag "${res.body.tag.slug}".`);
  }

  /**
   * Delete, or explain why not.
   *
   * The API refuses a tag that is still attached (409 `tag_in_use`) rather than
   * cascading, so the answer here is a list of what is in the way, not a
   * failure message. Detaching is the admin's decision to make, one record at a
   * time or in bulk, and this is what turns that into a next step.
   */
  async function deleteTag(tag) {
    const res = await api(`/admin/tags/${encodeURIComponent(tag.slug)}`, { method: 'DELETE' });

    if (res.status === 409 && res.body.error === 'tag_in_use') {
      const jump = h('button', {
        class: 'btn secondary', type: 'button', text: `Show the ${res.body.usage_count} location(s)`,
        // A real tag filter, not a text search for the slug: searching would
        // also match a location whose NAME contains the word.
        onclick: () => setFilter({ tag: tag.slug }, { reset: true, go: true }),
      });
      return banner('error',
        `"${tag.slug}" is still attached to ${res.body.usage_count} location(s), so it was not deleted. `
        + 'Remove it from those records first. Nothing was changed.',
        h('div', { style: 'margin-top:var(--space-sm)' },
          h('ul', {}, res.body.locations.map((l) => h('li', { text: l.name }))),
          jump));
    }

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }

    banner('ok', `Deleted tag "${tag.slug}".`);
    state.selectedTag = null;
    await loadTags();
    replace($('#tag-editor'), h('p', { class: 'muted', text: 'Select a tag to view it, or create a new one.' }));
  }

  /** Read-only view of a tag, for the same reason locations have one. */
  function renderTagDetail(tag) {
    const row = (label, value, cls) => [
      h('dt', { text: label }),
      value === null || value === undefined || value === ''
        ? h('dd', { class: 'empty', text: 'not set' })
        : h('dd', { class: cls || null }, value),
    ];

    replace($('#tag-editor'),
      h('h2', { text: tag.slug }),
      h('div', { class: 'detail' }, h('dl', {},
        row('Slug', tag.slug, 'mono'),
        row('Name', tag.name ?? null),
        row('Description', tag.description),
        row('Sort order', tag.sort_order === null || tag.sort_order === undefined
          ? null : String(tag.sort_order), 'mono'),
        row('Used by', `${tag.usage_count} location(s)`),
      )),
      h('div', { class: 'editor-actions' },
        h('button', {
          class: 'btn', type: 'button', text: 'Edit',
          onclick: () => renderTagEditor(tag),
        }),
        tag.usage_count > 0 ? h('button', {
          class: 'btn secondary', type: 'button', text: `Show the ${tag.usage_count} location(s)`,
          onclick: () => setFilter({ tag: tag.slug }, { reset: true, go: true }),
        }) : null,
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'btn danger', type: 'button', text: 'Delete',
          onclick: () => deleteTag(tag),
        })));
  }

  function selectTag(slug) {
    state.selectedTag = slug;
    clearBanner();
    if (slug === null) {
      closeDetail();
      renderTags();
      return replace($('#tag-editor'),
        h('p', { class: 'muted', text: 'Select a tag to view it, or create a new one.' }));
    }
    renderTags();
    const tag = slug === '' ? { ...BLANK_TAG } : state.tags.find((t) => t.slug === slug);
    if (!tag) return;
    openDetail('tags');
    // A new tag has nothing to view, so it opens straight in the form.
    if (slug === '') renderTagEditor(tag);
    else renderTagDetail(tag);
  }

  // --------------------------------------------------------------- queue --

  /**
   * The review queue.
   *
   * Every count on this page is derived here from the rows already fetched, and
   * the API has no aggregate to ask for. `decisions/api-per-location-records`
   * removed server-side aggregates because several consumers computing the same
   * counts independently produced bug #823, and a "3 pending" badge that
   * disagrees with a three-row list is exactly that bug wearing a new hat.
   */
  const pendingSubmissions = () => state.submissions.filter((s) => s.status === 'pending');

  const KIND_LABEL = { create: 'new pin', create_many: 'new pins', edit: 'edit', remove: 'removal' };

  /** A batch's locations, each a whole create payload. Empty for any other kind. */
  const batchPins = (sub) => (sub.kind === 'create_many' && Array.isArray(sub.payload?.locations)
    ? sub.payload.locations
    : []);

  /** The location a submission refers to, or null for a create. */
  const subjectOf = (sub) => (sub.location_id
    ? state.locations.find((l) => l.id === sub.location_id) ?? null
    : null);

  /** What the row says this submission is about. */
  function subjectLabel(sub) {
    if (sub.kind === 'create') return sub.payload?.name || '(unnamed)';
    if (sub.kind === 'create_many') {
      const pins = batchPins(sub);
      return `${pins.length} locations: ${pins[0]?.name ?? '(unnamed)'}${pins.length > 1 ? ', …' : ''}`;
    }
    const loc = subjectOf(sub);
    // A submission can outlive its location. Saying so beats rendering a blank
    // cell, which reads as a submission about nothing.
    return loc ? loc.name : `${sub.location_id} (deleted)`;
  }

  /**
   * The mod a submission is about.
   *
   * A create carries it in the payload; an edit or a removal names a location,
   * and the mod is whatever that location points at. An edit may also propose a
   * new nexus_id, and the proposed one is the right answer there: it is the one
   * the reviewer has to go and check.
   */
  function submissionNexusId(sub) {
    return sub.payload?.nexus_id ?? batchPins(sub)[0]?.nexus_id ?? subjectOf(sub)?.nexus_id ?? null;
  }

  /**
   * A timestamp as "2h ago", with both exact values on hover.
   *
   * Relative on screen because "2h ago" is what a reviewer is actually asking,
   * and because an elapsed time is the one rendering of a timestamp that means
   * the same thing in every timezone. The labelled local time and the stored
   * UTC are both on the tooltip.
   *
   * A future timestamp reads as "just now" rather than "-2h ago". Submissions
   * are stamped by the Worker, so this only happens when the reviewer's own
   * clock is behind, and a negative age puts that skew on screen as though it
   * were a property of the submission.
   */
  function whenCell(iso) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return h('span', { class: 'muted', text: 'unknown' });
    const seconds = (Date.now() - ms) / 1000;
    return h('time', {
      datetime: iso,
      title: `${formatTime(iso)}\n${iso} (UTC, as stored)`,
      text: seconds < 0 ? 'just now' : describeAge(seconds),
    });
  }

  function renderQueue() {
    const shown = state.queueStatus
      ? state.submissions.filter((s) => s.status === state.queueStatus)
      : state.submissions;

    replace($('#queue-rows'), shown.map((sub) => h('tr', {
      'aria-selected': sub.id === state.selectedSubmission ? 'true' : 'false',
      onclick: () => selectSubmission(sub.id),
      style: 'cursor:pointer',
    },
    h('td', {}, whenCell(sub.created_at)),
    h('td', {}, h('span', { class: `badge kind-${sub.kind}`, text: KIND_LABEL[sub.kind] ?? sub.kind })),
    h('td', {}, subjectLabel(sub)),
    h('td', {}, h('span', { class: `badge review-${sub.status}`, text: sub.status.replace(/_/g, ' ') })))));

    const pending = pendingSubmissions().length;
    $('#queue-summary').textContent = state.submissions.length === 0
      ? 'Nothing has ever been submitted.'
      : `${shown.length} shown, ${pending} pending of ${state.submissions.length} total.`;

    // Only a non-zero count earns a badge: a "0" beside the tab is a standing
    // invitation to check a queue that has nothing in it.
    $('#queue-count').textContent = pending ? String(pending) : '';
    syncNavBadge();
  }

  async function loadQueue() {
    const res = await api('/admin/submissions');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      return false;
    }
    state.submissions = res.body.submissions || [];
    renderQueue();
    return true;
  }

  /**
   * What this submission would change, and nothing else.
   *
   * renderDiff drops keys whose value is unchanged, so a payload that repeats
   * the record back renders as "no field changes" rather than as a wall of
   * identical lines. A reviewer reads "yaw: 90 -> 45", not the record twice.
   */
  function submissionDiff(sub) {
    if (sub.kind === 'create') return renderDiff(null, sub.payload);
    if (sub.kind === 'create_many') return batchView(sub);
    if (sub.kind === 'remove') {
      return h('p', { class: 'muted', text: 'A removal changes no field. It asks for the pin to come off the map.' });
    }
    const loc = subjectOf(sub);
    if (!loc) return h('p', { class: 'notice error', text: 'The location this edit refers to no longer exists, so there is nothing to compare against. Approving it will be refused.' });
    const before = {};
    for (const key of Object.keys(sub.payload)) before[key] = loc[key];
    return renderDiff(before, sub.payload);
  }

  /**
   * A batch: what every location shares, once, then one row per location with
   * only what is its own.
   *
   * The payload stores every pin in full, so "shared" is worked out here, as the
   * fields with the same value on every pin. A description that one pin
   * overrides is therefore not shared, and shows on each row instead, which is
   * exactly where a reviewer needs to read it.
   */
  function batchView(sub) {
    const pins = batchPins(sub);
    if (!pins.length) return h('p', { class: 'notice error', text: 'This batch holds no locations. Approving it will be refused.' });
    const keys = [...new Set(pins.flatMap((p) => Object.keys(p)))];
    const sharedKeys = keys.filter((k) => pins.every((p) => sameValue(p[k], pins[0][k])));
    const shared = Object.fromEntries(sharedKeys.map((k) => [k, pins[0][k]]));
    const ownKeys = ['name', 'coordinates', 'yaw', 'description'].filter((k) => !sharedKeys.includes(k));

    return h('div', {},
      h('p', { class: 'muted', text: `${pins.length} locations. Shared by all of them:` }),
      renderDiff(null, shared),
      h('div', { class: 'table-wrap' }, h('table', { class: 'batch-pins' },
        h('thead', {}, h('tr', {}, h('th', { text: '#' }), ownKeys.map((k) => h('th', { text: fieldLabel(k) })))),
        h('tbody', {}, pins.map((pin, i) => h('tr', {},
          h('td', { class: 'mono', text: String(i + 1) }),
          ownKeys.map((k) => h('td', { class: k === 'coordinates' || k === 'yaw' ? 'mono' : null, text: humanValue(k, pin[k]) }))))))));
  }

  /**
   * Locations already on the registry for the same mod.
   *
   * A match is NOT a duplicate. One Nexus mod supplies more than one location
   * (23896 supplies two tattoo shops), so `nexus_id` is deliberately not unique
   * and a second pin from the same mod is a normal thing to approve. This is
   * context for that decision, not a warning about it.
   *
   * The distance is the part that decides it: 30m from an existing pin is
   * almost certainly the same place submitted twice, 2km is a second location.
   */
  function siblingLocations(sub) {
    if (sub.kind !== 'create' && sub.kind !== 'create_many') return [];
    const nexusId = submissionNexusId(sub);
    if (!nexusId) return [];
    // A batch is compared pin by pin and the nearest one wins: the question is
    // still "is any of this already on the map".
    const proposed = sub.kind === 'create_many'
      ? batchPins(sub).map((p) => p.coordinates).filter(Array.isArray)
      : [sub.payload?.coordinates].filter(Array.isArray);
    return state.locations
      .filter((l) => String(l.nexus_id) === String(nexusId))
      .map((l) => ({
        location: l,
        // CET units, and NCZ.CET_UNITS_PER_METER is 1, so this is metres. Z is
        // left out on purpose: two pins on different floors of one building are
        // the same place for the question being asked here.
        metres: proposed.length && l.coordinates
          ? Math.min(...proposed.map((p) => Math.hypot(p[0] - l.coordinates[0], p[1] - l.coordinates[1])))
          : null,
      }))
      .sort((a, b) => (a.metres ?? Infinity) - (b.metres ?? Infinity));
  }

  /**
   * The panel that says "this mod is already on the map", and what to do about
   * it when the record it finds is HIDDEN.
   *
   * A hidden match is the resubmission case: a removal was approved, the record
   * went hidden, and now the same mod is back. Approving normally would leave
   * two rows for one pin. Restoring puts the curated record back instead, and
   * still resolves the submission as approved, because the request was granted.
   */
  /**
   * What the submission would change about the stored record, field by field.
   *
   * The same renderer the queue uses for an `edit`, pointed at a pair it was not
   * built for: (hidden record -> submitted payload). The reviewer is deciding
   * between two sets of values, and one distance in metres cannot answer "is it
   * back in the same place, with the same description, by the same author?".
   *
   * Only the keys the payload carries. A `create` payload does not mention
   * `admin_notes` or `status`, and diffing the record's against `undefined`
   * would report the record's own fields as removals.
   */
  function hiddenSiblingDiff(sub, location) {
    const before = {};
    for (const key of Object.keys(sub.payload)) before[key] = location[key];
    return h('div', { class: 'sibling-diff' },
      h('p', { class: 'muted', text: 'What the submission would change about this record:' }),
      renderDiff(before, sub.payload, 'Show both records in full'));
  }

  function siblingPanel(sub) {
    const siblings = siblingLocations(sub);
    if (!siblings.length) return null;

    // Restoring swaps ONE hidden record for ONE submitted location, which has no
    // meaning for a batch, and the server refuses it. A batch still lists hidden
    // records, so a reviewer can see the mod was taken down before.
    const batch = sub.kind === 'create_many';
    const hidden = siblings.filter((s) => s.location.status === 'hidden');
    const distance = (metres) => (metres === null ? 'no coordinates' : `${Math.round(metres).toLocaleString()} m`);
    const openLocation = (id) => { switchTab('locations'); selectLocation(id); };

    // Hidden records keep the full card: whether to restore one instead is a
    // decision, and it needs the buttons and the diff. Everything else is a
    // line, because a mod with twenty pins otherwise buries the approve button.
    const rows = hidden.map(({ location, metres }) => h('div', { class: 'sibling' },
      h('div', {},
        h('strong', { text: location.name }), ' ',
        h('span', { class: `badge status-${location.status}`, text: location.status }),
        h('p', { class: 'muted', text: metres === null
          ? 'no coordinates to compare'
          : `${Math.round(metres).toLocaleString()} m from the ${batch ? 'nearest proposed pin' : 'proposed pin'}` })),
      h('div', { class: 'candidate-actions' },
        location.status === 'hidden' && !batch
          ? [
            h('button', {
              class: 'btn', type: 'button', text: 'Restore this instead',
              title: 'Puts this record back on the map as it stands, and marks the submission approved. The submitted coordinates are not applied.',
              onclick: (e) => approveByRestoring(sub, location, e.currentTarget),
            }),
            // Second, and `secondary`, on purpose: 34 of 295 names differ from
            // their Nexus title by curation, so overwriting the stored record
            // is the deliberate choice and must not be the easy one.
            h('button', {
              class: 'btn secondary', type: 'button', text: 'Restore and apply these values',
              title: 'Puts this record back on the map AND overwrites it with the submitted values. Any curation on the stored record is replaced.',
              onclick: (e) => approveByRestoring(sub, location, e.currentTarget, { apply: true }),
            }),
          ]
          : h('button', {
            class: 'btn secondary', type: 'button', text: 'Open it',
            onclick: () => selectLocation(location.id),
          })),
      location.status === 'hidden' && !batch ? hiddenSiblingDiff(sub, location) : null));

    // Close enough to be the same place submitted twice. Called out by name,
    // since it is the one thing in this panel that should change the decision.
    const near = siblings
      .filter((s) => s.location.status !== 'hidden' && s.metres !== null && s.metres <= SAME_PLACE_METRES)
      .slice(0, 3);
    const nearest = siblings.find((s) => s.metres !== null);
    const nexusId = submissionNexusId(sub);

    let text;
    if (hidden.length && batch) {
      text = 'This mod already has a HIDDEN record, so it was taken off the map before. A batch adds new records and cannot restore one: check why it was hidden before approving.';
    } else if (hidden.length) {
      text = 'This mod already has a HIDDEN record. That usually means a removal was approved and the mod has been submitted again: restoring keeps one record instead of creating a second.';
    } else {
      // The nearest one is named here only when the box below does not already.
      text = `This mod already has ${siblings.length} location(s) on the map, which is normal.`
        + (nearest && !near.length
          ? ` Nearest: ${nearest.location.name}, ${distance(nearest.metres)}${batch ? ' from a proposed pin' : ''}.`
          : '');
    }

    const line = ({ location, metres }) => h('li', {},
      h('a', { href: '#', text: location.name, onclick: (e) => { e.preventDefault(); openLocation(location.id); } }),
      location.status === 'published' ? null : [' ', h('span', { class: `badge status-${location.status}`, text: location.status })],
      h('span', { class: 'muted', text: ` · ${distance(metres)}` }));

    return h('div', { class: `sibling-panel${hidden.length ? ' has-hidden' : ''}` },
      h('p', { class: 'muted', text }),
      near.length
        ? h('div', { class: 'sibling-near' },
          h('p', { text: `Within ${SAME_PLACE_METRES} m of ${batch ? 'a proposed pin' : 'the proposed pin'}, so check it is not the same place:` }),
          h('ul', { class: 'sibling-list' }, near.map(line)))
        : null,
      rows,
      h('div', { class: 'sibling-actions' },
        h('details', {},
          h('summary', { text: `Show all ${siblings.length}, nearest first` }),
          h('ul', { class: 'sibling-list' }, siblings.map(line))),
        isModId(nexusId)
          ? h('button', {
            class: 'btn secondary', type: 'button', text: 'Open the mod',
            onclick: () => { switchTab('mods'); selectMod(String(nexusId)); },
          })
          : null));
  }

  /** Closer than this to an existing pin of the same mod is flagged as possibly the same place. */
  const SAME_PLACE_METRES = 50;

  /**
   * Grant a create by putting an existing hidden record back on the map, either
   * as it stands or overwritten with the submitted values.
   *
   * The two confirms say different things because the two outcomes are
   * different, and only one of them discards anything. The apply confirm names
   * the record it is about to overwrite: "Restore and apply" reads as additive
   * until you know it is a replacement.
   */
  async function approveByRestoring(sub, location, button, { apply = false } = {}) {
    const ok = confirm(apply
      ? `Restore "${location.name}" and OVERWRITE it with the submitted values?\n\n`
        + 'The record goes back on the map carrying the submitted name, coordinates '
        + 'and description. Anything curated on the stored record is replaced. No '
        + 'second record is created.'
      : `Restore "${location.name}" and approve this submission?\n\n`
        + 'The record goes back on the map exactly as it is stored. The submitted '
        + 'coordinates and description are NOT applied, and no second record is created.');
    if (!ok) return;

    button.disabled = true;
    const res = await api(`/admin/submissions/${sub.id}/approve`, {
      method: 'POST',
      body: { restore_location_id: location.id, ...(apply ? { apply_payload: true } : {}) },
    });
    button.disabled = false;

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      if (res.status === 409) await Promise.all([loadQueue(), loadLocations()]);
      return;
    }

    await loadLocations();
    await loadQueue();
    selectSubmission(sub.id);
    // `res.body.applied` rather than what this call asked for: the reviewer is
    // told whether the stored values survived, and only the server knows.
    banner('ok', res.body.applied
      ? `Restored "${res.body.location.name}" and applied the submitted values. No second record was created.`
      : `Restored "${res.body.location.name}" and approved the submission. No second record was created.`);
  }

  /** The coordinates a submission wants, and the ones it moves away from. */
  function submissionPins(sub) {
    if (sub.kind === 'create_many') {
      // The mod's existing pins first and in amber, so the batch draws on top:
      // a proposed pin sitting on an existing one is the duplicate to catch.
      const existing = siblingLocations(sub)
        .filter(({ location }) => Array.isArray(location.coordinates))
        .map(({ location }) => ({ coords: location.coordinates, kind: 'current', label: `on the map: ${location.name}` }));
      const proposed = batchPins(sub)
        .filter((p) => Array.isArray(p.coordinates))
        .map((p, i) => ({ coords: p.coordinates, kind: 'proposed', label: `${i + 1}. ${p.name}` }));
      return [...existing, ...proposed];
    }
    const loc = subjectOf(sub);
    const proposed = sub.payload?.coordinates ?? (sub.kind === 'create' ? null : loc?.coordinates);
    // A new pin for a mod already on the map: its existing pins in amber, under
    // the proposed one, so "how close to the others" is read off the map rather
    // than out of a list of distances.
    const pins = sub.kind === 'create'
      ? siblingLocations(sub)
        .filter(({ location }) => Array.isArray(location.coordinates))
        .map(({ location }) => ({ coords: location.coordinates, kind: 'current', label: `on the map: ${location.name}` }))
      : [];
    // Current first, so the proposed pin draws on top of it when they overlap.
    if (loc && loc.coordinates && !sameValue(loc.coordinates, proposed)) {
      pins.push({ coords: loc.coordinates, kind: 'current', label: 'current' });
    }
    if (proposed) pins.push({ coords: proposed, kind: 'proposed', label: 'proposed' });
    return pins;
  }

  /**
   * An inline map of the proposed pin.
   *
   * Coordinates cannot be checked by eye, and "this is in the bay" or "this is
   * 4km from the mod it belongs to" is the most common thing wrong with a
   * submission. Reuses NCZ.cetToLeaflet from the map's own utils.js rather than
   * carrying a second copy of the transform.
   *
   * The Leaflet instance is created AFTER the element is in the document: a map
   * built against a detached node measures a zero-sized container and renders a
   * single tile in the corner.
   */
  function miniMap(pins, slot = 'queue', onReady = null) {
    const el = h('div', { class: 'mini-map' });
    if (!pins.length || typeof L === 'undefined') return el;

    requestAnimationFrame(() => {
      if (!el.isConnected) return;
      // One live map per pane. The queue and the locations tab each hold their
      // own, so opening a record from the sibling panel cannot tear down the
      // review's map, and vice versa.
      releaseMiniMap(slot);
      const map = L.map(el, {
        crs: L.CRS.Simple,
        minZoom: 0,
        maxZoom: 6,
        attributionControl: false,
        zoomControl: false,
      });
      // Same projection the map uses: the tile set is 16384px square at z6.
      const bounds = L.latLngBounds(map.unproject([0, 16384], 6), map.unproject([16384, 0], 6));
      L.tileLayer('../assets/tiles/{z}/{x}/{y}.webp?v=1', {
        minZoom: 0, maxNativeZoom: 6, maxZoom: 6, tileSize: 256, noWrap: true, bounds,
      }).addTo(map);

      const markers = pins.map((pin) => {
        const [x, y] = pin.coords;
        return L.circleMarker(NCZ.cetToLeaflet(x, y), {
          radius: pin.kind === 'proposed' ? 7 : 5,
          color: pin.kind === 'proposed' ? '#00f0ff' : '#ffb300',
          weight: 2,
          fillOpacity: pin.kind === 'proposed' ? 0.6 : 0.2,
        }).addTo(map).bindTooltip(`${pin.label}: ${x}, ${y}`);
      });
      // Framed on the proposed pins when there are any. A mod's existing pins
      // can span the whole city, and fitting those would zoom out past the
      // detail the reviewer is checking; the ones nearby still show around it.
      const proposedAt = markers.filter((_, i) => pins[i].kind === 'proposed').map((m) => m.getLatLng());
      const latlngs = proposedAt.length ? proposedAt : markers.map((m) => m.getLatLng());

      if (latlngs.length > 1) map.fitBounds(L.latLngBounds(latlngs).pad(0.6));
      else map.setView(latlngs[0], 4);
      // The pane is display:none until its tab is shown, so a map built while
      // hidden has measured nothing. Cheap, and wrong-sized otherwise.
      state.miniMaps[slot] = map;
      map.invalidateSize();
      onReady?.(map, markers);
    });
    return el;
  }

  /** Drop a pane's mini-map before its container goes away. */
  function releaseMiniMap(slot) {
    state.miniMaps[slot]?.remove?.();
    state.miniMaps[slot] = null;
  }

  function releaseReviewMap() { releaseMiniMap('queue'); }

  /**
   * The mini-map for a stored location, and the editor's copy of it.
   *
   * With `form`, the pin follows the X and Y inputs as they are typed, so a
   * pasted coordinate can be checked before it is saved. A value that does not
   * parse leaves the pin where it was.
   */
  function locationMap(loc, form = null) {
    const [x, y] = loc.coordinates ?? [];
    if (!Number.isFinite(Number(x)) || !Number.isFinite(Number(y)) || x === '' || y === '') {
      releaseMiniMap('locations');
      return h('div', { class: 'mini-map' });
    }
    return miniMap([{ coords: [Number(x), Number(y)], kind: 'proposed', label: loc.name || 'pin' }],
      'locations', form && ((map, [marker]) => {
        const follow = () => {
          const nx = parseFloat(form.elements.coord_x.value);
          const ny = parseFloat(form.elements.coord_y.value);
          if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
          const at = NCZ.cetToLeaflet(nx, ny);
          marker.setLatLng(at).setTooltipContent(`pin: ${nx}, ${ny}`);
          map.panTo(at);
        };
        form.elements.coord_x.addEventListener('input', follow);
        form.elements.coord_y.addEventListener('input', follow);
      }));
  }

  function renderSubmissionReview(sub) {
    releaseReviewMap();
    const resolved = sub.status !== 'pending';
    const reason = h('textarea', {
      placeholder: resolved ? '' : 'Required to reject or request changes. Kept on the record.',
      maxlength: '1000',
    });

    const detail = (label, value) => (value
      ? [h('dt', { text: label }), h('dd', {}, value)]
      : []);

    const actions = resolved
      ? h('p', { class: 'muted' },
        `${sub.status.replace(/_/g, ' ')} by ${sub.reviewed_by ?? 'unknown'}`,
        sub.reviewed_at ? [' on ', timeEl(sub.reviewed_at)] : '')
      : h('div', { class: 'editor-actions' },
        h('button', {
          class: 'btn', type: 'button', text: 'Approve',
          onclick: (e) => reviewAction(sub, 'approve', reason, e.currentTarget),
        }),
        h('button', {
          class: 'btn secondary', type: 'button', text: 'Hold',
          title: 'Park it, pending a decision between reviewers. Nothing is sent to the submitter.',
          onclick: (e) => reviewAction(sub, 'hold', reason, e.currentTarget),
        }),
        h('span', { class: 'spacer' }),
        h('button', {
          class: 'btn danger', type: 'button', text: 'Reject',
          onclick: (e) => reviewAction(sub, 'reject', reason, e.currentTarget),
        }));

    replace($('#queue-review'),
      h('h2', { text: `${KIND_LABEL[sub.kind] ?? sub.kind}: ${subjectLabel(sub)}` }),
      h('p', { class: 'muted' }, `submission ${sub.id} · `, whenCell(sub.created_at)),

      h('div', { class: 'detail' }, h('dl', {},
        // First, because "is this even a location mod" is answered on the mod
        // page and nowhere in this payload.
        ...detail('Mod', submissionNexusId(sub) ? nexusLink(submissionNexusId(sub)) : null),
        ...detail('From the submitter', sub.submitter_note),
        // Optional, and only ever for asking a question about this submission.
        ...detail('Contact', sub.submitter_contact),
        ...detail('Reason given', sub.kind === 'remove' ? sub.payload?.reason : null),
        ...detail('Review note', sub.review_note))),

      h('h2', { text: 'What it changes' }),
      submissionDiff(sub),

      // Only for a create, and only when the mod is already on the map. Sits
      // above the actions because it can change which action is right.
      resolved ? null : siblingPanel(sub),

      h('h2', { text: 'Where' }),
      miniMap(submissionPins(sub)),

      resolved ? null : field('Reason', reason,
        'Required to reject or hold. Optional on approve, where it is kept as a note.'),
      resolved ? null : reachability(sub),
      actions);
  }

  /**
   * Whether anything you write here can reach the person who sent it.
   *
   * Nothing delivers a review note. Submissions are anonymous, there is no
   * route by which a submitter can read their own row, and `submitter_contact`
   * is optional free text that a human has to act on. Hold means parked, not
   * "sent back", and the reviewer should know which of those they are getting.
   */
  function reachability(sub) {
    return sub.submitter_contact
      ? h('p', { class: 'muted' },
        'Nothing is sent automatically. To ask for a change you have to contact ',
        h('strong', { text: sub.submitter_contact }), ' yourself.')
      : h('p', { class: 'muted' },
        'No contact was given, so nothing written here can reach the submitter. '
        + 'The reason is kept on the record, and Hold parks it for the three of us to decide.');
  }

  function selectSubmission(id) {
    state.selectedSubmission = id;
    clearBanner();
    if (id === null) {
      closeDetail();
      releaseReviewMap();
      renderQueue();
      return replace($('#queue-review'), h('p', { class: 'muted', text: 'Select a submission to review it.' }));
    }
    renderQueue();
    const sub = state.submissions.find((s) => s.id === id);
    if (!sub) return;
    openDetail('queue');
    renderSubmissionReview(sub);
  }

  const REVIEW_VERB = { approve: 'Approved', reject: 'Rejected', hold: 'Put on hold' };

  /**
   * Approve, reject, or send back.
   *
   * The reason is checked here only so the reviewer is told before a round
   * trip; the server enforces it, and that is where the rule lives. A client
   * check is UX, never the enforcement point.
   */
  async function reviewAction(sub, action, reasonEl, button) {
    const reason = reasonEl.value.trim();
    if (action !== 'approve' && !reason) {
      reasonEl.focus();
      return banner('warn', 'Give a reason. It is the only record of why this was turned down, and "no" on its own is not one.');
    }
    return sendReview(sub, action, reason ? { reason } : {}, button);
  }

  /**
   * The record moved after the submission was made, so the approval was
   * refused and nothing was written. The submission is still pending.
   *
   * Reloading first is not politeness: the diff is drawn against the location
   * list, so until that is refreshed the reviewer is reading the approval
   * against the very values it was refused for. Apply anyway re-sends against
   * the version now on screen, which means a third admin saving in between is
   * still caught rather than silently overwritten.
   */
  async function staleSubmission(sub, action, body, current) {
    await loadLocations();
    await loadQueue();
    // Clears the banner, so the banner is set after it. Same trap as saveLocation.
    selectSubmission(sub.id);

    const onScreen = state.locations.find((l) => l.id === current.id) ?? current;
    banner('warn',
      `"${onScreen.name}" changed after this submission was made, so nothing was applied. `
      + 'What it changes now compares against the current record. ',
      h('button', {
        class: 'btn', type: 'button', text: 'Apply anyway',
        title: 'Approves this submission over the record as it stands now, which replaces whatever changed.',
        onclick: (e) => sendReview(
          sub, action, { ...body, base_modified_at: onScreen.modified_at }, e.currentTarget,
        ),
      }));
  }

  /**
   * One review request and everything that follows from the answer.
   *
   * Split out from reviewAction because the stale-submission retry re-sends the
   * same decision after the queue has been reloaded, and by then the textarea
   * the reason was typed into no longer exists.
   */
  async function sendReview(sub, action, body, button) {
    button.disabled = true;
    const res = await api(`/admin/submissions/${sub.id}/${action}`, { method: 'POST', body });
    button.disabled = false;

    if (!res.ok) {
      // Its own path rather than a message: nothing was written, the submission
      // is still pending, and there is something the reviewer can do about it.
      if (res.body?.error === 'stale_submission' && res.body.current) {
        return staleSubmission(sub, action, body, res.body.current);
      }
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      // Someone else got there first, or the payload can no longer be applied.
      // Either way the queue on screen is out of date, so refresh it rather
      // than leaving a resolved submission looking actionable.
      if (res.status === 409 || res.status === 422) await loadQueue();
      return;
    }

    // An approval wrote to the registry, so the location list and everything
    // derived from it have moved.
    if (action === 'approve') await loadLocations();
    await loadQueue();
    selectSubmission(sub.id);
    // After selectSubmission, which clears the banner. Same trap as saveLocation.
    banner('ok', action === 'approve' && res.body.location
      ? `Approved. "${res.body.location.name}" is now ${res.body.location.status} in the registry.`
      : `${REVIEW_VERB[action]}.`);
  }

  // ---------------------------------------------------------- candidates --

  /**
   * Mods tagged NCZoning on Nexus that have no pin and have not been put aside.
   *
   * An empty list is a real answer and the panel says so in words. Measured on
   * staging while this was built: 41 tagged mods, 40 already locations, 1
   * dismissed, so zero candidates was correct. A blank panel with no
   * explanation is the version of this that costs an hour.
   */
  function candidateCard(entry, { dismissed }) {
    const body = h('div', { class: 'candidate-body' },
      h('div', { class: 'candidate-head' },
        h('strong', { text: entry.name || `mod ${entry.nexus_id}` }),
        nexusLink(entry.nexus_id, { label: `nexus ${entry.nexus_id}` })),
      entry.updated_at
        ? h('p', { class: 'muted' }, 'updated ', whenCell(entry.updated_at))
        : null,
      dismissed
        ? h('p', { class: 'muted', text: `${entry.reason || 'no reason given'}, by ${entry.dismissed_by}` })
        : null);

    const actions = h('div', { class: 'candidate-actions' });
    if (dismissed) {
      actions.append(h('button', {
        class: 'btn secondary', type: 'button', text: 'Restore',
        onclick: (e) => restoreCandidate(entry, e.currentTarget),
      }));
    } else {
      actions.append(
        h('button', {
          class: 'btn', type: 'button', text: 'Add to map',
          // Straight into the editor with the two fields a candidate carries:
          // the name and the nexus id. Coordinates have to come from a person
          // standing in the location, and are the part this cannot guess.
          onclick: () => selectLocation('', { name: entry.name || '', nexus_id: entry.nexus_id }),
        }),
        h('button', {
          class: 'btn secondary', type: 'button', text: 'Dismiss',
          onclick: (e) => promptDismiss(entry, e.currentTarget.closest('.candidate')),
        }),
      );
    }

    return h('div', { class: 'candidate' },
      entry.thumbnail_url
        ? h('img', { class: 'candidate-thumb', src: entry.thumbnail_url, alt: '', loading: 'lazy' })
        : h('div', { class: 'candidate-thumb empty' }),
      body, actions);
  }

  /** Dismissal takes a reason, so it opens a field rather than firing at once. */
  function promptDismiss(entry, card) {
    if (card.querySelector('.dismiss-form')) return;
    const reason = h('textarea', { placeholder: 'Why is this not a map location? Optional, and admin-only.', maxlength: '1000' });
    const form = h('div', { class: 'dismiss-form' },
      reason,
      h('div', { class: 'candidate-actions' },
        h('button', {
          class: 'btn', type: 'button', text: 'Dismiss it',
          onclick: (e) => dismissCandidate(entry, reason.value.trim(), e.currentTarget),
        }),
        h('button', {
          class: 'btn secondary', type: 'button', text: 'Cancel', onclick: () => form.remove(),
        })));
    card.append(form);
    reason.focus();
  }

  async function dismissCandidate(entry, reason, button) {
    button.disabled = true;
    const res = await api(`/admin/candidates/${encodeURIComponent(entry.nexus_id)}`, {
      method: 'POST',
      body: reason ? { reason } : {},
    });
    button.disabled = false;

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    await loadCandidates();
    banner('ok', `Dismissed "${entry.name || entry.nexus_id}". It is in the Dismissed list, and can be restored.`);
  }

  async function restoreCandidate(entry, button) {
    button.disabled = true;
    const res = await api(`/admin/candidates/${encodeURIComponent(entry.nexus_id)}`, { method: 'DELETE' });
    button.disabled = false;

    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    await loadCandidates();
    banner('ok', `Restored "${entry.name || entry.nexus_id}" to the candidates list.`);
  }

  function renderCandidates() {
    const { candidates, dismissed } = state;

    replace($('#candidate-list'), candidates.length
      ? candidates.map((c) => candidateCard(c, { dismissed: false }))
      // Two numbers, because one empty list cannot tell "nothing qualifies"
      // apart from "nothing was ever swept".
      : h('p', { class: 'muted', text: 'No candidates. Every NCZoning-tagged mod either has a pin already or was dismissed.' }));

    replace($('#dismissed-list'), dismissed.length
      ? dismissed.map((d) => candidateCard(d, { dismissed: true }))
      : h('p', { class: 'muted', text: 'Nothing dismissed.' }));

    $('#candidates-note').textContent =
      `${candidates.length} waiting, ${dismissed.length} dismissed.`;
    $('#candidates-count').textContent = candidates.length ? String(candidates.length) : '';
    syncNavBadge();
  }

  async function loadCandidates() {
    const res = await api('/admin/candidates');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      // Distinct from "no candidates": a failed read must never render as an
      // empty list, which is the most reassuring thing this panel could say.
      $('#candidates-note').textContent = 'Could not read the candidates list.';
      banner(kind, message);
      return false;
    }
    state.candidates = res.body.candidates || [];
    state.dismissed = res.body.dismissed || [];
    renderCandidates();
    return true;
  }

  // ----------------------------------------------------------- freshness --

  // Matches the external health monitor's threshold. The cron runs every 5
  // minutes, so anything past this is either a failing cron or, on staging,
  // no cron at all.
  const STALE_AFTER_S = 45 * 60;

  function describeAge(seconds) {
    if (seconds < 90) return `${Math.round(seconds)}s ago`;
    if (seconds < 5400) return `${Math.round(seconds / 60)}m ago`;
    if (seconds < 172800) return `${Math.round(seconds / 3600)}h ago`;
    return `${Math.round(seconds / 86400)}d ago`;
  }

  /**
   * Read dataset age off /v1/health, which is public and uncached, so no extra route.
   *
   * An unreadable health check renders as `unknown`, never as fresh. A blank
   * or green indicator that actually means "I could not tell" is the same class
   * of lie as reporting an unrecognised status as a successful login.
   */
  async function refreshFreshness() {
    const el = $('#freshness');
    let age = null;
    try {
      // no-store for the same reason as renderOverview: a cached health payload
      // reports the age it had when it was cached, which is the one number here
      // that must never be stale.
      const res = await fetch(`${API}/v1/health`, { cache: 'no-store' });
      if (res.ok) age = (await res.json())?.data?.refresh_age_seconds ?? null;
    } catch { /* falls through to unknown */ }

    if (typeof age !== 'number') {
      el.className = 'freshness unknown';
      el.textContent = 'dataset age unknown';
      return;
    }
    const stale = age > STALE_AFTER_S;
    el.className = `freshness ${stale ? 'stale' : 'fresh'}`;
    el.textContent = `dataset ${describeAge(age)}`;
    el.title = stale
      ? 'The served dataset is older than the cron interval. Staging has no cron, so this is expected there until you rebuild.'
      : 'The served dataset is current.';
  }

  /**
   * Re-read every collection the dashboard holds, and repaint what is showing.
   *
   * The page loads each collection ONCE and keeps it in `state`. That is right
   * for a dashboard one person is driving, and wrong the moment the registry
   * moves underneath it: another reviewer's approval, a sync script, a hand-run
   * SQL statement. The stale copy looks identical to current data, which is the
   * whole problem with it.
   *
   * `Promise.all` because they are independent reads, and tags must not gate
   * locations here: this is a resync, not the boot sequence that builds the
   * editor's tag picker.
   *
   * @returns {Promise<boolean>} false when any read failed, so the caller does
   *   not paint a success banner over the failure's own message.
   */
  async function refreshAll() {
    const results = await Promise.all([
      loadTags(), loadLocations(), loadQueue(), loadCandidates(), loadNexusStatus(),
    ]);

    // A record open in the detail pane can have gone away in the meantime.
    // Leaving it on screen renders a deleted location as though it were still
    // there, editable, with a Save button that would 404.
    if (state.selectedLocation && !state.locations.some((l) => l.id === state.selectedLocation)) {
      selectLocation(null);
    }
    if (state.selectedSubmission
      && !state.submissions.some((s) => s.id === state.selectedSubmission)) {
      selectSubmission(null);
    }

    await refreshFreshness();
    // Recomputed rather than left: its numbers are derived from what was just
    // replaced, and the drift row exists to report exactly this comparison.
    if (!$('#tab-overview').hidden) await renderOverview();
    return results.every(Boolean);
  }

  /**
   * The store a dataset was built from, in words.
   *
   * The Worker records and returns the machine token `d1` (`worker/src/admin.js`,
   * both the `/admin/refresh` response and the `dataset.refresh` audit target).
   * "D1" is the name of a Cloudflare product, not a thing an admin has any
   * reason to know. Two call sites read it (the rebuild banner and the audit
   * sentence), so it is one map. A token this page has not been taught renders
   * as itself rather than as a blank.
   */
  const DATASET_SOURCE_LABEL = { d1: 'the registry' };
  const datasetSource = (s) => DATASET_SOURCE_LABEL[s] ?? s;

  /** Rebuild the served dataset from the registry. */
  async function rebuildDataset(button) {
    button.disabled = true;
    button.textContent = 'Rebuilding…';
    const res = await api('/admin/refresh', { method: 'POST' });
    button.disabled = false;
    button.textContent = 'Rebuild';

    if (!res.ok) {
      const [kind, message] = res.status === 500 && res.body?.error === 'refresh_failed'
        ? ['error', `The rebuild failed, so the previous dataset is still being served: ${res.body.detail}`]
        : describeFailure(res);
      await refreshFreshness();
      return banner(kind, message);
    }

    // Re-read the registry too, not just the age indicator. Rebuild says
    // "make this current" to the person clicking it, and a page that rebuilt
    // the served dataset while still showing its load-time copy of the
    // registry is telling them it did nothing. Runs BEFORE the banner, because
    // selectLocation/selectSubmission clear it.
    const ok = await refreshAll();
    if (!ok) return;

    // "Nothing changed" is a real outcome, not a nicer way of saying "done".
    // If the admin just edited a record and the rebuild reports no change,
    // that is worth knowing rather than smoothing over.
    banner('ok', res.body.changed
      ? `Rebuilt from ${datasetSource(res.body.source)}, and reloaded this page's data. New dataset version ${res.body.dataset_version}.`
      : `Rebuilt from ${datasetSource(res.body.source)}, and reloaded this page's data. The content hash was unchanged, so nothing was rewritten.`);
  }

  // ------------------------------------------------------------ overview --

  /**
   * The stats panel.
   *
   * EVERY number here is derived from records already fetched for the other
   * tabs. Do NOT add aggregate columns to the API or a stats table to D1:
   * `decisions/api-per-location-records` removed server-side aggregates because
   * several consumers computing the same counts independently produced bug
   * #823. This is another consumer that derives, not the first that
   * re-materializes.
   */
  function countBy(records, key) {
    const counts = new Map();
    for (const r of records) {
      for (const v of [].concat(key(r) ?? [])) {
        if (v === null || v === undefined || v === '') continue;
        counts.set(v, (counts.get(v) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(b[0]));
  }

  /**
   * A headline number. `filter` makes it a button that shows you the records
   * behind it.
   *
   * Only tiles that lead somewhere become buttons: a hover state on an inert
   * number is a promise the UI does not keep.
   */
  const stat = (value, label, kind, filter) => {
    const inner = [
      h('span', { class: 'value', text: String(value) }),
      h('span', { class: 'label', text: label }),
    ];
    const cls = `stat${kind ? ` ${kind}` : ''}`;
    if (!filter || value === 0) return h('div', { class: cls }, inner);
    return h('button', {
      class: cls,
      type: 'button',
      title: `Show these ${value} record(s) in the locations list`,
      onclick: () => setFilter(filter, { reset: true, go: true }),
    }, inner);
  };

  /** A headline number for a collection that is not the location list. */
  const tabStat = (value, label, tab, kind) => h('button', {
    class: `stat${kind ? ` ${kind}` : ''}`,
    type: 'button',
    title: `Open the ${label} tab`,
    onclick: () => switchTab(tab),
  },
  h('span', { class: 'value', text: String(value) }),
  h('span', { class: 'label', text: label }));

  function breakdown(entries, total, filterFor) {
    if (!entries.length) return h('p', { class: 'muted', text: 'Nothing to count yet.' });
    const max = Math.max(...entries.map(([, n]) => n));
    return entries.map(([name, n]) => {
      const inner = [
        h('span', { class: 'k', text: String(name).replace(/-/g, ' ') }),
        // The bar is decoration on top of the number, never a replacement for it.
        h('span', { class: 'bar' }, h('span', { style: `width:${Math.round((n / max) * 100)}%` })),
        h('span', { class: 'n', text: total ? `${n}  (${Math.round((n / total) * 100)}%)` : String(n) }),
      ];
      if (!filterFor) return h('div', { class: 'breakdown-row' }, inner);
      return h('button', {
        class: 'breakdown-row',
        type: 'button',
        title: `Show the ${n} location(s) with ${name}`,
        onclick: () => setFilter(filterFor(name), { reset: true, go: true }),
      }, inner);
    });
  }

  const kvRow = (k, v, kind) => h('div', { class: 'kv-row' },
    h('span', { class: 'k', text: k }),
    h('span', { class: `v${kind ? ` ${kind}` : ''}`, text: v }));

  /**
   * Health, and the one comparison that matters most.
   *
   * `registry` is what D1 holds; `served` is what the public API returns. They
   * are two independent counts of the same thing, and a gap between them means
   * a write has not reached the map. Staging has no cron, so nothing there
   * closes that gap on its own and it can persist indefinitely.
   */
  async function renderOverview() {
    const records = state.locations;
    const published = records.filter((r) => r.status === 'published');

    const hidden = records.filter((r) => r.status === 'hidden').length;
    const untagged = records.filter((r) => !r.tags.length).length;

    replace($('#stat-registry'),
      stat(records.length, 'records', null, {}),
      stat(published.length, 'published', 'good', { status: 'published' }),
      stat(hidden, 'hidden', hidden ? 'warn' : null, { status: 'hidden' }),
      stat(records.filter((r) => r.status === 'draft').length, 'draft', null, { status: 'draft' }),
      stat(records.filter((r) => !/^\d+$/.test(String(r.nexus_id))).length, 'WIP / Dummy', null,
        { special: 'wip' }),
      // Tags are a different collection, so this one leads to the Tags tab, not
      // to a filtered location list. It is a count of tags, not of locations.
      h('button', {
        class: 'stat', type: 'button', title: 'Open the tag registry',
        onclick: () => switchTab('tags'),
      },
      h('span', { class: 'value', text: String(state.tags.length) }),
      h('span', { class: 'label', text: 'tags' })),
      stat(untagged, 'untagged', untagged ? 'warn' : null, { special: 'untagged' }),

      // Counts of other collections, so they lead to their own tabs. Both are
      // derived from rows already fetched: no aggregate route, no stats table.
      tabStat(pendingSubmissions().length, 'pending review', 'queue',
        pendingSubmissions().length ? 'warn' : null),
      tabStat(state.candidates.length, 'candidates', 'candidates'),
      tabStat(state.alertsUnacknowledged, 'open alerts', 'alerts',
        state.alertsUnacknowledged ? 'warn' : null));

    renderOverviewAlerts();
    renderNexusStatus();

    replace($('#stat-category'),
      breakdown(countBy(records, (r) => r.category), records.length, (name) => ({ category: name })));
    replace($('#stat-tag'),
      breakdown(countBy(records, (r) => r.tags), records.length, (name) => ({ tag: name })));

    // --- health, from the public endpoints -------------------------------
    let health = null;
    let servedCount = null;
    let servedDistricts = [];
    try {
      // `cache: 'no-store'` is load-bearing, not hygiene. /v1/locations is
      // served `public, max-age=300`, so a default fetch can answer from the
      // browser's copy from before the last rebuild, which made the drift row
      // below report 296 against 297 when the origin already had both at 297.
      //
      // A drift alarm that fires spuriously is worse than none: it trains the
      // reader to dismiss it, and the one time it is real it looks identical.
      // The comparison is "what does the ORIGIN serve now", so ask the origin.
      const [h1, l1] = await Promise.all([
        fetch(`${API}/v1/health`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)),
        fetch(`${API}/v1/locations`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)),
      ]);
      health = h1?.data ?? null;
      if (Array.isArray(l1?.data)) {
        servedCount = l1.data.length;
        servedDistricts = countBy(l1.data, (r) => r.district);
        // District is assigned by the materializer and is not on the admin
        // record, so this is the only place it can be learned. Cached on state
        // so the list filter and the detail view can both use it.
        state.districtById = new Map(l1.data.map((r) => [r.id, r.district]));
      }
    } catch { /* rendered as unknown below */ }

    replace($('#stat-district'),
      breakdown(servedDistricts, servedCount ?? 0, (name) => ({ district: name })));

    const rows = [];
    if (!health) {
      // Unreadable is its own state. Never draw a blank as healthy.
      rows.push(kvRow('status', 'could not reach the API', 'bad'));
    } else {
      const age = health.refresh_age_seconds;
      const stale = typeof age === 'number' && age > STALE_AFTER_S;
      rows.push(kvRow('status', health.status ?? 'unknown', health.status === 'ok' ? 'ok' : 'bad'));
      rows.push(kvRow('api version', health.version ?? 'not reported'));
      rows.push(kvRow('last refresh', typeof age === 'number' ? describeAge(age) : 'unknown',
        stale ? 'warn' : 'ok'));
      rows.push(health.last_refresh_at
        ? h('div', { class: 'kv-row' },
          h('span', { class: 'k', text: 'last refresh at' }),
          h('span', { class: 'v' }, timeEl(health.last_refresh_at)))
        : kvRow('last refresh at', 'not reported'));
      // discovery_stale means the last cycle failed and last-known-good is being
      // served. Absent is not the same as false, so it is reported as unknown.
      const ds = health.discovery_stale;
      rows.push(kvRow('discovery', ds === true ? 'STALE: last cycle failed'
        : ds === false ? 'ok' : 'not reported',
      ds === true ? 'bad' : ds === false ? 'ok' : null));
    }

    // Two independent counts of the same thing. The pair is the point: what the
    // registry holds against what the public API hands the map. Renaming them
    // must not collapse them into one number.
    // Published records whose Nexus mod is confirmed deleted are withheld from
    // the dataset on purpose (#900), so they are NOT drift. Counted from the
    // pins the status list names, because a count would not survive a record
    // being deleted between the two reads. Without this the drift row reports a
    // deliberate withdrawal as a fault and tells the reader to rebuild, which
    // would not fix it: a spurious drift alarm trains people to ignore the row.
    const withheldPins = new Set(
      state.nexusMods.filter((m) => m.withheld).flatMap((m) => m.locations.map((l) => l.id)),
    );
    const expected = published.filter((r) => !withheldPins.has(r.id)).length;

    rows.push(kvRow('in the registry', String(records.length)));
    rows.push(kvRow('published in the registry', String(published.length)));
    if (withheldPins.size) {
      rows.push(kvRow('withheld (mod deleted on Nexus)', String(withheldPins.size)));
    }
    const agrees = servedCount === expected;
    if (agrees) state.awaitingRebuild = false;

    rows.push(kvRow('served to the map', servedCount === null ? 'unknown' : String(servedCount),
      // Neutral, not red, while a rebuild this page started is still in flight:
      // the number is correct for the moment, it is just about to change.
      servedCount === null || (!agrees && state.awaitingRebuild) ? null : agrees ? 'ok' : 'bad'));
    if (servedCount !== null && !agrees) {
      // A rebuild this page started is not drift, and must not be reported as
      // one: telling the reader to do the thing already in progress is how a
      // real drift alarm gets trained out of them.
      rows.push(state.awaitingRebuild
        ? kvRow('map', 'rebuilding after your change; this settles within a minute')
        : kvRow('drift', `${expected - servedCount} record(s) not on the map. Rebuild.`, 'bad'));
    }
    rows.push(kvRow('api host', API.replace('https://', ''), 'mono'));

    replace($('#health-kv'), rows);

    // Its own request, so a slow or failing analytics read cannot hold up the
    // stats that come from data already in hand.
    renderQuota();
  }

  // --------------------------------------------------------------- quota --

  /**
   * Free-tier burn-down.
   *
   * The panel that would have surfaced the KV write overage before
   * Cloudflare emailed about it. The token stays in the Worker: this reads
   * /admin/quota, never Cloudflare directly.
   *
   * A failed read renders as "could not read", never as empty meters. An
   * empty meter is indistinguishable from zero usage, which is the single most
   * reassuring thing this panel could wrongly say.
   */
  async function renderQuota() {
    const res = await api(`/admin/quota?cb=${Date.now()}`);

    if (!res.ok) {
      const detail = res.body?.errors?.join('; ') ?? describeFailure(res)[1];
      $('#quota-note').textContent = `Could not read usage: ${detail}`;
      return replace($('#quota-meters'),
        h('div', { class: 'kv-row' },
          h('span', { class: 'k', text: 'status' }),
          h('span', { class: 'v bad', text: 'unknown, not zero' })));
    }

    const { date, utc_hours_elapsed: hours, usage, worker_errors: errors } = res.body;
    // Say which day and how far into it. The caps reset at UTC midnight, and
    // AEST runs ~10 hours ahead of that, so "1 of 1,000" early in the UTC day
    // is not the reassurance it looks like.
    //
    // THE ONE PANEL THAT STAYS IN UTC, deliberately. Everything else here is
    // rendered in the reader's own zone, but this window is a property of
    // Cloudflare's billing day rather than of anything the reader did, and
    // showing it as "resets at 10am" for one collaborator and "resets at 1am"
    // for another describes the same cap two ways. Do not "fix" it to local.
    $('#quota-note').textContent =
      `UTC day ${date}, ${hours}h elapsed of 24. Caps are per account, and reset at UTC midnight.`;

    replace($('#quota-meters'), usage.map((u) => {
      // Colour on the PROJECTION, not on what has been spent so far: a cap that
      // will be hit at 22:00 UTC matters at 09:00, and the raw fraction says
      // nothing is wrong until it is too late to act.
      const basis = u.projected ?? u.used;
      const ratio = u.cap ? basis / u.cap : 0;
      const kind = ratio >= 1 ? 'bad' : ratio >= 0.7 ? 'warn' : 'ok';
      const pctOfCap = Math.min(100, Math.round((u.used / u.cap) * 100));

      return h('div', { class: 'quota-row' },
        h('div', { class: 'quota-head' },
          h('span', { class: 'k', text: u.label }),
          h('span', { class: `v ${kind}`, text: `${u.used.toLocaleString()} / ${u.cap.toLocaleString()}` })),
        h('span', { class: 'bar' }, h('span', {
          class: kind, style: `width:${Math.max(pctOfCap, u.used > 0 ? 1 : 0)}%`,
        })),
        h('span', { class: 'quota-projection' },
          u.projected === null
            ? 'too early in the UTC day to project'
            : `on track for ~${u.projected.toLocaleString()} by midnight UTC${
              u.projected > u.cap ? ', over the cap' : ''}`));
    }).concat(errors > 0
      ? [h('div', { class: 'kv-row' },
        h('span', { class: 'k', text: 'worker errors today' }),
        h('span', { class: 'v bad', text: String(errors) }))]
      : []));
  }

  // --------------------------------------------------------------- audit --

  /** Field-level diff between two audit snapshots. */
  /**
   * Column name -> what the field IS, in words.
   *
   * The audit sentence is prose; the record expanded under it is column names.
   * `granted_by: "apply"` is the stored shape and it means nothing to anyone who
   * has not read `worker/src/review.js`.
   *
   * Deliberately incomplete, and `fieldLabel` falls back to the raw key: a
   * column added to the Worker must show up here as itself rather than
   * disappear. A label map that silently drops unknown fields would make this
   * log quietly lie by omission, which is the one thing it cannot do.
   */
  const FIELD_LABEL = {
    // A location record.
    id: 'ID',
    name: 'Name',
    nexus_id: 'Nexus mod ID',
    category: 'Category',
    coordinates: 'Coordinates',
    yaw: 'Facing',
    description: 'Description',
    credits: 'Credits',
    authors: 'Authors',
    tags: 'Tags',
    status: 'Status',
    admin_notes: 'Admin notes',
    added_at: 'Added',
    modified_at: 'Last changed',
    // Three different dates that would otherwise read as interchangeable.
    nexus_updated_at: 'Mod last updated on Nexus',

    // A tag record.
    slug: 'Tag ID',
    sort_order: 'Sort order',
    created_at: 'Created',
    updated_at: 'Last changed',

    // A submission, and a review decision on one.
    kind: 'Kind of request',
    location_id: 'Location',
    payload: 'What was submitted',
    review_note: 'Reviewer note',
    granted_by: 'How it was applied',
    base_override: 'Approved over a newer version',
    reason: 'Reason',
    dismissed_by: 'Dismissed by',
    owner_id: 'Owner',

    // A nexus_mod_status row. `status` is deliberately absent: it collides with
    // the location column of the same name and is disambiguated per action, in
    // ACTION_VALUE_LABEL and ACTION_FIELD_LABEL.
    mod_name: 'Mod name',
    streak: 'Consecutive sweeps',
    first_seen_at: 'First seen',
    last_seen_at: 'Last seen',
    flagged_at: 'Flagged',
    dismissed_at: 'Dismissed',
    withheld: 'Pin withheld',
    locations: 'Pins',
  };

  /** Field labels that only make sense for one action. Same reason as ACTION_VALUE_LABEL. */
  const ACTION_FIELD_LABEL = {
    'nexus_status.dismiss': { status: 'Status on Nexus' },
    'nexus_status.restore': { status: 'Status on Nexus' },
  };

  const fieldLabel = (key) => FIELD_LABEL[key] ?? key;

  /**
   * The same label, for the middle of a sentence.
   *
   * `FIELD_LABEL` is written for a column heading, so it is capitalised. Dropped
   * into "updated X (name, status)" that reads as a list of proper nouns. Any
   * label carrying a capital past the first character is a real one (Nexus,
   * ID) and is left exactly as it is.
   */
  const fieldPhrase = (key) => {
    const label = fieldLabel(key);
    return /[A-Z]/.test(label.slice(1)) ? label : label.charAt(0).toLowerCase() + label.slice(1);
  };

  /**
   * Machine token -> English, per field.
   *
   * Only for fields whose values are a closed set. A name, a note or a reason is
   * already prose and must be shown exactly as recorded, never "tidied".
   */
  /**
   * What Nexus says about a mod, in a word.
   *
   * Lives with the other label maps rather than with the panel that renders
   * them, because the audit log's per-action overrides read it at module init
   * and a `const` declared further down is still in its temporal dead zone.
   *
   * The three read differently on purpose. "Deleted" has already changed the
   * map; "hidden" has changed nothing and needs a person to go and read why;
   * "no answer" is the weak signal and says so.
   */
  const MOD_STATUS_LABEL = {
    wastebinned: 'Deleted',
    hidden: 'Hidden',
    absent: 'No answer',
  };

  const modStatusLabel = (s) => MOD_STATUS_LABEL[s] ?? s;

  const VALUE_LABEL = {
    granted_by: {
      apply: 'applied to the existing record',
      restore: 'put a hidden record back, rather than creating a second one',
      restore_apply: 'put a hidden record back AND overwrote it with the submitted values',
    },
    status: {
      published: 'on the map',
      hidden: 'off the map',
      draft: 'draft',
      pending: 'waiting for review',
      approved: 'approved',
      rejected: 'rejected',
      held: 'on hold',
    },
    kind: {
      create: 'a new pin',
      edit: 'an edit to a pin',
      remove: 'a request to take a pin off the map',
    },
  };

  /**
   * One diff value, for reading rather than for parsing.
   *
   * Absent, `null` and `''` are three different facts, so each gets its own
   * word rather than one shared rendering. Objects stay as JSON: a submission
   * payload is a nested record, and there is no flat rendering of one that is
   * not simply a worse JSON.
   */
  function humanValue(key, v) {
    if (v === undefined) return 'not recorded';
    if (v === null) return 'not set';
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    // An array of records, not of strings: a bare join renders every element as
    // `[object Object]`, which is how the pins on a mod-status row read. Prefer
    // the element's own name where it has one, and never lose the value.
    if (Array.isArray(v)) {
      return v.length
        ? v.map((el) => (el && typeof el === 'object'
          ? (el.name ?? JSON.stringify(el))
          : String(el))).join(', ')
        : 'none';
    }
    if (typeof v === 'object') return JSON.stringify(v);
    // A stored timestamp, rendered the way every other time on this page is.
    // Matched on the column-name convention rather than by sniffing the value,
    // so a name or a note that happens to parse as a date is left alone.
    if (typeof v === 'string' && /_at$/.test(key) && Number.isFinite(Date.parse(v))) {
      return formatTime(v);
    }
    return VALUE_LABEL[key]?.[String(v)] ?? (v === '' ? 'empty' : String(v));
  }

  /**
   * The verbatim values, one fold deeper.
   *
   * Everything above this is a TRANSLATION, and a translated audit log has to
   * stay checkable or it is only a claim. Same reasoning as the raw `action`
   * string kept beside the sentence: what was stored must remain reachable, not
   * merely have been stored. Collapsed, so it costs nothing until it is wanted.
   */
  function rawValues(before, after, label) {
    if (!before && !after) return null;
    const payload = {};
    if (before) payload.before = before;
    if (after) payload.after = after;
    return h('details', { class: 'raw-record' },
      h('summary', { text: label }),
      h('pre', { text: JSON.stringify(payload, null, 2) }));
  }

  /**
   * Records from different tables share field NAMES that do not share meaning.
   *
   * `status` is the worst of them: on a location it is the map vocabulary
   * (`published` reads as "on the map"), and on a `nexus_mod_status` row it is
   * what Nexus says about the mod. Rendering a mod's `hidden` as "off the map"
   * is not an unfriendly label, it is a false statement, and it sat one line
   * above `withheld: no` contradicting it.
   *
   * Scoped by the action that wrote the row, which is the only thing that knows
   * which table the record came from. Anything not listed here falls through to
   * the shared maps exactly as before.
   */
  const ACTION_VALUE_LABEL = {
    'nexus_status.dismiss': { status: MOD_STATUS_LABEL },
    'nexus_status.restore': { status: MOD_STATUS_LABEL },
  };

  function renderDiff(before, after, rawLabel = 'Show the raw values', action = null) {
    const scoped = ACTION_VALUE_LABEL[action] ?? null;
    const scopedField = ACTION_FIELD_LABEL[action] ?? null;
    const label = (key) => scopedField?.[key] ?? fieldLabel(key);
    const value = (key, v) => {
      const override = scoped?.[key];
      if (override && typeof v === 'string' && override[v]) return override[v];
      return humanValue(key, v);
    };
    const keys = [...new Set([...Object.keys(before || {}), ...Object.keys(after || {})])].sort();
    const rows = [];
    for (const key of keys) {
      const from = before ? before[key] : undefined;
      const to = after ? after[key] : undefined;
      // modified_at moves on every write; showing it as a change is noise that
      // makes the real change harder to find.
      if (key === 'modified_at') continue;
      if (sameValue(from, to)) continue;
      rows.push(h('div', {},
        h('span', { class: 'k', text: `${label(key)}: ` }),
        before ? h('span', { class: 'from', text: value(key, from) }) : null,
        before && after ? ' → ' : null,
        after ? h('span', { class: 'to', text: value(key, to) }) : null));
    }
    return h('div', { class: 'diff-block' },
      rows.length
        ? h('div', { class: 'diff' }, rows)
        : h('p', { class: 'muted', text: 'No field changes recorded.' }),
      rawValues(before, after, rawLabel));
  }

  /**
   * Fields that actually moved between two audit snapshots, named the way the
   * expanded record names them. The sentence and the diff under it have to call
   * the same field the same thing, or the sentence stops being a summary of it.
   */
  function changedFields(before, after) {
    if (!before || !after) return [];
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .filter((k) => k !== 'modified_at' && !sameValue(before[k], after[k]))
      .map(fieldPhrase)
      .sort();
  }

  const quoted = (name) => h('strong', { text: `“${name}”` });

  /** A name for a location the entry refers to, from the entry or from state. */
  const auditLocationName = (e, id) => e.after?.name ?? e.before?.name
    ?? state.locations.find((l) => l.id === id)?.name ?? null;

  /** A name for a candidate mod, from whichever list currently holds it. */
  const candidateName = (nexusId) => [...state.candidates, ...state.dismissed]
    .find((c) => String(c.nexus_id) === String(nexusId))?.name ?? null;

  const shortNote = (note) => (typeof note === 'string' && note.trim()
    ? `“${note.length > 70 ? `${note.slice(0, 70)}…` : note}”`
    : null);

  /**
   * One audit row as a sentence a person can read.
   *
   * The stored `action` and `target` are built for machines: `candidate.dismiss`
   * against a bare `999001`, or `submission.approve` against `3`, are precise
   * and say nothing about what happened. Someone reading back through a week of
   * decisions needs the mod name, the location name, and what the decision was.
   *
   * The raw action is still rendered beside this, small, so the log stays
   * greppable and this function cannot quietly mislabel something: the two are
   * always visible together.
   *
   * Names are resolved from the audit row FIRST (`before`/`after` carry the
   * record) and only then from loaded state, because a deleted location is not
   * in state and its name is exactly what the log exists to preserve.
   */
  function describeAudit(e) {
    const target = e.target ?? '';
    const after = e.after ?? {};

    switch (e.action) {
      case 'location.create':
        return ['created ', quoted(auditLocationName(e, target) ?? target)];
      case 'location.update': {
        const fields = changedFields(e.before, e.after);
        return [
          'updated ', quoted(auditLocationName(e, target) ?? target),
          fields.length ? ` (${fields.join(', ')})` : '',
        ];
      }
      case 'location.delete':
        return ['deleted ', quoted(auditLocationName(e, target) ?? target)];

      case 'tag.create': return ['created the tag ', h('code', { text: target })];
      case 'tag.update': return ['edited the tag ', h('code', { text: target })];
      case 'tag.rename':
        return ['renamed the tag ', h('code', { text: e.before?.slug ?? '?' }),
          ' to ', h('code', { text: target })];
      case 'tag.delete': return ['deleted the tag ', h('code', { text: target })];

      // The stored target is the machine token `d1`. Mapped here rather than at
      // the write: the audit log is append-only and the stored value is what was
      // true at the time. Rewriting history to read better is not an option.
      case 'dataset.refresh':
        return [`rebuilt the served dataset from ${target ? datasetSource(target) : 'its source'}`];

      // Written by the public route, so the actor is 'anonymous'.
      case 'submission.create':
        return ['submitted a new pin, ', quoted(after.payload?.name ?? 'unnamed')];
      case 'submission.edit':
        return ['proposed an edit to ', quoted(auditLocationName(e, after.location_id)
          ?? after.location_id ?? 'a location')];
      case 'submission.remove':
        return ['asked for ', quoted(auditLocationName(e, after.location_id)
          ?? after.location_id ?? 'a location'), ' to be taken off the map'];

      case 'submission.approve': {
        const name = auditLocationName(e, after.location_id) ?? after.location_id;
        // `granted_by` is the one thing that distinguishes an approval which
        // created a record from one which put an existing record back.
        if (after.granted_by === 'restore') {
          return ['approved submission #', target, ' by restoring ',
            quoted(name ?? 'a hidden record'), ' rather than creating a second one'];
        }
        // The one outcome that discarded something. The location.update entry
        // beside this one holds what it discarded; this sentence has to say
        // that there was something, or nobody goes and looks.
        if (after.granted_by === 'restore_apply') {
          return ['approved submission #', target, ' by restoring ',
            quoted(name ?? 'a hidden record'), ' and overwriting it with the submitted values'];
        }
        return ['approved submission #', target, name ? [', applied to ', quoted(name)] : '',
          // The reviewer approved over a record that had moved since the
          // submission was made. The before/after pair says what changed; this
          // says it was a decision rather than the silent overwrite this
          // approval would have been before the guard existed.
          after.base_override ? ', over a newer version of the record' : ''];
      }
      case 'submission.reject': {
        const note = shortNote(after.review_note);
        return ['rejected submission #', target, note ? `: ${note}` : ''];
      }
      case 'submission.hold': {
        const note = shortNote(after.review_note);
        return ['put submission #', target, ' on hold', note ? `: ${note}` : ''];
      }

      case 'candidate.dismiss': {
        const name = candidateName(target);
        const note = shortNote(after.reason);
        return ['dismissed mod ', nexusLink(target), name ? [' ', quoted(name)] : '',
          ' from the candidates list', note ? `: ${note}` : ''];
      }
      case 'candidate.restore':
        return ['put mod ', nexusLink(target), ' back in the candidates list'];

      // The dismissal means two different things depending on what Nexus said,
      // and the difference is whether a pin moved. Reading `after.status` rather
      // than assuming: the row records what the mod's state was at the time.
      case 'nexus_status.dismiss': {
        const name = after.mod_name;
        const wasDeleted = after.status === 'wastebinned';
        return [
          wasDeleted ? 'put the pin back for deleted mod ' : 'cleared the flag on ',
          nexusLink(target), name ? [' ', quoted(name)] : '',
          wasDeleted ? '' : `, ${modStatusLabel(after.status).toLowerCase()} on Nexus`,
        ];
      }
      case 'nexus_status.restore':
        return ['re-flagged mod ', nexusLink(target),
          after.mod_name ? [' ', quoted(after.mod_name)] : '',
          after.withheld ? ', taking its pin back off the map' : ''];

      // An action this page has not been taught. Say what is known rather than
      // rendering a blank line: a new server action must not vanish from view
      // just because the dashboard is behind.
      default:
        return [e.action, target ? ` on ${target}` : ''];
    }
  }

  /** Who did it, in the words the entry itself uses. */
  const actorLabel = (actor) => (actor === 'anonymous' ? 'a visitor' : actor);

  /**
   * What was done, in words, for the filter select.
   *
   * `submission.*` splits two ways that read alike and are not alike: three of
   * them are what the public asked for, three are what a reviewer decided. The
   * labels say which, because "submission.remove" beside "submission.reject"
   * gives no clue that one is a request and the other an answer.
   *
   * Same fallback rule as `FIELD_LABEL`: an action this page has not been
   * taught shows as itself rather than being dropped from the list.
   */
  const ACTION_LABEL = {
    'dataset.refresh': 'Dataset rebuilt',
    'location.create': 'Location created',
    'location.update': 'Location changed',
    'location.delete': 'Location deleted',
    'tag.create': 'Tag created',
    'tag.update': 'Tag changed',
    'tag.rename': 'Tag renamed',
    'tag.delete': 'Tag deleted',
    'submission.create': 'Asked for: a new pin',
    'submission.edit': 'Asked for: an edit',
    'submission.remove': 'Asked for: a pin off the map',
    'submission.approve': 'Submission approved',
    'submission.reject': 'Submission rejected',
    'submission.hold': 'Submission put on hold',
    'candidate.dismiss': 'Candidate dismissed',
    'candidate.restore': 'Candidate restored',
    'nexus_status.dismiss': 'Nexus flag dealt with',
    'nexus_status.restore': 'Nexus flag raised again',
  };

  /**
   * The raw action stays IN the label, never replaced by it.
   *
   * Each entry shows its action as a `<code>`, and that chip is the only thing
   * on the row saying the words this select offers. A select that spoke only
   * English would be a second vocabulary with nothing connecting it to the
   * first, and the log would go back to being unfilterable by anything the
   * reader can see.
   */
  const actionLabel = (action) => (ACTION_LABEL[action] ? `${ACTION_LABEL[action]} (${action})` : action);

  /**
   * Every id this entry is ABOUT, not just the one in its `target` column.
   *
   * One approval writes two rows and they do not share a target: the
   * `location.update` names the location UUID, and the `submission.approve`
   * beside it names the submission number, carrying the UUID in its recorded
   * values. Matching the column alone answers "what has been done to this
   * location" with half of what happened to it, which is worse than answering
   * nothing, because it looks complete.
   *
   * A bounded list of id fields rather than a scan of the whole record:
   * `before`/`after` also hold prose (a name, a reason, an admin note), and
   * searching those turns an id lookup into a text search that happens to match
   * ids as well.
   */
  const AUDIT_ID_FIELDS = ['id', 'location_id', 'nexus_id', 'slug'];

  function auditIdentifiers(e) {
    const parts = [e.target];
    for (const snapshot of [e.before, e.after]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      for (const key of AUDIT_ID_FIELDS) parts.push(snapshot[key]);
      // A mod-status row is about the pins it lists, not about one target.
      if (Array.isArray(snapshot.locations)) parts.push(...snapshot.locations.map((l) => l?.id));
    }
    return parts.filter((v) => v !== null && v !== undefined).join(' ').toLowerCase();
  }

  /** `filter.target` arrives already trimmed and lowercased; see the wiring in main(). */
  function auditMatches(e, filter) {
    if (filter.actor && e.actor !== filter.actor) return false;
    if (filter.action && e.action !== filter.action) return false;
    if (filter.target && !auditIdentifiers(e).includes(filter.target)) return false;
    return true;
  }

  /**
   * Fill a filter select from the values that actually occur in the fetched
   * rows, never from a list written here. A hard-coded list silently drops an
   * action a later Worker change adds, which is the same failure `FIELD_LABEL`
   * avoids by falling back to the raw key.
   *
   * The current selection stays an option even when no fetched row carries it,
   * so narrowing the limit cannot quietly reset the filter to "anyone" while
   * the list below is showing nothing.
   */
  function fillAuditSelect(select, anyLabel, values, selected, label = (v) => v) {
    const present = [...new Set(values)];
    if (selected && !present.includes(selected)) present.push(selected);
    // Ordered by what is READ, not by the stored value. Sorting on the raw
    // action interleaves the three requests with the three decisions, because
    // they share the `submission.` prefix and nothing else.
    const options = present
      .map((v) => ({ value: v, text: label(v) }))
      .sort((a, b) => a.text.localeCompare(b.text));
    replace(select,
      h('option', { value: '', text: anyLabel }),
      options.map((o) => h('option', { value: o.value, text: o.text })));
    select.value = selected;
  }

  function renderAudit() {
    const filter = state.auditFilter;
    const filtering = Boolean(filter.actor || filter.action || filter.target);
    const shown = filtering ? state.audit.filter((e) => auditMatches(e, filter)) : state.audit;

    fillAuditSelect($('#audit-actor'), 'Anyone', state.audit.map((e) => e.actor), filter.actor, actorLabel);
    fillAuditSelect($('#audit-action'), 'Any action', state.audit.map((e) => e.action), filter.action, actionLabel);
    $('#audit-clear').disabled = !filtering;

    replace($('#audit-list'), shown.length
      ? shown.map((e) => h('div', { class: 'audit-entry' },
        h('div', { class: 'audit-head' },
          timeEl(e.at),
          h('span', { class: 'who', text: actorLabel(e.actor) }),
          h('span', { class: 'sentence' }, describeAudit(e).flat()),
          // The machine-readable pair, kept visible so the sentence above can
          // always be checked against what was actually recorded. It is also
          // what makes the action filter discoverable: nothing else on the row
          // says the words the select is offering.
          h('code', { class: 'action', title: `recorded as ${e.action} on ${e.target ?? 'nothing'}`, text: e.action })),
        h('details', {}, h('summary', { text: 'The full record' }),
          renderDiff(e.before, e.after, 'Show exactly what was recorded', e.action))))
      // An empty log and an empty filter result are different facts, and only
      // one of them means nothing has happened.
      : h('p', {
        class: 'muted',
        text: state.audit.length ? 'No entries match this filter.' : 'No entries yet.',
      }));

    $('#audit-summary').textContent = state.audit.length === 0 ? ''
      : filtering
        ? `${shown.length} shown of ${state.audit.length} loaded.`
        : `${state.audit.length} entries, most recent first.`;
  }

  async function loadAudit() {
    const limit = $('#audit-limit').value;
    const res = await api(`/admin/audit?limit=${encodeURIComponent(limit)}`);
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    state.audit = res.body.entries || [];
    return renderAudit();
  }

  // -------------------------------------------------------------- alerts --

  // Severity drives the stripe colour and the word shown. Kept in the same
  // order the Worker uses so the two cannot disagree about what exists.
  const SEVERITY_LABEL = {
    info: 'Info',
    warn: 'Warning',
    error: 'Error',
    recovery: 'Recovered',
  };

  // Where the alert came from, in words. `source` is a machine token stored in
  // the row; this is the only place it is turned into something readable.
  const SOURCE_LABEL = {
    'api-health': 'API health monitor',
    refresh: 'Dataset refresh',
    submissions: 'Submission queue',
    quota: 'Free-tier quota',
    export: 'Nightly data snapshot',
  };

  async function acknowledgeAlert(id, button) {
    button.disabled = true;
    const res = await api(`/admin/alerts/${encodeURIComponent(id)}`, { method: 'PATCH' });
    if (!res.ok) {
      button.disabled = false;
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    clearBanner();
    return loadAlerts();
  }

  /**
   * An alert title, with a trailing Nexus mod id made clickable.
   *
   * Matched on shape rather than on a field, because the alerts table stores a
   * title and a body and nothing else: adding a `link` column would mean a
   * migration, a change to the /internal/alerts contract and a second thing for
   * the GitHub Actions producers to fill in. The pattern is anchored tightly so
   * it cannot catch a number that is not a mod id (`Quota 80%: KV writes`), and
   * a title it does not recognise renders as plain text, which is what every
   * alert did before this existed.
   */
  const MOD_ID_TITLE = /^(.*\bmod\b.*: )(\d+)$/i;

  function alertTitleNodes(title) {
    const m = MOD_ID_TITLE.exec(String(title ?? ''));
    if (!m) return [String(title ?? '')];
    return [m[1], nexusLink(m[2])];
  }

  /**
   * Alert bodies are plain text assembled by the producers, and some of them
   * carry a URL. Rendering it as a live link is the difference between "go and
   * read the author's reason" and making someone copy a line out of an embed.
   *
   * Generic over every source rather than special-cased to one: the text is
   * split and inserted as text nodes, so nothing here can turn a body into
   * markup.
   */
  const URL_IN_TEXT = /https?:\/\/[^\s<>"')]+/g;

  function bodyNodes(body) {
    const text = String(body ?? '');
    const out = [];
    let last = 0;
    for (const m of text.matchAll(URL_IN_TEXT)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      out.push(h('a', {
        href: m[0], target: '_blank', rel: 'noopener noreferrer', text: m[0],
      }));
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  // `notify = 0` means the producer decided this one needed recording but not
  // interrupting. Marked rather than hidden: this tab is where a log-only alert
  // is meant to be readable, and an unmarked one would read as a Discord post
  // somebody missed.
  const isLogOnly = (a) => a.notify === 0 || a.notify === false;

  /**
   * Straight to the thing the alert is about.
   *
   * The body already carries the same link as text, but following it opens a
   * second tab on the dashboard the reviewer is already looking at. `ref` is
   * `type:id`, and a submission is the only type with a destination here today,
   * so anything else renders nothing rather than a button that lands nowhere.
   */
  function alertRefButton(a) {
    const match = /^submission:(\d+)$/.exec(a.ref || '');
    if (!match) return null;
    return h('button', {
      type: 'button',
      class: 'btn secondary',
      style: 'margin-right:var(--space-xs)',
      onclick: () => openSubmission(Number(match[1])),
    }, 'Open submission');
  }

  function alertCard(a) {
    const severity = SEVERITY_LABEL[a.severity] ? a.severity : 'info';
    const acknowledged = Boolean(a.acknowledged_at);
    const logOnly = isLogOnly(a);
    return h('div', { class: `alert-entry sev-${severity}${acknowledged ? ' acknowledged' : ''}` },
      h('div', { class: 'alert-head' },
        h('span', { class: 'alert-sev', text: SEVERITY_LABEL[severity] }),
        h('strong', { class: 'alert-title' }, alertTitleNodes(a.title)),
        h('span', { class: 'spacer', style: 'flex:1' }),
        logOnly
          ? h('span', {
            class: 'badge',
            title: 'Recorded here only. Nothing was posted to Discord, because nothing here needs a person.',
            text: 'log only',
          })
          : null,
        h('span', { class: 'muted', text: SOURCE_LABEL[a.source] ?? a.source }),
        timeEl(a.at)),
      // Pre-wrap: the body is plain text assembled with newlines by the
      // producers, not markup. Split into text nodes and anchors, never
      // innerHTML, so a Discord-flavoured body still cannot become markup here.
      a.body ? h('p', { class: 'alert-body' }, bodyNodes(a.body)) : null,
      h('div', { class: 'alert-foot' },
        alertRefButton(a),
        // No Acknowledge on a log-only alert. Acknowledging clears something
        // from the open count, and a log-only alert was never in it, so the
        // button would be a control that visibly does nothing.
        acknowledged
          ? h('span', { class: 'muted' },
            'Acknowledged by ',
            h('span', { class: 'who', text: a.acknowledged_by || 'someone' }),
            ' ',
            timeEl(a.acknowledged_at))
          : logOnly
            ? h('span', { class: 'muted', text: 'Nothing to acknowledge.' })
            : h('button', {
              type: 'button',
              class: 'btn secondary',
              onclick: (e) => acknowledgeAlert(a.id, e.currentTarget),
            }, 'Acknowledge')));
  }

  async function loadAlerts() {
    const limit = $('#alerts-limit').value;
    const unackOnly = $('#alerts-unack-only').checked;
    const res = await api(
      `/admin/alerts?limit=${encodeURIComponent(limit)}${unackOnly ? '&unacknowledged=1' : ''}`,
    );
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }

    const alerts = res.body.alerts || [];
    const unacknowledged = Number(res.body.unacknowledged ?? 0);

    replace($('#alerts-list'), alerts.length
      ? alerts.map(alertCard)
      : h('p', { class: 'muted', text: unackOnly ? 'Nothing unacknowledged.' : 'No alerts yet.' }));

    $('#alerts-note').textContent = alerts.length
      ? `${alerts.length} shown, ${unacknowledged} unacknowledged.`
      : `${unacknowledged} unacknowledged.`;

    // Same rule as the queue badge: only a non-zero count earns one.
    $('#alerts-count').textContent = unacknowledged ? String(unacknowledged) : '';
    syncNavBadge();

    state.alerts = alerts;
    state.alertsUnacknowledged = unacknowledged;
    // The Overview's alerts panel reads this, and acknowledging from the tab
    // has to move the number on the landing page too. Re-rendered rather than
    // patched, for the same reason the other counts are: it derives.
    renderOverviewAlerts();
    return undefined;
  }

  /**
   * The Overview's alerts panel: what is still open, most urgent first.
   *
   * Errors before warnings before the rest, NOT newest first the way the tab
   * is. A landing page answers "is anything wrong", and a fresh `info` sitting
   * above a six-hour-old `error` answers it wrongly.
   */
  function renderOverviewAlerts() {
    const box = $('#overview-alerts');
    if (!box) return;

    // Log-only alerts are excluded, matching `total`, which the server counts
    // the same way. A panel listing rows the count beside it does not include
    // reads as a broken number.
    const open = state.alerts.filter((a) => !a.acknowledged_at && !isLogOnly(a));
    const total = state.alertsUnacknowledged;

    if (!total) {
      replace(box, h('p', { class: 'muted', text: 'Nothing open. Alerts that have been acknowledged stay in the Alerts tab.' }));
      return;
    }

    const RANK = { error: 0, warn: 1, info: 2, recovery: 3 };
    const SHOWN = 4;
    const sorted = [...open].sort(
      (a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9) || String(b.at).localeCompare(String(a.at)),
    );

    replace(box,
      sorted.slice(0, SHOWN).map((a) => h('div', { class: `overview-alert sev-${SEVERITY_LABEL[a.severity] ? a.severity : 'info'}` },
        h('span', { class: 'alert-sev', text: SEVERITY_LABEL[a.severity] ?? 'Info' }),
        h('span', { class: 'overview-alert-title' }, alertTitleNodes(a.title)),
        h('span', { class: 'muted', text: SOURCE_LABEL[a.source] ?? a.source }),
        timeEl(a.at))),
      // Says what is NOT on screen. A panel capped at four that does not admit
      // it reads as "four open" when there are twenty.
      h('button', {
        class: 'btn secondary', type: 'button',
        onclick: () => switchTab('alerts'),
      }, total > SHOWN ? `See all ${total} open alerts` : 'Open the Alerts tab'));
  }

  // ------------------------------------ mods not published on Nexus --

  const MOD_STATUS_NOTE = {
    wastebinned: 'Nexus reports this mod as deleted, so its pin is off the map. '
      + 'The record itself has not been edited. Dismiss to put the pin back.',
    hidden: 'The pin is still up and nothing here will take it down. Hidden covers '
      + 'an author mid-upload and a moderation hold equally, and only the reason on '
      + 'the mod page says which.',
    absent: 'Nexus has stopped answering about this mod at all, which is not the '
      + 'same as reporting it deleted. The pin is still up.',
  };

  const modStatusNote = (s) => MOD_STATUS_NOTE[s]
    ?? `Nexus reports this mod as "${s}", which this dashboard has not been taught. `
      + 'The pin is still up.';

  /**
   * Pinned mods Nexus no longer calls published (#900).
   *
   * Server state, unlike every other number on the Overview: how many
   * consecutive sweeps have said so is a fact about a run of cron ticks, and
   * nothing in the browser can derive it from the locations list.
   *
   * The list is served whole, confirmed rows and not, and this decides what to
   * show. A mod that has looked odd for one sweep is not news; the panel would
   * cry wolf every time Nexus hiccupped if the API had already called it one.
   */
  async function loadNexusStatus() {
    const res = await api('/admin/nexus-status');
    if (!res.ok) {
      const [kind, message] = describeFailure(res);
      banner(kind, message);
      return false;
    }
    state.nexusMods = res.body.mods || [];
    renderNexusStatus();
    // The health panel's drift row subtracts the withheld pins, so it has to be
    // redrawn when this list moves. Only when it is on screen: renderOverview
    // re-reads the public endpoints, which is not free.
    if (!$('#tab-overview').hidden) renderOverview();
    return true;
  }

  /** Whole days since a timestamp, floored at one: never "0 days". */
  function daysSince(iso) {
    const ms = Date.now() - Date.parse(iso);
    return Number.isFinite(ms) ? Math.max(1, Math.round(ms / 86400000)) : 1;
  }

  /**
   * One confirmed mod. Borrows the Alerts tab's card rather than defining a
   * second one: same severity stripe, same head/body/foot, and the two panels
   * report the same kind of thing.
   */
  function modStatusEntry(r) {
    const days = daysSince(r.first_seen_at);
    // The stripe carries the difference the reader has to see first: a pin that
    // is already down is a stronger statement than one that needs a decision.
    const severity = r.withheld ? 'error' : 'warn';
    return h('div', { class: `alert-entry sev-${severity}` },
      h('div', { class: 'alert-head' },
        h('span', { class: 'alert-sev', text: modStatusLabel(r.status) }),
        h('strong', { class: 'alert-title', text: r.mod_name || 'Name unknown' }),
        nexusLink(r.nexus_id),
        r.withheld ? h('span', { class: 'chip', text: 'pin withheld' }) : null,
        h('span', { class: 'spacer', style: 'flex:1' }),
        h('span', { class: 'muted', text: `${r.streak} sweeps` }),
        timeEl(r.first_seen_at)),
      h('p', {
        class: 'alert-body',
        text: `${days} day${days === 1 ? '' : 's'}. ${modStatusNote(r.status)}`,
      }),
      h('div', { class: 'alert-foot' },
        // The pin, not the mod, is the thing that can be changed, so the buttons
        // go to the record rather than to Nexus. One per pin: a mod can supply
        // two locations, and a decision about one says nothing about the other.
        r.locations.map((l) => h('button', {
          type: 'button',
          class: 'btn secondary',
          onclick: () => { switchTab('locations'); selectLocation(l.id); },
        }, `Open ${l.name}`)),
        h('button', {
          type: 'button',
          class: 'btn secondary',
          title: r.withheld
            ? 'Put the pin back and stop showing this. The mod stays flagged underneath.'
            : 'Stop showing this. The mod stays flagged underneath, and the pin is untouched.',
          onclick: (e) => dismissModStatus(r.nexus_id, e.currentTarget),
        }, r.withheld ? 'Keep the pin' : 'Dismiss')));
  }

  /**
   * The panel. Collapses to one muted line on a quiet day, like the alerts
   * panel above it, and says what it is NOT showing rather than implying the
   * confirmed rows are everything being tracked.
   */
  function renderNexusStatus() {
    const box = $('#overview-mod-status');
    if (!box) return;

    const rows = state.nexusMods;
    const open = rows.filter((r) => r.flagged_at && !r.dismissed_at);
    const dismissed = rows.filter((r) => r.dismissed_at).length;
    const watching = rows.filter((r) => !r.flagged_at).length;
    const aside = [
      watching ? `${watching} seen once, not confirmed` : null,
      dismissed ? `${dismissed} dismissed` : null,
    ].filter(Boolean).join(', ');

    if (!open.length) {
      replace(box, h('p', {
        class: 'muted',
        text: `Every pin points at a mod Nexus still publishes${aside ? ` (${aside})` : ''}.`,
      }));
      return;
    }

    // Deleted first: those pins are already off the map, and the rest are
    // asking for a decision that has not been made yet.
    const RANK = { wastebinned: 0, hidden: 1, absent: 2 };
    const sorted = [...open].sort(
      (a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9)
        || String(a.first_seen_at).localeCompare(String(b.first_seen_at)),
    );

    replace(box,
      sorted.map(modStatusEntry),
      aside ? h('p', { class: 'muted', text: `Also tracked: ${aside}.` }) : null);
  }

  /**
   * Dismiss one flag. The row and its count stay; the panel stops showing it.
   * For a deleted mod it also puts the pin back, and the button says so.
   */
  async function dismissModStatus(nexusId, button) {
    button.disabled = true;
    const res = await api(`/admin/nexus-status/${encodeURIComponent(nexusId)}`, {
      method: 'PATCH',
      body: { dismissed: true },
    });
    if (!res.ok) {
      button.disabled = false;
      const [kind, message] = describeFailure(res);
      return banner(kind, message);
    }
    clearBanner();
    // The Worker rebuilds the dataset for this, in the background. Until that
    // lands the origin still serves what it served a second ago; see the note
    // on state.awaitingRebuild.
    if (res.body?.mod?.status === 'wastebinned') state.awaitingRebuild = true;
    return loadNexusStatus();
  }

  // -------------------------------------------------- narrow-screen nav --

  /**
   * The two widths admin.css changes shape at, read back here so the two files
   * agree. 70rem is where `.split` stacks; 60rem is where the tabs fold into the
   * drawer. Both are `matchMedia` rather than a resize handler, so crossing a
   * breakpoint is one event instead of a hundred.
   *
   * If either number moves in the stylesheet it moves here in the same commit.
   * The stylesheet decides what the reader sees; this decides whether the back
   * gesture has anything to dismiss. Disagreement means back leaves the page.
   */
  const NARROW = window.matchMedia('(max-width: 70rem)');
  const MENU = window.matchMedia('(max-width: 60rem)');

  /**
   * What is open OVER the page, held as session history.
   *
   * Two things can cover what is behind them: the nav drawer, and, once the
   * split has stacked, a record's editor. On Android the back gesture is how
   * both get dismissed, and a plain CSS class would take the reader out of the
   * dashboard rather than out of the thing they opened.
   *
   * So each is a real history entry, and `applyOverlays` is the ONLY function
   * that touches the classes. It runs from `popstate`, or from the push that
   * created the entry, so the DOM and the history stack cannot drift apart.
   * Every close route (the Close button, the backdrop, Escape, a tab switch)
   * unwinds through history rather than clearing a class directly.
   *
   * The stack is only ever `[]`, `['menu']`, `['detail']` or `['detail','menu']`:
   * the backdrop covers the whole viewport, so no row can be tapped while the
   * drawer is open. That is why `popOverlay` can assume the thing it is asked to
   * close is the top entry.
   */
  let overlays = [];
  // Set while a popstate is being applied, so the select* call that closes a
  // pane does not try to unwind the very entry that is already unwinding.
  let unwinding = false;

  const CLOSE_DETAIL = {
    locations: () => selectLocation(null),
    mods: () => selectMod(null),
    tags: () => selectTag(null),
    queue: () => selectSubmission(null),
  };

  function applyOverlays(next) {
    const was = overlays;
    overlays = next;

    const menu = next.includes('menu');
    const detail = next.includes('detail');

    document.body.classList.toggle('menu-open', menu);
    document.body.classList.toggle('detail-open', detail);
    $('#nav-toggle').setAttribute('aria-expanded', String(menu));
    $('#nav-backdrop').hidden = !menu;
    $('#detail-back').hidden = !detail;

    // The entry went, so the pane it stood for goes with it.
    if (was.includes('detail') && !detail) {
      unwinding = true;
      CLOSE_DETAIL[state.detailTab]?.();
      state.detailTab = null;
      unwinding = false;
    }
  }

  function pushOverlay(kind) {
    if (overlays.includes(kind)) return;
    const next = [...overlays, kind];
    history.pushState({ ncz: next }, '');
    applyOverlays(next);
  }

  const popOverlay = (kind) => { if (overlays.includes(kind)) history.back(); };

  /** One `go`, so the whole stack unwinds in a single popstate. */
  const closeOverlays = () => { if (overlays.length) history.go(-overlays.length); };

  const toggleMenu = () => (overlays.includes('menu') ? popOverlay('menu') : pushOverlay('menu'));

  /**
   * A record was opened.
   *
   * Below 70rem that is a navigation: the editor replaces the list, so there has
   * to be something to come back to. Above it the editor fills a pane that is
   * already on screen, and nothing is pushed, because selecting a row on a
   * desktop is not a place anyone should be able to press Back out of.
   */
  function openDetail(tab) {
    state.detailTab = tab;
    if (unwinding || !NARROW.matches) return;
    pushOverlay('detail');
  }

  function closeDetail() {
    if (unwinding) return;
    state.detailTab = null;
    popOverlay('detail');
  }

  /**
   * The number on the closed menu button.
   *
   * Summed from the tab badges already rendered, not recomputed from state. Two
   * independent counts of the same thing is how #823 happened, and this has no
   * reason to be a second consumer of anything.
   */
  function syncNavBadge() {
    const total = ['#queue-count', '#candidates-count', '#alerts-count']
      .reduce((n, sel) => n + (Number($(sel).textContent) || 0), 0);
    $('#nav-count').textContent = total ? String(total) : '';
  }

  // ---------------------------------------------------------------- tabs --

  const TABS = ['overview', 'locations', 'mods', 'queue', 'candidates', 'tags', 'alerts', 'audit'];

  function switchTab(name) {
    // A tab is a different place, so nothing opened over the old one survives
    // the move. Without this, opening the drawer over an open record and tapping
    // Queue lands on a queue showing its review pane with nothing selected.
    closeOverlays();
    for (const btn of document.querySelectorAll('nav.tabs button')) {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === name));
    }
    for (const id of TABS) {
      $(`#tab-${id}`).hidden = id !== name;
    }
    if (name === 'audit') loadAudit();
    if (name === 'mods') loadMods();
    if (name === 'alerts') loadAlerts();
    // A Leaflet map built while its pane was display:none measured a zero-sized
    // container, so it has to be told the size it actually has now.
    state.miniMaps[name]?.invalidateSize?.();
    // Recomputed on entry rather than cached: the counts are derived from
    // state that any edit in another tab may have moved.
    if (name === 'overview') renderOverview();
  }

  // ---------------------------------------------------------------- boot --

  async function main() {
    // Surface a callback error, then strip it so a refresh does not re-show it.
    const params = new URLSearchParams(location.search);
    const err = params.get('error');
    // Where the alert in Discord points. Read before the sign-in gate and kept
    // across it: arriving from the channel signed out means bouncing through
    // GitHub, and the destination has to survive that round trip.
    const deepLink = Number(params.get('submission'));
    let callbackBanner = null;
    if (err) {
      const [kind, message] = CALLBACK_ERRORS[err] || ['error', `Sign-in failed (${err}).`];
      callbackBanner = h('div', { class: `notice ${kind}`, text: message });
      params.delete('error');
    }
    // Stripped either way. The parameter is an instruction for this load, not
    // state: left in place it would reopen the same submission on every refresh,
    // including one taken hours later to look at something else.
    if (err || params.has('submission')) {
      params.delete('submission');
      history.replaceState({}, '', location.pathname + (params.toString() ? `?${params}` : ''));
    }

    const allowed = await checkSession(callbackBanner);
    if (allowed !== true) return;

    document.body.classList.remove('gate');
    $('#whoami').textContent = state.login;
    $('#api-label').textContent = API.replace('https://', '');
    $('#signout').onclick = signOut;

    for (const btn of document.querySelectorAll('nav.tabs button')) {
      btn.onclick = () => switchTab(btn.dataset.tab);
    }

    // The overlay layer. `popstate` is the only applier; everything else either
    // pushes an entry or asks history to unwind one. See the note on `overlays`.
    window.addEventListener('popstate', (e) => applyOverlays(
      Array.isArray(e.state?.ncz) ? e.state.ncz : [],
    ));
    $('#nav-toggle').onclick = toggleMenu;
    $('#nav-backdrop').onclick = () => popOverlay('menu');
    $('#detail-back').onclick = () => popOverlay('detail');
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlays.length) history.back();
    });
    // A rotation can cross the split breakpoint with a record already open.
    // Wide to narrow leaves the editor covering the screen with no entry behind
    // it, so back would leave the dashboard; push one. Narrow to wide leaves an
    // entry for a pane that covers nothing, which is harmless: back deselects.
    NARROW.addEventListener('change', (e) => {
      if (e.matches && state.detailTab && !overlays.includes('detail')) pushOverlay('detail');
    });
    MENU.addEventListener('change', (e) => { if (!e.matches) popOverlay('menu'); });
    // The header gives its wordmark back once the page has moved. A threshold
    // rather than any scroll at all, so a touch bounce does not flicker it.
    window.addEventListener('scroll', () => {
      document.body.classList.toggle('scrolled', window.scrollY > 24);
    }, { passive: true });
    // The inputs write into the filter state rather than being read from it,
    // so the Overview tiles and the controls cannot disagree about what the
    // list is showing.
    $('#loc-search').addEventListener('input', (e) => setFilter({ q: e.target.value }));
  $('#mod-search').addEventListener('input', renderMods);
  $('#mod-filter').addEventListener('change', renderMods);
    $('#loc-status').addEventListener('change', (e) => setFilter({ status: e.target.value }));
    $('#loc-category').addEventListener('change', (e) => setFilter({ category: e.target.value }));

    // The split panes are sized against the viewport minus the top bar, and the
    // bar wraps on narrow windows, so measure it rather than assuming a height
    // that would clip the last row or leave a dead gap.
    const topbar = document.querySelector('.topbar');
    const measure = () => document.documentElement.style.setProperty(
      '--topbar-h', `${topbar.offsetHeight}px`,
    );
    measure();
    new ResizeObserver(measure).observe(topbar);

    // The freshness pill lives with Rebuild, which is the control it exists to
    // prompt. That group folds into the drawer below the nav breakpoint, and a
    // staleness indicator behind a closed menu reports nothing, so the pill (and
    // only the pill) comes back out into the bar. One element that changes
    // parent, rather than two that can disagree about the same number.
    const freshness = $('#freshness');
    const drawer = $('#topbar-drawer');
    const placeFreshness = (narrow) => (narrow
      ? topbar.insertBefore(freshness, drawer)
      : $('.topbar-meta').prepend(freshness));
    placeFreshness(MENU.matches);
    MENU.addEventListener('change', (e) => placeFreshness(e.matches));
    $('#loc-new').onclick = () => selectLocation('');
    $('#tag-new').onclick = () => selectTag('');
    $('#audit-refresh').onclick = loadAudit;
    $('#audit-limit').onchange = loadAudit;
    $('#audit-actor').onchange = (e) => {
      state.auditFilter.actor = e.target.value;
      renderAudit();
    };
    $('#audit-action').onchange = (e) => {
      state.auditFilter.action = e.target.value;
      renderAudit();
    };
    // Normalised once, here, so the match is a plain `includes` on values that
    // are already lowercase. A reviewer pastes part of a UUID out of a URL or a
    // Discord message and it arrives with whatever case and spacing it had.
    $('#audit-target').oninput = (e) => {
      state.auditFilter.target = e.target.value.trim().toLowerCase();
      renderAudit();
    };
    $('#audit-clear').onclick = () => {
      state.auditFilter = { actor: '', action: '', target: '' };
      $('#audit-target').value = '';
      renderAudit();
    };
    $('#alerts-refresh').onclick = loadAlerts;
    $('#alerts-limit').onchange = loadAlerts;
    $('#alerts-unack-only').onchange = loadAlerts;
    $('#rebuild').onclick = (e) => rebuildDataset(e.currentTarget);
    $('#queue-refresh').onclick = loadQueue;
    $('#queue-status').onchange = (e) => {
      state.queueStatus = e.target.value;
      renderQueue();
    };
    $('#candidates-refresh').onclick = loadCandidates;

    // Tags first: the location editor's picker is built from them.
    await loadTags();
    await loadLocations();
    // Both feed counts the Overview and the tab badges derive from, so they
    // load at boot rather than on first visit to their tab. A badge that only
    // appears once you have already gone looking is not a notification.
    await Promise.all([loadQueue(), loadCandidates(), loadAlerts(), loadNexusStatus()]);
    await refreshFreshness();
    // Overview is the landing tab, and its numbers come from what was just
    // loaded, so it is rendered after both rather than on its own fetch.
    await renderOverview();

    // Last, because it overrides the landing tab and needs the queue already
    // loaded to select a row in it.
    if (Number.isInteger(deepLink) && deepLink > 0) openSubmission(deepLink);
  }

  /**
   * Open one submission from a link, wherever it came from.
   *
   * The queue's status filter is cleared first: it defaults to pending, and a
   * link followed after the submission was already resolved would otherwise land
   * on a queue that does not contain it and select nothing, which reads as a
   * broken link rather than as "somebody got here first".
   *
   * A submission that is genuinely gone says so, rather than dumping the
   * reviewer on an empty Queue tab with no explanation.
   */
  async function openSubmission(id) {
    switchTab('queue');
    // The queue can predate the link: the Alerts tab refreshes on its own, and
    // a submission that arrived after boot is not in `state.submissions` yet.
    const missing = () => !state.submissions.some((s) => s.id === id);
    if (missing()) await loadQueue();
    if (missing()) {
      banner('error', `Submission #${id} is not in the queue. It may have been purged.`);
      return;
    }
    state.queueStatus = '';
    $('#queue-status').value = '';
    renderQueue();
    selectSubmission(id);
  }

  main();
})();
