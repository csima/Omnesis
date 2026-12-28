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
