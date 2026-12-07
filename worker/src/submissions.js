/**
 * The submission queue: the first PUBLIC WRITE route on this API.
 *
 * Every other write path is a pull request or an authenticated collaborator
 * using the dashboard. `POST /submissions` is neither, so three checks that sit
 * elsewhere for them belong here:
 *
 * - **Validation is server-side or it does not exist.** The submit form's rules
 *   sit in the layer the submitter controls. validateLocationInput is shared
 *   with the admin editor, so a submission cannot express something the editor
 *   would refuse.
 * - **Admin-only fields are refused, not ignored.** `status`, `admin_notes` and
 *   `source` are writable by an admin and are part of the same validator, so a
 *   payload carrying `status: 'published'` has to be rejected here. Dropping
 *   them silently would leave an approve path applying a field the submitter
 *   chose.
 * - **Nothing published by this route reaches the map.** A row lands in
 *   `submissions` with status `pending`. Approval is a separate, gated action.
 *
 * ## What is stored about the submitter, and why
 *
 * A salted SHA-256 of the IP, never the IP. The salt is a secret, and **an
 * unset salt fails the request closed**: SHA-256 of an IPv4 address without one
 * has four billion possible inputs and is reversed by enumeration in seconds,
 * so an unsalted hash is a stored IP with extra steps.
 *
 * It exists for the rate limit and for abuse triage, and is purged at
 * RETENTION_DAYS by purgeSubmitterIps(), which the cron calls. See docs/privacy.md.
 *
 * `submitter_contact` is optional, and is for a reviewer to ask a question
 * about the submission. Nothing else reads it.
 */

import { validateLocationInput } from './validate.js';
import { readTagSlugs } from './tag-registry.js';
import { readCandidates } from './nexus-cache.js';
import { writeAudit } from './audit.js';
import { raiseAlert, escapeDiscord } from './alerts.js';

const KINDS = ['create', 'create_many', 'edit', 'remove'];

/** Fields only an admin may set. Present in validateLocationInput's writable set. */
const ADMIN_ONLY = ['status', 'admin_notes', 'source'];

/**
 * `create_many`: several locations from one mod, sent and reviewed as one.
 *
 * The request carries the fields the locations share once, plus a `locations`
 * array holding only what differs per pin. The Worker expands each pin into a
 * whole create payload and validates it exactly as a single `create` is, so a
 * batch cannot express anything a single submission would be refused for.
 *
 * Fewer than two is a plain `create`, and is refused here rather than accepted,
 * so the queue never holds two shapes for the same thing.
 */
export const MANY_MIN = 2;
export const MANY_MAX = 100;
/** What a pin may set for itself. Everything else is shared, and a pin's description overrides the shared one. */
const PIN_FIELDS = ['name', 'coordinates', 'yaw', 'description'];
/** Shared fields that only make sense per pin, so a batch carrying them at the top is a mistake. */
const PER_PIN_ONLY = ['name', 'coordinates', 'yaw'];

const NOTE_MAX = 1000;
const CONTACT_MAX = 200;
const REASON_MAX = 1000;

/** Submissions accepted from one address per window. */
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 60 * 60 * 1000;

/** How long a submitter's hashed address is kept. */
export const RETENTION_DAYS = 90;

/**
 * CORS for the public write route.
 *
 * Wildcard, and deliberately NOT the credentialed adminCors: submissions are
 * anonymous, no cookie is read, and `Allow-Credentials` with a wildcard origin
 * is rejected by the browser outright. The preflight in index.js has to name
 * this prefix or every POST dies before the handler runs.
 */
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS },
});

/** Hex SHA-256 of `salt:value`, via Web Crypto. */
async function saltedHash(salt, value) {
  const bytes = new TextEncoder().encode(`${salt}:${value}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify a Turnstile token server-side.
 *
 * Returns a reason rather than a boolean, because the modal has to tell a
 * duplicate or expired token (re-render the widget, the submitter did nothing
 * wrong) apart from a refusal. Tokens are single-use and expire after five
 * minutes, so `timeout-or-duplicate` is the common answer for a form left open.
 *
 * A network failure is NOT treated as a pass. A bot check that opens on error
 * is a bot check an attacker can trigger.
 */
export async function verifyTurnstile(env, token, remoteip, fetchImpl = fetch) {
  if (!env.TURNSTILE_SECRET_KEY) return { ok: false, code: 'verification_unavailable' };
  if (typeof token !== 'string' || !token) return { ok: false, code: 'turnstile_missing' };
  try {
    const res = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip }),
    });
    if (!res.ok) return { ok: false, code: 'verification_unavailable' };
    const body = await res.json();
    if (body?.success) return { ok: true };
    const codes = body?.['error-codes'] ?? [];
    return {
      ok: false,
      code: codes.includes('timeout-or-duplicate') ? 'turnstile_expired' : 'turnstile_failed',
      errors: codes,
    };
  } catch {
    return { ok: false, code: 'verification_unavailable' };
  }
}

/**
 * Submissions from this address inside the window.
 *
 * Counted from the `submissions` table rather than a counter store, so it needs
 * no new table and no KV write per attempt. It counts only what was ACCEPTED:
 * a refused submission writes no row, so a submitter fixing a validation error
 * six times is not locked out for an hour.
 */
async function recentCount(env, ipHash, nowMs) {
  const since = new Date(nowMs - RATE_WINDOW_MS).toISOString();
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM submissions WHERE submitter_ip_hash = ? AND created_at >= ?',
  ).bind(ipHash, since).first();
  return row?.n ?? 0;
}

/** The location fields of a payload, with the admin-only ones called out. */
function checkPayload(payload, { tagNames, partial }) {
  const errors = [];
  if (payload === undefined || payload === null) return { errors: ['payload is required'] };
  for (const key of ADMIN_ONLY) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      errors.push(`${key} cannot be set on a submission: it is decided at review`);
    }
  }
  const stripped = { ...payload };
  for (const key of ADMIN_ONLY) delete stripped[key];
  const result = validateLocationInput(stripped, { tagNames, partial });
  return { errors: [...errors, ...result.errors], values: stripped };
}

/**
 * Expand and validate a `create_many` payload.
 *
 * Returns `{errors}` or `{values: {locations: [payload, ...]}}`, where each
 * payload is a whole create. What is STORED is the expanded list, so approval
 * and the review queue read ordinary location payloads and never re-derive the
 * merge.
 *
 * An error caused by a shared field would otherwise repeat once per pin, so an
 * error every pin reports identically is reported once, unprefixed. Anything
 * else is prefixed with the pin's position and name, which is what the
 * submitter needs to find it in a list of seventy.
 */
function checkMany(payload, { tagNames }) {
  if (payload === undefined || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return { errors: ['payload must be an object'] };
  }
  const { locations, ...shared } = payload;
  if (!Array.isArray(locations)) return { errors: ['payload.locations must be an array'] };
  if (locations.length < MANY_MIN) {
    return { errors: [`a batch needs at least ${MANY_MIN} locations; send one location as kind "create"`] };
  }
  if (locations.length > MANY_MAX) {
    return { errors: [`a batch holds at most ${MANY_MAX} locations; split it into more than one submission`] };
  }

  const errors = [];
  for (const key of PER_PIN_ONLY) {
    if (Object.prototype.hasOwnProperty.call(shared, key)) {
      errors.push(`${key} is set per location, inside payload.locations`);
    }
  }

  const perPin = locations.map((pin) => {
    if (pin === null || typeof pin !== 'object' || Array.isArray(pin)) {
      return { errors: ['must be an object'], values: null };
    }
    const extra = Object.keys(pin).filter((k) => !PIN_FIELDS.includes(k));
    const own = extra.length
      ? [`may set only ${PIN_FIELDS.join(', ')}; it also sets ${extra.join(', ')}`]
      : [];
    const checked = checkPayload({ ...shared, ...pin }, { tagNames, partial: false });
    return { errors: [...own, ...checked.errors], values: checked.values };
  });

  const everyPin = (message) => perPin.every((p) => p.errors.includes(message));
  const sharedErrors = [...new Set(perPin.flatMap((p) => p.errors))].filter(everyPin);
  errors.push(...sharedErrors);
  perPin.forEach((p, i) => {
    const label = typeof locations[i]?.name === 'string' && locations[i].name
      ? `location ${i + 1} ("${locations[i].name}")`
      : `location ${i + 1}`;
    for (const message of p.errors) {
      if (!sharedErrors.includes(message)) errors.push(`${label}: ${message}`);
    }
  });

  return { errors, values: { locations: perPin.map((p) => p.values) } };
}

function checkText(value, { field, max, required = false }) {
  if (value === undefined || value === null) {
    return required ? [`${field} is required`] : [];
  }
  if (typeof value !== 'string') return [`${field} must be a string`];
  if (required && !value.trim()) return [`${field} is required`];
  if (value.length > max) return [`${field} must be at most ${max} characters`];
  return [];
}

/**
 * The location this submission acts on, or null if there is no such record. An
 * edit or removal of nothing is a mistake, not a queue item.
 *
 * Returns `modified_at` as well as existence, because the two are one question
 * asked at one moment: the version the submitter's payload was written against
 * is the version that was there when the submission was accepted. Reading it in
 * a second query would let the record move between the check and the capture,
 * and store a base the submitter never saw.
 */
async function readLocationBase(env, id) {
  if (typeof id !== 'string' || !id) return null;
  // `name` comes along for the alert, which says WHICH record an edit or removal
  // is about. It is a curated value out of the registry, not submitter text.
  return env.DB.prepare('SELECT id, name, modified_at FROM locations WHERE id = ?').bind(id).first();
}

const KIND_LABEL = {
  create: 'New location', create_many: 'New locations', edit: 'Edit', remove: 'Removal',
};

/**
 * The two or three lines that tell a reviewer what landed, without opening
 * anything.
 *
 * ## What is quoted, and what is not
 *
 * Structured, validated fields only: the name, the category, the coordinates,
 * the NAMES of the fields an edit touches. Every one of those has been through
 * `validateLocationInput` and is bounded, enumerated, or numeric.
 *
 * `submitter_note`, `submitter_contact` and a removal's `reason` are still NOT
 * quoted. They are unreviewed free prose from an anonymous caller and this posts
 * to a channel; the reviewer reads them in the dashboard, behind the
 * collaborator gate. The alert says one EXISTS, which is the part that changes
 * whether the reviewer opens it now.
 *
 * `name` is submitter-controlled on a create, so it goes through
 * `escapeDiscord`: a mod called `@everyone` or `[click here](http://evil)` must
 * render as its own name and nothing else.
 */
function describeSubmission({ kind, stored, base, note, contact }) {
  if (kind === 'create_many') {
    const pins = stored?.locations ?? [];
    const first = pins[0] ?? {};
    const lines = [`**${KIND_LABEL[kind]}** · ${pins.length} locations, starting with ${first.name ? escapeDiscord(first.name) : 'unnamed'}`];
    const facts = [];
    if (first.category) facts.push(`Category: ${escapeDiscord(first.category, 40)}`);
    if (first.nexus_id) facts.push(`Nexus: ${escapeDiscord(first.nexus_id, 20)}`);
    if (facts.length) lines.push(facts.join(' · '));
    const attached = [note ? 'a note' : null, contact ? 'a contact' : null].filter(Boolean);
    if (attached.length) lines.push(`Submitter left ${attached.join(' and ')}.`);
    return lines.join('\n');
  }

  const subject = kind === 'create' ? stored?.name : base?.name;
  const lines = [`**${KIND_LABEL[kind] ?? kind}** · ${subject ? escapeDiscord(subject) : 'unnamed'}`];

  if (kind === 'create') {
    const facts = [];
    if (stored?.category) facts.push(`Category: ${escapeDiscord(stored.category, 40)}`);
    if (stored?.nexus_id) facts.push(`Nexus: ${escapeDiscord(stored.nexus_id, 20)}`);
    const coords = Array.isArray(stored?.coordinates)
      ? stored.coordinates.map((n) => Math.round(Number(n))).join(', ')
      : null;
    if (coords) facts.push(`At ${coords}`);
    if (facts.length) lines.push(facts.join(' · '));
  } else if (kind === 'edit') {
    // Field NAMES, not values. Which fields moved is what decides how long a
    // review takes; the values are in the dashboard's diff, next to what they
    // are replacing, which is the only place they can be judged.
    const fields = Object.keys(stored ?? {});
    lines.push(fields.length ? `Changes: ${fields.join(', ')}` : 'Changes: none stated');
  } else {
    lines.push('Asks for the pin to come off the map. A reason was given.');
  }

  const attached = [note ? 'a note' : null, contact ? 'a contact' : null].filter(Boolean);
  if (attached.length) lines.push(`Submitter left ${attached.join(' and ')}.`);

  return lines.join('\n');
}

/**
 * POST /submissions. 201 with the queued id, or a refusal with a distinct code
 * so the modal can act on it rather than showing one generic error.
 */
async function create(request, env, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return json({ error: 'invalid_body', detail: 'body must be a JSON object' }, 400);
  }

  const kind = body.kind;
  if (!KINDS.includes(kind)) {
    return json({ error: 'invalid_kind', detail: `kind must be one of: ${KINDS.join(', ')}` }, 400);
  }

  // The salt first: without it nothing about the submitter may be stored, and
  // that is a server misconfiguration rather than a bad request.
  if (!env.SUBMISSION_IP_SALT) {
    return json({ error: 'submissions_unavailable', detail: 'server is missing its hash salt' }, 503);
  }

  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  const ipHash = await saltedHash(env.SUBMISSION_IP_SALT, ip);

  // Before validation, so a refusal cannot be used to probe the validator, and
  // before Turnstile, so a flood costs no siteverify calls.
  if (await recentCount(env, ipHash, nowMs) >= RATE_LIMIT) {
    return json({
      error: 'rate_limited',
      detail: `at most ${RATE_LIMIT} submissions per hour`,
    }, 429);
  }

  const turnstile = await verifyTurnstile(env, body.turnstile_token, ip, fetchImpl);
  if (!turnstile.ok) {
    const status = turnstile.code === 'verification_unavailable' ? 503 : 403;
    return json({ error: turnstile.code }, status);
  }

  const errors = [
    ...checkText(body.submitter_note, { field: 'submitter_note', max: NOTE_MAX }),
    ...checkText(body.submitter_contact, { field: 'submitter_contact', max: CONTACT_MAX }),
  ];
  let stored = null;
  // The version of the record this submission is written against. NULL for a
  // create, which has no base: see migration 0008.
  let baseModifiedAt = null;
  // The record an edit or removal acts on, kept for the alert below.
  let base = null;

  if (kind === 'create') {
    const tagNames = await readTagSlugs(env);
    const checked = checkPayload(body.payload, { tagNames, partial: false });
    errors.push(...checked.errors);
    stored = checked.values ?? null;
  } else if (kind === 'create_many') {
    const checked = checkMany(body.payload, { tagNames: await readTagSlugs(env) });
    errors.push(...checked.errors);
    stored = checked.values ?? null;
  } else {
    base = await readLocationBase(env, body.location_id);
    if (!base) {
      errors.push('location_id must be an existing location');
    } else {
      baseModifiedAt = base.modified_at ?? null;
    }
    if (kind === 'edit') {
      const tagNames = await readTagSlugs(env);
      const checked = checkPayload(body.payload, { tagNames, partial: true });
      errors.push(...checked.errors);
      if (checked.values && Object.keys(checked.values).length === 0) {
        errors.push('payload must contain at least one changed field');
      }
      stored = checked.values ?? null;
    } else {
      // A removal carries no location fields: there is nothing to apply, and a
      // payload here would be a request the reviewer cannot act on.
      if (body.payload !== undefined && body.payload !== null) {
        errors.push('a removal carries no payload, only a reason');
      }
      errors.push(...checkText(body.reason, { field: 'reason', max: REASON_MAX, required: true }));
      stored = { reason: body.reason };
    }
  }

  if (errors.length) return json({ error: 'invalid_submission', errors }, 400);

  const createdAt = new Date(nowMs).toISOString();
  const result = await env.DB.prepare(
    `INSERT INTO submissions
       (kind, location_id, payload, status, submitter_note, submitter_contact,
        submitter_ip_hash, created_at, base_modified_at)
     VALUES (?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
  ).bind(
    kind,
    kind === 'create' || kind === 'create_many' ? null : body.location_id,
    JSON.stringify(stored ?? {}),
    body.submitter_note ?? null,
    body.submitter_contact ?? null,
    ipHash,
    createdAt,
    baseModifiedAt,
  ).run();

  const id = result?.meta?.last_row_id ?? null;

  // Audited like any other write. The actor is not a person here, and saying
  // 'anonymous' rather than inventing one keeps the log honest about what is
  // known. The IP hash is deliberately NOT in the audit row: it is retained
  // for 90 days on the submission and the audit log is append-only forever.
  await writeAudit(env, {
    actor: 'anonymous',
    action: `submission.${kind}`,
    target: id === null ? null : String(id),
    after: { kind, location_id: body.location_id ?? null, payload: stored },
  }, nowMs);

  // Tell someone. Until this existed, a submission reached the queue and nobody
  // was told: the three workflows retired at the D1 cutover had carried the only
  // notification, and the dashboard replaced the queue's UI without replacing
  // its doorbell. See learnings/retiring-a-channel-took-the-only-submission-
  // notification-with-it.
  //
  // The post says what landed and links straight at it. What it does NOT quote,
  // and why, is in describeSubmission.
  //
  // The old GitHub-issue webhook posted an embed and edited it in place to show
  // merged or closed. That machinery came back, deliberately and much smaller:
  // `ref` below is what lets approving or rejecting this submission tick the
  // message green (see resolveAlertsByRef). Discord is still not the queue's UI
  // -- it cannot approve anything -- it just stops claiming work is open after
  // it is done.
  const origin = env.SITE_ORIGIN ?? 'https://nczoning.net';
  await raiseAlert(env, {
    source: 'submissions',
    severity: 'info',
    title: `${KIND_LABEL[kind] ?? kind} submission awaiting review`,
    body: describeSubmission({
      kind, stored, base, note: body.submitter_note, contact: body.submitter_contact,
    }),
    // A deep link, which the dashboard reads at boot: it switches to Queue and
    // opens this submission. A query parameter rather than a hash, because the
    // hash is already the overlay history's business (`popstate` in admin.js)
    // and a second writer of it would fight the drawer.
    link: id === null ? `${origin}/admin/` : `${origin}/admin/?submission=${id}`,
    // What this alert is ABOUT, so resolving the submission resolves the alert.
    ref: id === null ? null : `submission:${id}`,
    // The doorbell. A submission sits in the queue until a human approves or
    // rejects it, so this is the definition of actionable.
    notify: true,
    // `fetchImpl` is deliberately not threaded through: it is the Turnstile stub
    // in tests, and handing it the Discord post as well would make one fake
    // answer for two unrelated services.
  }, { nowMs });

  return json({ id, kind, status: 'pending' }, 201);
}

/**
 * GET /submissions/candidates: NCZoning-tagged mods that are neither a location
 * nor dismissed, for the submit form's first step.
 *
 * A `nexus_cache` query, not a live Nexus call: this is a public route, and
 * putting a third-party API on its critical path would make an anonymous
 * request able to trigger one.
 */
async function candidates(env) {
  return json({ candidates: await readCandidates(env) });
}

/**
 * Clear hashed addresses older than the retention window.
 *
 * Applied regardless of the submission's status, which is stricter than
 * "resolved submissions after 90 days": a submission still pending after three
 * months is abandoned, and there is no version of abuse triage that needs its
 * address. The row itself, and the queue, are untouched.
 *
 * An UPDATE matching nothing writes no rows, so this is free on the ordinary
 * tick and needs no gate of its own.
 */
export async function purgeSubmitterIps(env, nowMs = Date.now()) {
  const cutoff = new Date(nowMs - RETENTION_DAYS * 86400000).toISOString();
  const result = await env.DB.prepare(
    'UPDATE submissions SET submitter_ip_hash = NULL WHERE submitter_ip_hash IS NOT NULL AND created_at < ?',
  ).bind(cutoff).run();
  return result?.meta?.changes ?? 0;
}

/**
 * Route `/submissions*`. Returns null for any other path, so index.js can fall
 * through to the read routes.
 */
export async function handleSubmissions(request, env, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname !== '/submissions' && !url.pathname.startsWith('/submissions/')) return null;

  if (url.pathname === '/submissions/candidates') {
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    return candidates(env);
  }

  if (url.pathname === '/submissions') {
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    return create(request, env, opts);
  }

  return json({ error: 'not_found' }, 404);
}
