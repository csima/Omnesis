// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { requireVisible, canSee } from "../domain/access.js";
import { AuthoredError } from "../domain/errors.js";
import { validateActor, validateQuery } from "../domain/validate.js";
import {
  AUTHORED_LIMITS,
  type AuthoredActor,
  type AuthoredPage,
  type AuthoredQuery,
  type AuthoredReadResult,
  type AuthoredRevision,
} from "../domain/types.js";
import { authoredEnabled } from "../flag.js";
import type { Db } from "../../data/types.js";

interface PageRow {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: number;
  created_at: number;
  updated_at: number;
}

interface RevisionRow {
  title: string;
  markdown: string;
  archived: number;
  created_at: number;
}

const PAGE_COLUMNS =
  "id, namespace, slug, title, markdown, revision, archived, created_at, updated_at";

export function toPage(row: PageRow): AuthoredPage {
  return {
    id: row.id,
    namespace: row.namespace,
    slug: row.slug,
    title: row.title,
    markdown: row.markdown,
    revision: row.revision,
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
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
    const where = namespaces ? `WHERE namespace IN (${namespaces.map(() => "?").join(",")})` : "";
    const rows = db
      .prepare<string[], PageRow>(
        `SELECT ${PAGE_COLUMNS} FROM authored_pages ${where} ORDER BY namespace, slug LIMIT ${AUTHORED_LIMITS.resultMax}`,
      )
      .all(...(namespaces ?? []));
    return { pages: rows.map(toPage) };
  }

  const head = readPageRow(db, query.id!);
  if (!head) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
  requireVisible(actor, head.namespace);
  if (query.op === "get") return { page: toPage(head) };

  const revisions = db
    .prepare<[string, number], { revision: number; actor_id: string; reason: string | null }>(
      "SELECT revision, actor_id, reason FROM authored_revisions WHERE page_id = ? ORDER BY revision DESC LIMIT ?",
    )
    .all(head.id, AUTHORED_LIMITS.resultMax);
  const pages: AuthoredRevision[] = [];
  for (const { revision, actor_id, reason } of revisions) {
    const page = readPageAt(db, head, revision);
    if (!page) continue;
    // Who wrote a revision and why is the owner's to see; agents get the snapshot.
    pages.push(actor.owner ? withAuthorship(page, actor_id, reason) : page);
  }
  return { pages };
}

function withAuthorship(
  page: AuthoredPage,
  actorId: string,
  reason: string | null,
): AuthoredRevision {
  return reason === null ? { ...page, actorId } : { ...page, actorId, reason };
}
