// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { canSee, canSeePage, requireVisiblePage } from "../domain/access.js";
import { AuthoredError } from "../domain/errors.js";
import { listCursor, parseListCursor, validateActor, validateQuery } from "../domain/validate.js";
import {
  AUTHORED_LIMITS,
  type AuthoredActor,
  type AuthoredEdge,
  type AuthoredKind,
  type AuthoredOp,
  type AuthoredPage,
  type AuthoredQuery,
  type AuthoredReadResult,
  type AuthoredRevision,
  type AuthoredVisibility,
} from "../domain/types.js";
import { authoredEnabled } from "../flag.js";
import type { Db } from "../../data/types.js";

export interface PageRow {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: number;
  created_at: number;
  updated_at: number;
  kind: AuthoredKind;
  visibility: AuthoredVisibility;
  occurred_on: string | null;
  metadata: string;
}

interface RevisionRow {
  title: string;
  markdown: string;
  archived: number;
  created_at: number;
}

const PAGE_COLUMNS =
  "id, namespace, slug, title, markdown, revision, archived, created_at, updated_at, kind, visibility, occurred_on, metadata";

export function toPage(row: PageRow): AuthoredPage {
  const page: AuthoredPage = {
    id: row.id,
    namespace: row.namespace,
    slug: row.slug,
    title: row.title,
    markdown: row.markdown,
    revision: row.revision,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    kind: row.kind,
    visibility: row.visibility,
    metadata: parseObject(row.metadata),
  };
  if (row.occurred_on !== null) page.occurredOn = row.occurred_on;
  return page;
}

function parseObject(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readPageRow(db: Db, id: string): PageRow | undefined {
  return db
    .prepare<[string], PageRow>(`SELECT ${PAGE_COLUMNS} FROM authored_pages WHERE id = ?`)
    .get(id);
}

/** The page as it stood at `revision`, or undefined when there is no such revision. */
export function readPageAt(db: Db, head: PageRow, revision: number): AuthoredPage | undefined {
  const rev = db
    .prepare<[string, number], RevisionRow>(
      "SELECT title, markdown, archived, created_at FROM authored_revisions WHERE page_id = ? AND revision = ?",
    )
    .get(head.id, revision);
  if (!rev) return undefined;
  return toPage({
    ...head,
    title: rev.title,
    markdown: rev.markdown,
    archived: rev.archived,
    revision,
    updated_at: rev.created_at,
  });
}

/**
 * Reads authored pages for `actor`. Access is filtered in SQL scope before
 * anything is returned: an unauthorized page is indistinguishable from a
 * missing one, and a list never includes a namespace the actor lacks.
 */
export function readAuthored(
  db: Db,
  actorInput: AuthoredActor,
  queryInput: AuthoredQuery,
  enabled: boolean = authoredEnabled(),
): AuthoredReadResult {
  if (!enabled) throw new AuthoredError("AUTHORED_FORBIDDEN", "the authored module is disabled");
  const actor = validateActor(actorInput);
  const query = validateQuery(queryInput);

  if (query.op === "list") {
    let namespaces: string[] | undefined;
    if (query.namespace !== undefined) {
      if (!canSee(actor, query.namespace))
        throw new AuthoredError("AUTHORED_FORBIDDEN", "the actor has no access to that namespace");
      namespaces = [query.namespace];
    } else if (!actor.owner) {
      namespaces = [...new Set(actor.namespaces)];
    }
    if (namespaces && namespaces.length === 0) return { pages: [] };
    const clauses: string[] = [];
    const params: string[] = [];
    if (namespaces) {
      clauses.push(`namespace IN (${namespaces.map(() => "?").join(",")})`);
      params.push(...namespaces);
    }
    // An owner-only page is not there for anyone else, in SQL, before the limit.
    if (!actor.owner) clauses.push("visibility = 'shared'");
    if (query.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(query.kind);
    }
    if (query.occurredOn !== undefined) {
      clauses.push("occurred_on = ?");
      params.push(query.occurredOn);
    }
    // Keyset paging is the owner's: (namespace, slug) is unique, so the order
    // is total and a cursor never repeats or skips a page.
    if (query.after !== undefined) {
      if (!actor.owner)
        throw new AuthoredError("AUTHORED_FORBIDDEN", "only the owner pages a list");
      const after = parseListCursor(query.after);
      clauses.push("(namespace > ? OR (namespace = ? AND slug > ?))");
      params.push(after.namespace, after.namespace, after.slug);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const max = AUTHORED_LIMITS.resultMax;
    const rows = db
      .prepare<string[], PageRow>(
        `SELECT ${PAGE_COLUMNS} FROM authored_pages ${where} ORDER BY namespace, slug LIMIT ${actor.owner ? max + 1 : max}`,
      )
      .all(...params);
    const pages = rows.slice(0, max).map(toPage);
    if (rows.length > max) return { pages, nextCursor: listCursor(pages[max - 1]!) };
    return { pages };
  }

  const head = readPageRow(db, query.id!);
  if (!head) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
  requireVisiblePage(actor, head);
  if (query.op === "get") return { page: toPage(head) };
  if (query.op === "graph") return { edges: readGraph(db, actor, head, query.asOf) };

  const revisions = db
    .prepare<
      [string, number],
      { revision: number; actor_id: string; reason: string | null; op: AuthoredOp }
    >(
      "SELECT revision, actor_id, reason, op FROM authored_revisions WHERE page_id = ? ORDER BY revision DESC LIMIT ?",
    )
    .all(head.id, AUTHORED_LIMITS.resultMax);
  const pages: AuthoredRevision[] = [];
  for (const { revision, actor_id, reason, op } of revisions) {
    const page = readPageAt(db, head, revision);
    if (!page) continue;
    // Who wrote a revision, how and why is the owner's to see; agents get the snapshot.
    pages.push(actor.owner ? withAuthorship(page, actor_id, reason, op) : page);
  }
  return { pages };
}

function withAuthorship(
  page: AuthoredPage,
  actorId: string,
  reason: string | null,
  op: AuthoredOp,
): AuthoredRevision {
  return reason === null ? { ...page, actorId, op } : { ...page, actorId, reason, op };
}

interface EdgeRow {
  id: string;
  from_page_id: string;
  to_page_id: string;
  predicate: string;
  label: string | null;
  valid_from: string | null;
  valid_to: string | null;
  visibility: AuthoredVisibility;
  provenance: string;
  actor_id: string;
  created_at: number;
  updated_at: number;
  retired_at: number | null;
}

interface GraphRow extends EdgeRow {
  peer_id: string;
  peer_namespace: string;
  peer_slug: string;
  peer_title: string;
  peer_kind: AuthoredKind;
  peer_visibility: AuthoredVisibility;
  peer_archived: number;
}

const EDGE_COLUMNS =
  "e.id, e.from_page_id, e.to_page_id, e.predicate, e.label, e.valid_from, e.valid_to, e.visibility, e.provenance, e.actor_id, e.created_at, e.updated_at, e.retired_at";
const PEER_COLUMNS =
  "p.id AS peer_id, p.namespace AS peer_namespace, p.slug AS peer_slug, p.title AS peer_title, p.kind AS peer_kind, p.visibility AS peer_visibility, p.archived AS peer_archived";

/**
 * The active edges touching `head`, both directions, as `actor` may see them.
 * An archived page has no edges while it is archived, and an edge to one is
 * left out. Anyone but the owner sees an edge only when it is `shared` and
 * both of its pages are pages they may see; everything else is left out
 * without a trace. `asOf` keeps the edges whose inclusive validity contains it.
 */
function readGraph(
  db: Db,
  actor: AuthoredActor,
  head: PageRow,
  asOf: string | undefined,
): AuthoredEdge[] {
  if (head.archived === 1) return [];
  const validity =
    asOf === undefined
      ? ""
      : "AND (e.valid_from IS NULL OR e.valid_from <= @asOf) AND (e.valid_to IS NULL OR e.valid_to >= @asOf)";
  const shared = actor.owner ? "" : "AND e.visibility = 'shared'";
  const rows = db
    .prepare<{ id: string; asOf: string | null }, GraphRow & { direction: "out" | "in" }>(
      `SELECT * FROM (
         SELECT 'out' AS direction, ${EDGE_COLUMNS}, ${PEER_COLUMNS}
           FROM authored_edges e JOIN authored_pages p ON p.id = e.to_page_id
          WHERE e.from_page_id = @id AND e.retired_at IS NULL AND p.archived = 0 ${shared} ${validity}
         UNION ALL
         SELECT 'in' AS direction, ${EDGE_COLUMNS}, ${PEER_COLUMNS}
           FROM authored_edges e JOIN authored_pages p ON p.id = e.from_page_id
          WHERE e.to_page_id = @id AND e.retired_at IS NULL AND p.archived = 0 ${shared} ${validity}
       )
       ORDER BY direction DESC, predicate, peer_title, id`,
    )
    .all({ id: head.id, asOf: asOf ?? null });
  const edges: AuthoredEdge[] = [];
  for (const row of rows) {
    const peer = { namespace: row.peer_namespace, visibility: row.peer_visibility };
    if (!canSeePage(actor, peer)) continue;
    edges.push(toEdge(row, row.direction, actor.owner));
    if (edges.length >= AUTHORED_LIMITS.resultMax) break;
  }
  return edges;
}

/** One edge as a reader sees it; who made it and how only for the owner. */
function toEdge(
  row: EdgeRow & {
    peer_id: string;
    peer_namespace: string;
    peer_slug: string;
    peer_title: string;
    peer_kind: AuthoredKind;
    peer_visibility: AuthoredVisibility;
  },
  direction: "out" | "in",
  owner: boolean,
): AuthoredEdge {
  const edge: AuthoredEdge = {
    id: row.id,
    fromId: row.from_page_id,
    toId: row.to_page_id,
    predicate: row.predicate,
    label: row.label ?? row.predicate,
    visibility: row.visibility,
    direction,
    peer: {
      id: row.peer_id,
      namespace: row.peer_namespace,
      slug: row.peer_slug,
      title: row.peer_title,
      kind: row.peer_kind,
      visibility: row.peer_visibility,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.valid_from !== null) edge.validFrom = row.valid_from;
  if (row.valid_to !== null) edge.validTo = row.valid_to;
  if (owner) {
    edge.actorId = row.actor_id;
    edge.provenance = parseObject(row.provenance);
  }
  return edge;
}

/** One edge by id, retired or not, seen from its source, for a write result. */
export function readEdge(db: Db, edgeId: string, owner: boolean): AuthoredEdge | undefined {
  const row = db
    .prepare<[string], GraphRow>(
      `SELECT ${EDGE_COLUMNS}, ${PEER_COLUMNS}
         FROM authored_edges e JOIN authored_pages p ON p.id = e.to_page_id
        WHERE e.id = ?`,
    )
    .get(edgeId);
  if (!row) return undefined;
  const edge = toEdge(row, "out", owner);
  return row.retired_at === null ? edge : { ...edge, retiredAt: row.retired_at };
}
