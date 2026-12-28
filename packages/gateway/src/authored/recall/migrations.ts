// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { KeyedMigration } from "../../data/keyed-migrations.js";
import type { Db } from "../../data/types.js";

/**
 * Permanent keys of authored recall. Append only. The tables are new and
 * isolated; they only reference `authored_pages`, so they apply in any order
 * after the authored core tables and touch no source cursor.
 */
export const AUTHORED_RECALL_MIGRATIONS: readonly KeyedMigration[] = [
  {
    key: "2026-12-29-csima-authored-recall",
    description:
      "add authored recall tables: owner-reviewed proposals, daily digest ledger, recall settings",
    invalidatesSourceCursors: false,
    up: createAuthoredRecallTables,
  },
];

/**
 * `authored_recall_proposals`: a proposed Memory page and the evidence it
 * cites, pending until the owner accepts (the page is then written through
 * the authored writer and named here) or rejects it, or until its evidence
 * changes (`stale`). A decided proposal never changes again.
 *
 * `authored_recall_digests`: one row per local day the daily digest ran, so
 * it runs once per day, and so recall knows which journal pages it wrote
 * itself and never cites them back.
 *
 * `authored_recall_settings`: the owner's opt-in to the daily digest.
 */
export function createAuthoredRecallTables(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS authored_recall_proposals (
      id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
      status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'stale')),
      origin TEXT NOT NULL CHECK (origin IN ('owner', 'daily')),
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      occurred_on TEXT CHECK (occurred_on IS NULL OR date(occurred_on) IS occurred_on),
      evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array'),
      actor_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by TEXT,
      page_id TEXT REFERENCES authored_pages(id),
      page_revision INTEGER,
      stale_reason TEXT,
      reject_reason TEXT,
      CHECK ((status = 'accepted') = (page_id IS NOT NULL)),
      UNIQUE (actor_id, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_authored_recall_proposals_status
      ON authored_recall_proposals(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_authored_recall_proposals_page
      ON authored_recall_proposals(page_id) WHERE page_id IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS authored_recall_proposals_decided
      BEFORE UPDATE ON authored_recall_proposals WHEN OLD.status IN ('accepted', 'rejected')
      BEGIN SELECT RAISE(ABORT, 'decided recall proposals are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS authored_recall_proposals_no_delete
      BEFORE DELETE ON authored_recall_proposals
      BEGIN SELECT RAISE(ABORT, 'recall proposals are kept'); END;

    CREATE TABLE IF NOT EXISTS authored_recall_digests (
      day TEXT PRIMARY KEY CHECK (date(day) IS day),
      time_zone TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('written', 'empty', 'skipped')),
      journal_page_id TEXT REFERENCES authored_pages(id),
      item_count INTEGER NOT NULL CHECK (item_count >= 0),
      sources TEXT NOT NULL CHECK (json_valid(sources) AND json_type(sources) = 'array'),
      proposal_ids TEXT NOT NULL CHECK (json_valid(proposal_ids) AND json_type(proposal_ids) = 'array'),
      created_at INTEGER NOT NULL,
      CHECK ((status = 'written') = (journal_page_id IS NOT NULL))
    ) WITHOUT ROWID;
    -- Every page read asks whether recall wrote it; this keeps that a lookup.
    CREATE INDEX IF NOT EXISTS idx_authored_recall_digests_page
      ON authored_recall_digests(journal_page_id) WHERE journal_page_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS authored_recall_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      daily INTEGER NOT NULL CHECK (daily IN (0, 1)),
      time_zone TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
      updated_at INTEGER NOT NULL
    );
  `);
}
