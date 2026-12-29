// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Fixtures for recall's tests: an in-memory database with the gateway's
 * schema (typed authored records included), fictional pages and documents.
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

export function recallDb(): Db {
  const db = new Database(":memory:") as unknown as Db;
  db.pragma("foreign_keys = ON");
  runSchemaSetup(db);
  return db;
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

/**
 * Makes the store misrecord visibility: every new memory page lands `shared`
 * whatever the command asked. Only for proving recall checks what the store
 * actually recorded rather than trusting it.
 */
export function breakOwnerVisibility(db: Db): void {
  db.exec(`
    DROP TRIGGER authored_pages_record_immutable;
    CREATE TRIGGER test_leaky_visibility AFTER INSERT ON authored_pages
      WHEN NEW.namespace = 'memory'
      BEGIN UPDATE authored_pages SET visibility = 'shared' WHERE id = NEW.id; END;
  `);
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
