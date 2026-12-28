// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import { requireCreate, requireVisible, requireWrite } from "../domain/access.js";
import { AuthoredError } from "../domain/errors.js";
import { commandDigest, validateActor, validateCommand } from "../domain/validate.js";
import { authoredEnabled } from "../flag.js";
import { readPageAt, readPageRow } from "./repository.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";
import type { Db } from "../../data/types.js";

const conflict = (detail: string): AuthoredError => new AuthoredError("AUTHORED_CONFLICT", detail);

/**
 * A further check the caller asks the writer to make inside the command's
 * transaction, once it knows the namespace the command touches. It throws to
 * refuse; nothing is written then. An agent's write uses it to check its
 * authority again at the point the write commits.
 */
export type AuthoredCommandAuthorizer = (namespace: string) => void;

interface Receipt {
  input_digest: string;
  page_id: string;
  revision: number;
}

/**
 * Applies one authored command. Everything happens in one IMMEDIATE
 * transaction: the receipt lookup, access and revision checks, the head
 * update, the immutable snapshot, the event and the receipt either all
 * commit or none do. Two connections racing on the same base serialise on
 * the write lock; the loser reads the new head and gets AUTHORED_CONFLICT.
 * `authorize`, when given, runs in the same transaction before anything is
 * written, a retry's replay included.
 */
export function applyAuthoredCommand(
  db: Db,
  actorInput: AuthoredActor,
  commandInput: AuthoredCommand,
  enabled: boolean = authoredEnabled(),
  now: () => number = Date.now,
  authorize?: AuthoredCommandAuthorizer,
): AuthoredWriteResult {
  if (!enabled) throw new AuthoredError("AUTHORED_FORBIDDEN", "the authored module is disabled");
  const actor = validateActor(actorInput);
  const command = validateCommand(commandInput);
  const digest = commandDigest(command);
  return db.transaction(() => commit(db, actor, command, digest, now(), authorize)).immediate();
}

function commit(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  digest: string,
  at: number,
  authorize: AuthoredCommandAuthorizer | undefined,
): AuthoredWriteResult {
  const receipt = db
    .prepare<[string, string], Receipt>(
      "SELECT input_digest, page_id, revision FROM authored_receipts WHERE actor_id = ? AND request_id = ?",
    )
    .get(actor.id, command.requestId);
  if (receipt) {
    if (receipt.input_digest !== digest)
      throw conflict("requestId was already used with different input");
    // A retry is answered only while the actor can still see the page.
    const head = readPageRow(db, receipt.page_id);
    if (!head) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
    requireVisible(actor, head.namespace);
    requireWrite(actor);
    authorize?.(head.namespace);
    const page = readPageAt(db, head, receipt.revision);
    if (!page) throw new AuthoredError("AUTHORED_NOT_FOUND", "revision not found");
    return { page, replayed: true };
  }

  let pageId: string;
  let revision: number;
  let title: string;
  let markdown: string;
  let archived = 0;
  let revertedFrom: number | null = null;

  if (command.op === "create") {
    requireCreate(actor, command.namespace!);
    authorize?.(command.namespace!);
    const taken = db
      .prepare<[string, string], { id: string }>(
        "SELECT id FROM authored_pages WHERE namespace = ? AND slug = ?",
      )
      .get(command.namespace!, command.slug!);
    if (taken) throw conflict("a page with that namespace and slug already exists");
    pageId = randomUUID();
    revision = 1;
    title = command.title!;
    markdown = command.markdown!;
    db.prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?)",
    ).run(pageId, command.namespace!, command.slug!, title, markdown, at, at);
  } else {
    const head = readPageRow(db, command.id!);
    if (!head) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
    requireVisible(actor, head.namespace);
    requireWrite(actor);
    authorize?.(head.namespace);
    if (command.namespace !== undefined && command.namespace !== head.namespace)
      throw new AuthoredError("AUTHORED_INVALID", "namespace is immutable");
    if (command.slug !== undefined && command.slug !== head.slug)
      throw new AuthoredError("AUTHORED_INVALID", "slug is immutable");
    if (command.expectedRevision !== head.revision)
      throw conflict(`stale revision: the page is at revision ${head.revision}`);

    pageId = head.id;
    revision = head.revision + 1;
    title = head.title;
    markdown = head.markdown;
    archived = head.archived;

    switch (command.op) {
      case "patch":
        if (head.archived === 1) throw conflict("the page is archived; restore it first");
        title = command.title ?? head.title;
        markdown = command.markdown ?? head.markdown;
        if (title === head.title && markdown === head.markdown)
          throw new AuthoredError("AUTHORED_INVALID", "patch changes nothing");
        break;
      case "archive":
        if (head.archived === 1) throw conflict("the page is already archived");
        archived = 1;
        break;
      case "restore":
        if (head.archived === 0) throw conflict("the page is not archived");
        archived = 0;
        break;
      case "revert": {
        if (head.archived === 1) throw conflict("the page is archived; restore it first");
        const target = readPageAt(db, head, command.targetRevision!);
        if (!target) throw new AuthoredError("AUTHORED_NOT_FOUND", "target revision not found");
        title = target.title;
        markdown = target.markdown;
        revertedFrom = target.revision;
        break;
      }
    }
    db.prepare(
      "UPDATE authored_pages SET title = ?, markdown = ?, revision = ?, archived = ?, updated_at = ? WHERE id = ?",
    ).run(title, markdown, revision, archived, at, pageId);
  }

  db.prepare(
    "INSERT INTO authored_revisions (page_id, revision, op, title, markdown, archived, actor_id, reason, request_id, digest, reverted_from, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    pageId,
    revision,
    command.op,
    title,
    markdown,
    archived,
    actor.id,
    command.reason ?? null,
    command.requestId,
    digest,
    revertedFrom,
    at,
  );
  const seq = Number(
    db
      .prepare(
        "INSERT INTO authored_events (page_id, revision, op, actor_id, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(pageId, revision, command.op, actor.id, at).lastInsertRowid,
  );
  db.prepare(
    "INSERT INTO authored_receipts (actor_id, request_id, input_digest, page_id, revision, change_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(actor.id, command.requestId, digest, pageId, revision, seq, at);

  const head = readPageRow(db, pageId)!;
  return { page: readPageAt(db, head, revision)!, replayed: false };
}
