// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import {
  canSee,
  canSeePage,
  requireCreate,
  requireVisiblePage,
  requireWrite,
} from "../domain/access.js";
import { AuthoredError } from "../domain/errors.js";
import {
  canonicalJson,
  commandDigest,
  validateActor,
  validateCommand,
} from "../domain/validate.js";
import { authoredEnabled } from "../flag.js";
import { readEdge, readPageAt, readPageRow, type PageRow } from "./repository.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";
import type { Db } from "../../data/types.js";

const conflict = (detail: string): AuthoredError => new AuthoredError("AUTHORED_CONFLICT", detail);
const notFound = (detail = "page not found"): AuthoredError =>
  new AuthoredError("AUTHORED_NOT_FOUND", detail);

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
 * written, a retry's replay included; for a link or unlink it runs for the
 * target page's namespace as well as the source's.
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
  if (receipt) return replay(db, actor, command, digest, receipt, authorize);

  let pageId: string;
  let revision: number;
  let title: string;
  let markdown: string;
  let archived = 0;
  let revertedFrom: number | null = null;
  let edgeId: string | undefined;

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
    const kind = command.kind ?? "decision";
    // A decision keeps the legacy default any namespace grant may read; every
    // other kind is the owner's alone unless shared explicitly.
    const visibility = command.visibility ?? (kind === "decision" ? "shared" : "owner");
    db.prepare(
      "INSERT INTO authored_pages (id, namespace, slug, title, markdown, revision, archived, created_at, updated_at, kind, visibility, occurred_on, metadata) VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?)",
    ).run(
      pageId,
      command.namespace!,
      command.slug!,
      title,
      markdown,
      at,
      at,
      kind,
      visibility,
      command.occurredOn ?? null,
      canonicalJson(command.metadata ?? {}),
    );
  } else {
    const head = readPageRow(db, command.id!);
    if (!head) throw notFound();
    requireVisiblePage(actor, head);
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
        if (!target) throw notFound("target revision not found");
        title = target.title;
        markdown = target.markdown;
        revertedFrom = target.revision;
        break;
      }
      case "link":
        edgeId = link(db, actor, command, head, revision, at, authorize);
        break;
      case "unlink":
        edgeId = unlink(db, actor, command, head, at, authorize);
        break;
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
  const result: AuthoredWriteResult = { page: readPageAt(db, head, revision)!, replayed: false };
  if (edgeId !== undefined) result.edge = readEdge(db, edgeId, actor.owner)!;
  return result;
}

/**
 * A retry of a request this actor already made with the same input: the
 * original result, provided the actor may still see and write what it
 * touched. An agent's create of a page only the owner may read still
 * replays, as the receipt of its own write; nothing else on such a page does.
 */
function replay(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  digest: string,
  receipt: Receipt,
  authorize: AuthoredCommandAuthorizer | undefined,
): AuthoredWriteResult {
  if (receipt.input_digest !== digest)
    throw conflict("requestId was already used with different input");
  const head = readPageRow(db, receipt.page_id);
  if (!head) throw notFound();
  if (!canSeePage(actor, head)) {
    const ownCreate =
      command.op === "create" && receipt.revision === 1 && canSee(actor, head.namespace);
    if (!ownCreate) throw notFound();
  }
  requireWrite(actor);
  authorize?.(head.namespace);
  const page = readPageAt(db, head, receipt.revision);
  if (!page) throw notFound("revision not found");
  const result: AuthoredWriteResult = { page, replayed: true };
  if (command.op === "link" || command.op === "unlink") {
    const column = command.op === "link" ? "" : "retired_";
    const row = db
      .prepare<[string, string], { id: string; to_page_id: string }>(
        `SELECT id, to_page_id FROM authored_edges WHERE ${column}actor_id = ? AND ${column}request_id = ?`,
      )
      .get(actor.id, command.requestId);
    if (!row) throw notFound("edge not found");
    const target = readPageRow(db, row.to_page_id);
    if (!target || !canSeePage(actor, target)) throw notFound();
    authorize?.(target.namespace);
    result.edge = readEdge(db, row.id, actor.owner)!;
  }
  return result;
}

/** The target of a link or unlink, as the actor may see it, re-authorized under the lock. */
function edgeTarget(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  authorize: AuthoredCommandAuthorizer | undefined,
): PageRow {
  const target = readPageRow(db, command.toId!);
  if (!target || !canSeePage(actor, target)) throw notFound("target page not found");
  authorize?.(target.namespace);
  return target;
}

/** One active edge key: source, target, predicate and start day. */
const ACTIVE_EDGE =
  "from_page_id = ? AND to_page_id = ? AND predicate = ? AND ifnull(valid_from, '') = ? AND retired_at IS NULL";

/** Adds the edge `head → toId`; the source page takes the new revision. */
function link(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  head: PageRow,
  revision: number,
  at: number,
  authorize: AuthoredCommandAuthorizer | undefined,
): string {
  if (head.archived === 1) throw conflict("the page is archived; restore it first");
  const target = edgeTarget(db, actor, command, authorize);
  if (target.archived === 1) throw conflict("the target page is archived; restore it first");
  // An agent collides only with edges it may know of: shared ones and its own.
  // The owner sees every edge, so any active one with that key is a duplicate.
  const existing = db
    .prepare<[string, string, string, string, number, string], { id: string }>(
      `SELECT id FROM authored_edges WHERE ${ACTIVE_EDGE} AND (? = 1 OR visibility = 'shared' OR actor_id = ?)`,
    )
    .get(
      head.id,
      target.id,
      command.predicate!,
      command.validFrom ?? "",
      actor.owner ? 1 : 0,
      actor.id,
    );
  if (existing) throw conflict("that edge already exists");
  const id = randomUUID();
  const provenance: Record<string, unknown> = {
    op: "link",
    actorId: actor.id,
    requestId: command.requestId,
    sourceRevision: revision,
  };
  if (command.reason !== undefined) provenance.reason = command.reason;
  db.prepare(
    "INSERT INTO authored_edges (id, from_page_id, to_page_id, predicate, label, valid_from, valid_to, visibility, provenance, actor_id, request_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    head.id,
    target.id,
    command.predicate!,
    command.label ?? null,
    command.validFrom ?? null,
    command.validTo ?? null,
    command.visibility ?? "owner",
    canonicalJson(provenance),
    actor.id,
    command.requestId,
    at,
    at,
  );
  return id;
}

/**
 * Retires the active edge `head → toId` with that predicate and start day.
 * The row stays, frozen, with who retired it. An agent retires the shared
 * edge; one it may not see is not found, as if absent. The owner retires the
 * oldest active edge with that key: an agent may have added a duplicate it
 * could not know of, which a second unlink retires.
 */
function unlink(
  db: Db,
  actor: AuthoredActor,
  command: AuthoredCommand,
  head: PageRow,
  at: number,
  authorize: AuthoredCommandAuthorizer | undefined,
): string {
  if (head.archived === 1) throw conflict("the page is archived; restore it first");
  const target = edgeTarget(db, actor, command, authorize);
  const edge = db
    .prepare<[string, string, string, string, number], { id: string }>(
      `SELECT id FROM authored_edges WHERE ${ACTIVE_EDGE} AND (? = 1 OR visibility = 'shared') ORDER BY created_at, id LIMIT 1`,
    )
    .get(head.id, target.id, command.predicate!, command.validFrom ?? "", actor.owner ? 1 : 0);
  if (!edge) throw notFound("edge not found");
  db.prepare(
    "UPDATE authored_edges SET retired_at = ?, updated_at = ?, retired_actor_id = ?, retired_request_id = ? WHERE id = ?",
  ).run(at, at, actor.id, command.requestId, edge.id);
  return edge.id;
}
