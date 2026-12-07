-- A mod is a record of its own: the fields its locations share, stored once.
--
-- Apply to BOTH databases (named environments inherit nothing), and BEFORE the
-- Worker that reads it deploys:
--   npx wrangler d1 migrations apply nczoning-data --remote
--   npx wrangler d1 migrations apply nczoning-data-staging --env staging --remote
--
-- ADDITIVE ONLY, and safe under the Worker that predates it: nothing old reads
-- these tables, and no existing column changes.
--
-- ## How locations inherit
--
-- WRITE-THROUGH, by value. Every location row keeps its complete, resolved
-- values, so the materializer, /v1 and every reader of `locations` are
-- unchanged. Editing a mod's field from A to B rewrites that field on each of
-- the mod's locations whose value is still A; a location holding anything else
-- has its own value and keeps it. There is no per-location "overrides" list to
-- keep in step: whether a location follows the mod is read off the values.
--
-- Fields shared this way: category, authors, credits, description, tags.
-- `display_name` and `admin_notes` belong to the mod alone.
--
-- ## The backfill below is lossless
--
-- No location changes. Each mod takes, per field, the value most of its
-- locations hold (ties to the earliest added), so a location that differs is
-- one that does not follow the mod for that field. /v1 is therefore
-- byte-identical before and after.
--
-- Only numeric nexus ids get a mod. WIP and Dummy are shared placeholders, not
-- mods, and grouping two unrelated WIP records would be wrong.

CREATE TABLE mods (
  nexus_id     TEXT PRIMARY KEY,
  -- NULL means the Nexus title (nexus_cache.name), which is what /v1 serves
  -- as mod_name. Set only when that title is unhelpful on the map.
  display_name TEXT,
  category     TEXT NOT NULL CHECK (category IN ('location-overhaul', 'new-location', 'other')),
  authors      TEXT NOT NULL,          -- JSON array, as locations.authors
  credits      TEXT,
  description  TEXT NOT NULL DEFAULT '',
  admin_notes  TEXT,                   -- admin-only, never served on /v1
  added_at     TEXT NOT NULL,
  modified_at  TEXT NOT NULL
);

-- A join rather than a JSON column, for the reason location_tags is one: a tag
-- rename cascades, and a tag in use cannot be deleted out from under a mod.
CREATE TABLE mod_tags (
  nexus_id TEXT NOT NULL REFERENCES mods(nexus_id) ON DELETE CASCADE,
  tag_slug TEXT NOT NULL REFERENCES tags(slug) ON UPDATE CASCADE,
  PRIMARY KEY (nexus_id, tag_slug)
);

CREATE INDEX idx_mod_tags_tag ON mod_tags (tag_slug);

-- One mod per numeric nexus id, each field its locations' most common value.
INSERT OR IGNORE INTO mods (nexus_id, category, authors, credits, description, added_at, modified_at)
SELECT
  n.nexus_id,
  (SELECT category FROM locations WHERE nexus_id = n.nexus_id
     GROUP BY category ORDER BY COUNT(*) DESC, MIN(added_at) LIMIT 1),
  (SELECT authors FROM locations WHERE nexus_id = n.nexus_id
     GROUP BY authors ORDER BY COUNT(*) DESC, MIN(added_at) LIMIT 1),
  (SELECT credits FROM locations WHERE nexus_id = n.nexus_id
     GROUP BY credits ORDER BY COUNT(*) DESC, MIN(added_at) LIMIT 1),
  (SELECT coalesce(description, '') FROM locations WHERE nexus_id = n.nexus_id
     GROUP BY description ORDER BY COUNT(*) DESC, MIN(added_at) LIMIT 1),
  n.first_added,
  n.first_added
FROM (
  SELECT nexus_id, MIN(added_at) AS first_added
    FROM locations
   WHERE nexus_id GLOB '[0-9]*' AND nexus_id NOT GLOB '*[^0-9]*'
   GROUP BY nexus_id
) AS n;

-- The mod's tags are the most common tag SET among its locations, copied from
-- the earliest location holding that set. Compared as sorted signatures,
-- because a set is the unit a location inherits.
WITH sig AS (
  SELECT l.id, l.nexus_id, l.added_at,
         coalesce((SELECT group_concat(tag_slug, ',') FROM
                    (SELECT tag_slug FROM location_tags WHERE location_id = l.id ORDER BY tag_slug)), '') AS s
    FROM locations AS l
   WHERE l.nexus_id IN (SELECT nexus_id FROM mods)
),
best AS (
  SELECT m.nexus_id,
         (SELECT s FROM sig WHERE sig.nexus_id = m.nexus_id
            GROUP BY s ORDER BY COUNT(*) DESC, MIN(added_at) LIMIT 1) AS s
    FROM mods AS m
),
pick AS (
  SELECT b.nexus_id,
         (SELECT id FROM sig WHERE sig.nexus_id = b.nexus_id AND sig.s = b.s
            ORDER BY added_at LIMIT 1) AS location_id
    FROM best AS b
)
INSERT OR IGNORE INTO mod_tags (nexus_id, tag_slug)
SELECT p.nexus_id, lt.tag_slug
  FROM pick AS p
  JOIN location_tags AS lt ON lt.location_id = p.location_id;
