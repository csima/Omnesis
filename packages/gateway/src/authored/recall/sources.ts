// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Recall's reads of the Omnesis corpus: the owner's documents, never an
 * agent's. Every row passes the same readability fence `GET /documents/:id`
 * uses, and Omnesis's own generated documents (knowledge pages, open loops,
 * chat transcripts) are excluded outright, so recall never cites machine
 * output back as evidence.
 */

import {
  cognitionAuthoredSqlExclusion,
  isCognitionAuthoredDocument,
} from "../../brain/cognition-authored.js";
import { knowledgeDocumentsReadable } from "../../brain/knowledge/retrieval-fence.js";
import { RECALL_LIMITS } from "./types.js";
import { snippet } from "./pages.js";
import type { RecallEvidence, RecallEvidenceRef, RecallHit } from "./types.js";
import type { Db } from "../../data/types.js";

/** A corpus search hit before recall hydrates and fences it. */
export interface RecallDocumentCandidate {
  documentId: string;
  /** The matched passage, when the search had one. */
  text?: string;
}

/**
 * The owner's corpus search. Production binds the gateway's search pipeline;
 * absent, the sources scope reports `unavailable`.
 */
export interface RecallDocumentSearch {
  search(text: string, limit: number, signal?: AbortSignal): Promise<RecallDocumentCandidate[]>;
}

interface DocumentRow {
  id: string;
  source_id: string;
  title: string;
  content: string;
  content_hash: string;
  source_created_at: string;
  source_updated_at: string;
}

const DOCUMENT_COLUMNS =
  "id, source_id, title, content, content_hash, source_created_at, source_updated_at";

function readDocument(db: Db, id: string): DocumentRow | undefined {
  return db
    .prepare<[string], DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE id = ?`)
    .get(id);
}

function epoch(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** The rows the owner may read and recall may cite, in order. */
function citable<T extends DocumentRow>(db: Db, rows: T[]): T[] {
  const eligible = rows.filter((row) => !isCognitionAuthoredDocument(row.source_id));
  const readable = knowledgeDocumentsReadable(
    db,
    eligible.map((row) => ({ documentId: row.id, sourceId: row.source_id })),
  );
  return eligible.filter((_, index) => readable[index]);
}

/** Hydrates corpus candidates into hits, dropping any the owner may not read or recall may not cite. */
export function documentHits(
  db: Db,
  candidates: readonly RecallDocumentCandidate[],
  terms: readonly string[],
): RecallHit[] {
  const seen = new Set<string>();
  const rows: Array<{ row: DocumentRow; text: string | undefined }> = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.documentId)) continue;
    seen.add(candidate.documentId);
    const row = readDocument(db, candidate.documentId);
    if (row) rows.push({ row, text: candidate.text });
  }
  const allowed = new Set(
    citable(
      db,
      rows.map((r) => r.row),
    ).map((row) => row.id),
  );
  return rows
    .filter(({ row }) => allowed.has(row.id))
    .map(({ row, text }, rank) => ({
      ref: { source: "document" as const, documentId: row.id, contentHash: row.content_hash },
      scope: "sources" as const,
      title: row.title,
      snippet: snippet(text ?? row.content, terms),
      score: 1 / (rank + 1),
      updatedAt: epoch(row.source_updated_at),
      citable: true,
      sourceId: row.source_id,
      createdAt: epoch(row.source_created_at),
    }));
}

/** What a document ref names now. Gone, unreadable or generated: withdrawn. Re-read: changed. */
export function documentEvidence(
  db: Db,
  ref: Extract<RecallEvidenceRef, { source: "document" }>,
): RecallEvidence {
  const base = {
    source: "document" as const,
    documentId: ref.documentId,
    contentHash: ref.contentHash,
  };
  const row = readDocument(db, ref.documentId);
  if (!row || citable(db, [row]).length === 0) return { ...base, status: "withdrawn" };
  return {
    ...base,
    status: row.content_hash === ref.contentHash ? "current" : "changed",
    title: row.title,
    sourceId: row.source_id,
  };
}

/** One corpus row of a day, as the digest reads it. */
export interface DayDocumentRow {
  id: string;
  sourceId: string;
  /**
   * What kind of source the row came from, as the source registry records it
   * (the document's provider when the registry no longer has the source).
   * Source ids may be opaque, so this is what names the service.
   */
  sourceType: string;
  title: string;
  text: string;
  contentHash: string;
  at: number;
}

interface DayRow extends DocumentRow {
  source_type: string;
}

/** `iso` as epoch milliseconds in SQL, offsets honoured; NULL when unparseable. */
const SQL_EPOCH_MS =
  "CAST(round((julianday(d.source_created_at) - 2440587.5) * 86400000) AS INTEGER)";

/**
 * The owner's readable documents created in `[startMs, endMs)`, oldest
 * first, bounded in count and in text per row.
 */
export function documentsOfDay(db: Db, startMs: number, endMs: number): DayDocumentRow[] {
  const exclusion = cognitionAuthoredSqlExclusion("d.source_id");
  // `source_created_at` is ISO text in any offset: the indexed text range is
  // widened by a day each side so every spelling of the window is read, and
  // the exact instant then holds each row to the window before the LIMIT, so
  // a busy neighbouring day can never take the rows the asked day needs.
  // Only a bounded prefix of each row's text leaves SQLite.
  const lo = new Date(startMs - 86_400_000).toISOString();
  const hi = new Date(endMs + 86_400_000).toISOString();
  const rows = db
    .prepare<(string | number)[], DayRow>(
      `SELECT d.id, d.source_id, d.title,
              substr(d.content, 1, ?) AS content,
              d.content_hash, d.source_created_at, d.source_updated_at,
              COALESCE(s.type, d.provider_id) AS source_type
         FROM documents d
         LEFT JOIN sources s ON s.id = d.source_id
        WHERE d.source_created_at >= ? AND d.source_created_at < ?
          AND ${SQL_EPOCH_MS} >= ? AND ${SQL_EPOCH_MS} < ?
          ${exclusion.sql ? `AND ${exclusion.sql}` : ""}
        ORDER BY ${SQL_EPOCH_MS}, d.id
        LIMIT ?`,
    )
    .all(
      RECALL_LIMITS.dayItemTextMax,
      lo,
      hi,
      startMs,
      endMs,
      ...exclusion.params,
      RECALL_LIMITS.dayDocumentsMax * 3,
    );
  return citable(db, rows)
    .slice(0, RECALL_LIMITS.dayDocumentsMax)
    .map((row) => ({
      id: row.id,
      sourceId: row.source_id,
      sourceType: row.source_type,
      title: row.title,
      text: row.content.slice(0, RECALL_LIMITS.dayItemTextMax),
      contentHash: row.content_hash,
      at: epoch(row.source_created_at),
    }));
}
