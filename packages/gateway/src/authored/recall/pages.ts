// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Recall's reads of authored pages: scoped candidate search, the evidence an
 * authored ref names now, and the pages recall wrote itself.
 *
 * Pages are typed records (`kind`, `occurred_on`, `visibility`, `metadata`;
 * see docs/authored-records.md). The access rule is the authored one: a
 * non-owner sees only `shared` pages in namespaces it holds.
 */

import { RECALL_LIMITS, RECALL_NAMESPACES } from "./types.js";
import type { RecallEvidence, RecallEvidenceRef, RecallHit, RecallScope } from "./types.js";
import type { Db } from "../../data/types.js";

/** Who reads: the owner sees every page; anyone else only shared pages in its namespaces. */
export interface RecallViewer {
  owner: boolean;
  namespaces: readonly string[];
}

export const OWNER_VIEWER: RecallViewer = Object.freeze({ owner: true, namespaces: [] });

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
  kind: string;
  occurred_on: string | null;
  visibility: string;
  origin: string | null;
}

const SELECT_COLUMNS = [
  "p.id, p.namespace, p.slug, p.title, p.markdown, p.revision, p.archived, p.created_at, p.updated_at",
  "p.kind, p.occurred_on, p.visibility",
  "CASE WHEN json_valid(p.metadata) THEN json_extract(p.metadata, '$.origin') END AS origin",
].join(", ");

/** The access filter for a viewer, as SQL over `authored_pages p`. */
function viewerFilter(viewer: RecallViewer): { sql: string; params: string[] } | null {
  if (viewer.owner) return { sql: "1", params: [] };
  const namespaces = [...new Set(viewer.namespaces)];
  if (namespaces.length === 0) return null;
  return {
    sql: `p.visibility = 'shared' AND p.namespace IN (${namespaces.map(() => "?").join(",")})`,
    params: namespaces,
  };
}

/** A daily recap recall wrote: it restates sources that may since have been withdrawn. */
const RECAP_SQL = `(
  EXISTS (SELECT 1 FROM authored_recall_digests d WHERE d.journal_page_id = p.id)
  OR json_extract(p.metadata, '$.origin') IS 'recall-daily'
)`;

const RECALL_WRITTEN_SQL = `(
  EXISTS (SELECT 1 FROM authored_recall_digests d WHERE d.journal_page_id = p.id)
  OR EXISTS (SELECT 1 FROM authored_recall_proposals r WHERE r.page_id = p.id)
)`;

function recallWritten(row: PageRow, written: boolean): boolean {
  return written || (typeof row.origin === "string" && row.origin.startsWith("recall-"));
}

function isJournal(row: Pick<PageRow, "namespace" | "kind">): boolean {
  return row.namespace === RECALL_NAMESPACES.journal || row.kind === "journal";
}

/** Lowercased query terms: letters and digits, at least two characters, at most `termsMax`. */
export function queryTerms(text: string): string[] {
  const terms = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(terms.filter((term) => term.length >= 2))].slice(0, RECALL_LIMITS.termsMax);
}

function likeEscape(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export interface AuthoredSearchOptions {
  terms: readonly string[];
  scopes: ReadonlySet<RecallScope>;
  kind?: string;
  from?: string;
  to?: string;
  limit: number;
}

/**
 * Active pages the viewer may read that match at least one term, best first.
 * Archived pages are forgotten and never returned. Recall's daily recaps are
 * not searched: each restates the day's sources, and one of those may since
 * have been withdrawn; the sources themselves are searched instead.
 */
export function searchAuthoredPages(
  db: Db,
  viewer: RecallViewer,
  options: AuthoredSearchOptions,
): RecallHit[] {
  const wantMemory = options.scopes.has("memory");
  const wantJournal = options.scopes.has("journal");
  if (options.terms.length === 0 || (!wantMemory && !wantJournal)) return [];
  const access = viewerFilter(viewer);
  if (!access) return [];
  const like = (column: string) => `${column} LIKE ? ESCAPE '\\'`;
  const match = options.terms
    .map(() => `(${like("p.title")} OR ${like("p.markdown")})`)
    .join(" OR ");
  const params: (string | number)[] = [...access.params];
  for (const term of options.terms) params.push(likeEscape(term), likeEscape(term));
  // Scope, kind and dates narrow in SQL, before the candidate cap, so a
  // narrow query reaches pages older than the newest few hundred matches.
  let filterSql = "";
  if (wantMemory !== wantJournal) {
    filterSql += ` AND ${wantJournal ? "" : "NOT "}(p.namespace = ? OR p.kind = 'journal')`;
    params.push(RECALL_NAMESPACES.journal);
  }
  if (options.kind !== undefined) {
    filterSql += " AND p.kind = ?";
    params.push(options.kind);
  }
  // The day a page is about: its own, or the UTC day it was made.
  const day = "COALESCE(p.occurred_on, date(p.created_at / 1000, 'unixepoch'))";
  if (options.from !== undefined) {
    filterSql += ` AND ${day} >= ?`;
    params.push(options.from);
  }
  if (options.to !== undefined) {
    filterSql += ` AND ${day} <= ?`;
    params.push(options.to);
  }
  // The cap keeps the best candidates, not just the newest: the most terms in
  // the title, a title that is the query itself, the most terms anywhere,
  // then the newest.
  const phrase = options.terms.join(" ");
  const inTitle = options.terms.map(() => `(${like("p.title")})`).join(" + ");
  const anywhere = options.terms
    .map(() => `(${like("p.title")} OR ${like("p.markdown")})`)
    .join(" + ");
  for (const term of options.terms) params.push(likeEscape(term));
  params.push(phrase);
  for (const term of options.terms) params.push(likeEscape(term), likeEscape(term));
  params.push(RECALL_LIMITS.authoredCandidatesMax);
  const rows = db
    .prepare<(string | number)[], PageRow & { written: number }>(
      `SELECT ${SELECT_COLUMNS}, ${RECALL_WRITTEN_SQL} AS written
         FROM authored_pages p
        WHERE p.archived = 0 AND ${access.sql} AND (${match})${filterSql}
          AND NOT ${RECAP_SQL}
        ORDER BY (${inTitle}) DESC, (lower(trim(p.title)) = ?) DESC, (${anywhere}) DESC,
                 p.updated_at DESC, p.id
        LIMIT ?`,
    )
    .all(...params);

  const hits: RecallHit[] = [];
  const exact = new Set<string>();
  for (const row of rows) {
    const journal = isJournal(row);
    // SQL has already narrowed scope and dates; these restate it.
    if (journal ? !wantJournal : !wantMemory) continue;
    const day = row.occurred_on ?? new Date(row.created_at).toISOString().slice(0, 10);
    if (options.from !== undefined && day < options.from) continue;
    if (options.to !== undefined && day > options.to) continue;
    if (queryTerms(row.title).join(" ") === phrase) exact.add(row.id);
    const score = termScore(row.title, row.markdown, options.terms);
    if (score <= 0) continue;
    const hit: RecallHit = {
      ref: { source: "authored", pageId: row.id, revision: row.revision },
      scope: journal ? "journal" : "memory",
      title: row.title,
      snippet: snippet(row.markdown, options.terms),
      score,
      updatedAt: row.updated_at,
      namespace: row.namespace,
      slug: row.slug,
      kind: row.kind,
      revision: row.revision,
      // Recall's own pages are found but never cited back.
      citable: !recallWritten(row, row.written === 1),
    };
    if (row.occurred_on) hit.occurredOn = row.occurred_on;
    hits.push(hit);
  }
  // A page titled exactly as asked comes first, however old.
  const isExact = (hit: RecallHit) => (exact.has((hit.ref as { pageId: string }).pageId) ? 1 : 0);
  hits.sort(
    (a, b) =>
      isExact(b) - isExact(a) ||
      b.score - a.score ||
      b.updatedAt - a.updatedAt ||
      cmp(refKey(a), refKey(b)),
  );
  return hits.slice(0, options.limit);
}

export function refKey(hit: Pick<RecallHit, "ref">): string {
  return hit.ref.source === "authored"
    ? `authored:${hit.ref.pageId}`
    : `document:${hit.ref.documentId}`;
}

function cmp(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Title matches weigh most; every term matched earns a bonus. Deterministic. */
export function termScore(title: string, body: string, terms: readonly string[]): number {
  const t = title.toLowerCase();
  const b = body.toLowerCase();
  let score = 0;
  let matched = 0;
  for (const term of terms) {
    const inTitle = t.includes(term);
    const count = occurrences(b, term, 5);
    if (inTitle || count > 0) matched++;
    score += (inTitle ? 3 : 0) + (count > 0 ? 1 + 0.2 * (count - 1) : 0);
  }
  if (matched === 0) return 0;
  if (matched === terms.length && terms.length > 1) score *= 1.5;
  return Math.round(score * 1000) / 1000;
}

function occurrences(haystack: string, needle: string, max: number): number {
  let count = 0;
  for (
    let at = haystack.indexOf(needle);
    at !== -1 && count < max;
    at = haystack.indexOf(needle, at + needle.length)
  ) {
    count++;
  }
  return count;
}

/** A plain-text window around the first matched term, at most `snippetMax` characters. */
export function snippet(text: string, terms: readonly string[]): string {
  const plain = text.replace(/\s+/g, " ").trim();
  const lower = plain.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  const max = RECALL_LIMITS.snippetMax;
  if (plain.length <= max) return plain;
  const start = Math.max(0, Math.min(at === -1 ? 0 : at - 80, plain.length - max));
  const window = plain.slice(start, start + max - 2);
  return `${start > 0 ? "…" : ""}${window}${start + max - 2 < plain.length ? "…" : ""}`;
}

/** The ids of pages recall wrote: daily journals and accepted proposals. */
export function isRecallWrittenPage(db: Db, pageId: string): boolean {
  const row = db
    .prepare<[string], PageRow & { written: number }>(
      `SELECT ${SELECT_COLUMNS}, ${RECALL_WRITTEN_SQL} AS written FROM authored_pages p WHERE p.id = ?`,
    )
    .get(pageId);
  return !!row && recallWritten(row, row.written === 1);
}

/**
 * What an authored ref names now, for `viewer`. A page the viewer may not
 * read, an archived page, and a page recall wrote itself are all withdrawn,
 * indistinguishably; a newer revision is changed.
 */
export function authoredEvidence(
  db: Db,
  ref: Extract<RecallEvidenceRef, { source: "authored" }>,
  viewer: RecallViewer,
): RecallEvidence {
  const access = viewerFilter(viewer);
  const row = access
    ? db
        .prepare<string[], PageRow & { written: number }>(
          `SELECT ${SELECT_COLUMNS}, ${RECALL_WRITTEN_SQL} AS written
             FROM authored_pages p WHERE p.id = ? AND ${access.sql}`,
        )
        .get(ref.pageId, ...access.params)
    : undefined;
  const base = { source: "authored" as const, pageId: ref.pageId, revision: ref.revision };
  if (!row || row.archived === 1 || recallWritten(row, row.written === 1)) {
    return { ...base, status: "withdrawn" };
  }
  return {
    ...base,
    status: row.revision === ref.revision ? "current" : "changed",
    title: row.title,
    namespace: row.namespace,
  };
}

/** One authored source row of a day: a page changed or dated in the window. */
export interface DayPageRow {
  id: string;
  namespace: string;
  title: string;
  markdown: string;
  revision: number;
  kind: string;
  journal: boolean;
  at: number;
}

/**
 * The owner's active pages changed in `[startMs, endMs)` or dated `day`,
 * except the pages recall wrote. Bounded; oldest first.
 */
export function pagesOfDay(db: Db, day: string, startMs: number, endMs: number): DayPageRow[] {
  const params: (string | number)[] = [startMs, endMs, day, RECALL_LIMITS.dayPagesMax];
  const rows = db
    .prepare<(string | number)[], PageRow>(
      `SELECT ${SELECT_COLUMNS} FROM authored_pages p
        WHERE p.archived = 0 AND ((p.updated_at >= ? AND p.updated_at < ?) OR p.occurred_on = ?)
          AND NOT ${RECALL_WRITTEN_SQL}
        ORDER BY p.updated_at, p.id
        LIMIT ?`,
    )
    .all(...params);
  return rows
    .filter((row) => !recallWritten(row, false))
    .map((row) => ({
      id: row.id,
      namespace: row.namespace,
      title: row.title,
      markdown: row.markdown,
      revision: row.revision,
      kind: row.kind,
      journal: isJournal(row),
      at: Math.min(Math.max(row.updated_at, startMs), endMs - 1),
    }));
}

/** True only when the page exists and no one but the owner may read it. */
export function pageIsOwnerOnly(db: Db, pageId: string): boolean {
  const row = db
    .prepare<[string], { visibility: string | null }>(
      "SELECT visibility FROM authored_pages WHERE id = ?",
    )
    .get(pageId);
  return row?.visibility === "owner";
}

/** An active typed memory the owner already holds, as the digest reads it to avoid re-suggesting it. */
export interface KnownMemoryRow {
  id: string;
  revision: number;
  title: string;
  markdown: string;
  kind: string;
  at: number;
}

const KNOWN_MEMORY_KINDS = ["fact", "preference", "commitment"] as const;

/** The owner's newest active fact, preference and commitment pages. Bounded. */
export function knownMemory(db: Db, limit: number): KnownMemoryRow[] {
  return db
    .prepare<
      [...string[], number],
      {
        id: string;
        revision: number;
        title: string;
        markdown: string;
        kind: string;
        updated_at: number;
      }
    >(
      `SELECT id, revision, title, markdown, kind, updated_at FROM authored_pages
        WHERE archived = 0 AND kind IN (${KNOWN_MEMORY_KINDS.map(() => "?").join(",")})
        ORDER BY updated_at DESC, id
        LIMIT ?`,
    )
    .all(...KNOWN_MEMORY_KINDS, limit)
    .map((row) => ({
      id: row.id,
      revision: row.revision,
      title: row.title,
      markdown: row.markdown,
      kind: row.kind,
      at: row.updated_at,
    }));
}
