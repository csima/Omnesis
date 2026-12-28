// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { KeyedMigration } from "../../data/keyed-migrations.js";
import type { Db } from "../../data/types.js";

/**
 * Permanent keys of the authored module. Append only; never rename or remove
 * a shipped key (see `data/keyed-migrations.ts`). Every table is new and
 * isolated, so no source cursor is affected.
 */
export const AUTHORED_MIGRATIONS: readonly KeyedMigration[] = [
  {
    key: "2026-12-27-csima-authored-core",
    description:
      "add the isolated authored page tables: pages, immutable revisions, receipts, events",
    invalidatesSourceCursors: false,
    up: createAuthoredCoreTables,
  },
  {
    key: "2026-12-28-csima-authored-graph",
    description:
      "add authored_edges: directed, dated, owner-only-by-default relationships between authored pages",
    invalidatesSourceCursors: false,
    up: createAuthoredGraphTables,
  },
  {
    key: "2026-12-28-csima-authored-records",
    description:
      "add authored page kind, visibility, occurred_on and metadata, and who retired an authored edge",
    invalidatesSourceCursors: false,
    up: addAuthoredRecordColumns,
  },
];

export function createAuthoredCoreTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS authored_pages (
      id TEXT PRIMARY KEY,
      namespace TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision >= 1),
      archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (namespace, slug)
    );

    CREATE TABLE IF NOT EXISTS authored_revisions (
      page_id TEXT NOT NULL REFERENCES authored_pages(id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      op TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      archived INTEGER NOT NULL CHECK (archived IN (0, 1)),
      actor_id TEXT NOT NULL,
      reason TEXT,
      request_id TEXT NOT NULL,
      digest TEXT NOT NULL,
      reverted_from INTEGER,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (page_id, revision)
    ) WITHOUT ROWID;

    CREATE TRIGGER IF NOT EXISTS authored_revisions_no_update
      BEFORE UPDATE ON authored_revisions
      BEGIN SELECT RAISE(ABORT, 'authored revisions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS authored_revisions_no_delete
      BEFORE DELETE ON authored_revisions
      BEGIN SELECT RAISE(ABORT, 'authored revisions are immutable'); END;

    CREATE TABLE IF NOT EXISTS authored_receipts (
      actor_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      page_id TEXT NOT NULL REFERENCES authored_pages(id),
      revision INTEGER NOT NULL,
      change_seq INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (actor_id, request_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS authored_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      page_id TEXT NOT NULL REFERENCES authored_pages(id),
      revision INTEGER NOT NULL,
      op TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_authored_events_page ON authored_events(page_id, seq);
    -- UNIQUE (namespace, slug) already indexes slug lookups and namespace
    -- listings; an early draft added this duplicate, so converge without it.
    DROP INDEX IF EXISTS idx_authored_pages_namespace;
  `);
}

/**
 * Directed relationships between authored pages, in any namespace. `predicate`
 * is a normalized open vocabulary (`invested_in`, `works_at`, or one nobody
 * planned for); `label` keeps the wording as written. Validity dates are
 * inclusive calendar dates, either end open. Visibility defaults to `owner`;
 * only an explicit `shared` widens it. Edges are never deleted or re-pointed:
 * a change retires the row (`retired_at`) and adds a new one, so history stays,
 * and at most one active edge exists per endpoints, predicate and start date.
 */
export function createAuthoredGraphTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS authored_edges (
      id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
      from_page_id TEXT NOT NULL REFERENCES authored_pages(id),
      to_page_id TEXT NOT NULL REFERENCES authored_pages(id),
      predicate TEXT NOT NULL CHECK (
        length(predicate) BETWEEN 1 AND 64
        AND predicate GLOB '[a-z]*'
        AND predicate NOT GLOB '*[^a-z0-9_]*'
      ),
      label TEXT CHECK (label IS NULL OR length(label) BETWEEN 1 AND 200),
      valid_from TEXT CHECK (valid_from IS NULL OR date(valid_from) IS valid_from),
      valid_to TEXT CHECK (valid_to IS NULL OR date(valid_to) IS valid_to),
      visibility TEXT NOT NULL DEFAULT 'owner' CHECK (visibility IN ('owner', 'shared')),
      provenance TEXT NOT NULL CHECK (json_valid(provenance) AND json_type(provenance) = 'object'),
      metadata TEXT NOT NULL DEFAULT '{}'
        CHECK (json_valid(metadata) AND json_type(metadata) = 'object'),
      actor_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      retired_at INTEGER,
      CHECK (from_page_id <> to_page_id),
      CHECK (valid_from IS NULL OR valid_to IS NULL OR valid_from <= valid_to),
      UNIQUE (actor_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_authored_edges_from
      ON authored_edges(from_page_id, predicate, to_page_id);
    CREATE INDEX IF NOT EXISTS idx_authored_edges_to
      ON authored_edges(to_page_id, predicate, from_page_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_authored_edges_active
      ON authored_edges(from_page_id, predicate, to_page_id, ifnull(valid_from, ''))
      WHERE retired_at IS NULL;

    -- Foreign keys are not enforced on every connection, so check endpoints here.
    CREATE TRIGGER IF NOT EXISTS authored_edges_endpoints
      BEFORE INSERT ON authored_edges
      WHEN NOT EXISTS (SELECT 1 FROM authored_pages WHERE id = NEW.from_page_id)
        OR NOT EXISTS (SELECT 1 FROM authored_pages WHERE id = NEW.to_page_id)
      BEGIN SELECT RAISE(ABORT, 'authored edge endpoint missing'); END;
    CREATE TRIGGER IF NOT EXISTS authored_edges_identity
      BEFORE UPDATE OF id, from_page_id, to_page_id, predicate, actor_id, request_id, created_at
      ON authored_edges
      BEGIN SELECT RAISE(ABORT, 'authored edge identity is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS authored_edges_retired
      BEFORE UPDATE ON authored_edges WHEN OLD.retired_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'retired authored edges are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS authored_edges_no_delete
      BEFORE DELETE ON authored_edges
      BEGIN SELECT RAISE(ABORT, 'authored edges are retired, not deleted'); END;
  `);
}

function hasColumn(db: Db, table: string, column: string): boolean {
  return db
    .prepare<[string], { name: string }>("SELECT name FROM pragma_table_info(?)")
    .all(table)
    .some((row) => row.name === column);
}

/**
 * Typed records on authored pages, and who retired an edge. Additive and
 * idempotent: every column is added only when missing, with a default that
 * keeps a page written before this migration exactly as it was — a `decision`
 * any namespace grant may see (`shared`), with no date and no metadata.
 *
 * `kind` is checked for shape here and for the known list in code, so a later
 * kind needs no table rebuild. Kind, visibility, day and metadata are fixed at
 * create: a trigger refuses any change to them.
 */
export function addAuthoredRecordColumns(db: Db): void {
  const pageColumns: Array<[string, string]> = [
    [
      "kind",
      "TEXT NOT NULL DEFAULT 'decision' CHECK (length(kind) BETWEEN 1 AND 32 AND kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z]*')",
    ],
    ["visibility", "TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('owner', 'shared'))"],
    ["occurred_on", "TEXT CHECK (occurred_on IS NULL OR date(occurred_on) IS occurred_on)"],
    [
      "metadata",
      "TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metadata) AND json_type(metadata) = 'object')",
    ],
  ];
  for (const [name, definition] of pageColumns) {
    if (!hasColumn(db, "authored_pages", name))
      db.exec(`ALTER TABLE authored_pages ADD COLUMN ${name} ${definition}`);
  }
  for (const name of ["retired_actor_id", "retired_request_id"]) {
    if (!hasColumn(db, "authored_edges", name))
      db.exec(`ALTER TABLE authored_edges ADD COLUMN ${name} TEXT`);
  }
  replaceActiveEdgeIndex(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_authored_pages_kind
      ON authored_pages(kind, occurred_on);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_authored_edges_retired_request
      ON authored_edges(retired_actor_id, retired_request_id)
      WHERE retired_request_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS authored_pages_record_immutable
      BEFORE UPDATE OF kind, visibility, occurred_on, metadata ON authored_pages
      WHEN NEW.kind IS NOT OLD.kind
        OR NEW.visibility IS NOT OLD.visibility
        OR NEW.occurred_on IS NOT OLD.occurred_on
        OR NEW.metadata IS NOT OLD.metadata
      BEGIN SELECT RAISE(ABORT, 'authored record kind, visibility, day and metadata are immutable'); END;
  `);
}

/**
 * One active edge per key and audience. A shared edge is unique by source,
 * predicate, target and start day; an owner-only edge also by who added it.
 * An agent may then add an edge the owner already keeps to themselves without
 * colliding with it, so no write reveals that the hidden edge exists. The
 * index keeps its name and leading columns, which graph reads use; it is
 * replaced once and left alone after.
 */
function replaceActiveEdgeIndex(db: Db): void {
  const current = db
    .prepare<[], { sql: string | null }>(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_authored_edges_active'",
    )
    .get();
  if (current?.sql?.includes("visibility")) return;
  db.exec(`
    DROP INDEX IF EXISTS idx_authored_edges_active;
    CREATE UNIQUE INDEX idx_authored_edges_active
      ON authored_edges(from_page_id, predicate, to_page_id, ifnull(valid_from, ''), visibility,
        CASE visibility WHEN 'owner' THEN actor_id ELSE '' END)
      WHERE retired_at IS NULL;
  `);
}
