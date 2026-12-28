// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Fixtures for recall's tests: an in-memory database with the gateway's
 * schema, fictional pages and documents, and — until the typed-records
 * change is in the same tree — an emulation of the store side of it.
 *
 * Every name and text here is invented.
 */

import { randomUUID } from "node:crypto";

import Database from "better-sqlite3";

import { runSchemaSetup } from "../../data/schema.js";
import { applyAuthoredCommand } from "../store/commands.js";
import type { AuthoredActor, AuthoredCommand, AuthoredPage } from "../domain/types.js";
import type { Db } from "../../data/types.js";

export const OWNER: AuthoredActor = { id: "owner", owner: true, namespaces: [], write: true };

export function recallDb(options: { typedRecords?: boolean } = {}): Db {
  const db = new Database(":memory:") as unknown as Db;
  db.pragma("foreign_keys = ON");
  runSchemaSetup(db);
  if (options.typedRecords !== false) emulateTypedRecords(db);
  return db;
}

function hasColumn(db: Db, column: string): boolean {
  return db
    .prepare<[], { name: string }>("SELECT name FROM pragma_table_info('authored_pages')")
    .all()
    .some((row) => row.name === column);
}

/**
 * The typed-records change adds `kind`, `visibility`, `occurred_on` and
 * `metadata` to authored pages and has the store set them from the create
 * command. Where that change is not in the tree yet, this adds the same
 * columns and a trigger that sets them the way that store would for the
 * pages recall writes: `memory/<kind>-…` and `journal/daily-<day>` become
 * owner-only typed records. Where the change is present it does nothing.
 */
function emulateTypedRecords(db: Db): void {
  if (hasColumn(db, "visibility")) return;
  db.exec(`
    ALTER TABLE authored_pages ADD COLUMN kind TEXT NOT NULL DEFAULT 'decision';
    ALTER TABLE authored_pages ADD COLUMN visibility TEXT NOT NULL DEFAULT 'shared'
      CHECK (visibility IN ('owner', 'shared'));
    ALTER TABLE authored_pages ADD COLUMN occurred_on TEXT;
    ALTER TABLE authored_pages ADD COLUMN metadata TEXT NOT NULL DEFAULT '{}';
    CREATE TRIGGER test_emulated_typed_records AFTER INSERT ON authored_pages
      WHEN NEW.namespace IN ('memory', 'journal')
      BEGIN
        UPDATE authored_pages SET
          visibility = 'owner',
          kind = CASE
            WHEN NEW.namespace = 'journal' THEN 'journal'
            WHEN substr(NEW.slug, 1, instr(NEW.slug, '-') - 1)
              IN ('fact', 'preference', 'note', 'person', 'company', 'commitment')
              THEN substr(NEW.slug, 1, instr(NEW.slug, '-') - 1)
            ELSE 'note' END,
          occurred_on = CASE
            WHEN NEW.slug GLOB 'daily-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' THEN substr(NEW.slug, 7)
            WHEN NEW.slug GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' THEN substr(NEW.slug, 1, 10)
            END
        WHERE id = NEW.id;
      END;
  `);
}

/** Creates a page as the owner, at `at`. */
export function seedPage(
  db: Db,
  input: Partial<AuthoredCommand> & { namespace: string; slug: string },
  at = Date.UTC(2026, 11, 20, 12),
): AuthoredPage {
  return applyAuthoredCommand(
    db,
    OWNER,
    {
      op: "create",
      requestId: randomUUID(),
      title: `Fictional ${input.slug}`,
      markdown: `Fictional notes for ${input.slug}.`,
      ...input,
    },
    true,
    () => at,
  ).page;
}

export function patchPage(db: Db, page: AuthoredPage, markdown: string, at: number): AuthoredPage {
  return applyAuthoredCommand(
    db,
    OWNER,
    {
      op: "patch",
      requestId: randomUUID(),
      id: page.id,
      expectedRevision: page.revision,
      markdown,
    },
    true,
    () => at,
  ).page;
}

export function archivePage(db: Db, page: AuthoredPage, at: number): AuthoredPage {
  return applyAuthoredCommand(
    db,
    OWNER,
    { op: "archive", requestId: randomUUID(), id: page.id, expectedRevision: page.revision },
    true,
    () => at,
  ).page;
}

/** Sets a page's visibility directly: the emulation's stand-in for an owner-only create. */
export function setVisibility(db: Db, pageId: string, visibility: "owner" | "shared"): void {
  db.prepare("UPDATE authored_pages SET visibility = ? WHERE id = ?").run(visibility, pageId);
}

export interface FixtureDoc {
  id: string;
  sourceId?: string;
  title?: string;
  content?: string;
  contentHash?: string;
  /** ISO instant. */
  createdAt?: string;
}

export function insertDoc(db: Db, doc: FixtureDoc): void {
  const at = doc.createdAt ?? "2026-12-20T12:00:00.000Z";
  const sourceId = doc.sourceId ?? "fixture-notes";
  db.prepare(
    `INSERT INTO documents (id, provider_id, source_id, external_id, stream_id, title, content,
       content_hash, metadata, source_created_at, source_updated_at, ingested_at, updated_at, source_version)
     VALUES (?, ?, ?, ?, '', ?, ?, ?, '{}', ?, ?, ?, ?, 0)`,
  ).run(
    doc.id,
    sourceId,
    sourceId,
    doc.id,
    doc.title ?? `Fixture ${doc.id}`,
    doc.content ?? `Fixture content of ${doc.id}.`,
    doc.contentHash ?? `hash-${doc.id}`,
    at,
    at,
    at,
    at,
  );
}

export function removeSource(db: Db, sourceId: string): void {
  db.prepare("INSERT INTO removed_sources (id, removed_at) VALUES (?, ?)").run(sourceId, 1);
}
