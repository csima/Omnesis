// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The digest engine as recall calls it: a pure, deterministic function of one
 * local day and that day's already-authorized source items. It does no I/O,
 * reads no clock and calls no model. Recall owns everything around it: which
 * rows are eligible, the day window, storage, and writing the journal page
 * and the proposals.
 *
 * The full engine lives in `digest.ts` (its own change; see
 * `docs/authored-recall-digest.md`) and `recallDigestEngine` binds it. Until
 * that module is in the tree the minimal engine below runs: one entry per
 * item, no suggestions. Its output satisfies the same contract, so everything
 * that consumes a digest is exercised either way.
 */

/** Text that marks recall's own output; the engine ignores any item carrying it. */
export const DIGEST_MARKER = "<!-- omnesis:digest -->";

export interface RecallItem {
  /** Stable scoped reference; preserved verbatim as the evidence id. */
  id: string;
  title: string;
  text: string;
  /** Epoch ms. */
  timestamp: number;
  /** Opaque label: "journal", "authored", or a corpus source. */
  source: string;
  kind?: string;
}

export interface RecallDayEntry {
  id: string;
  title: string;
  summary: string;
  timestamp: number;
  source: string;
}

export interface RecallDaySuggestion {
  /** Deterministic per statement, across days and reruns: `digest:<kind>:<hash>`. */
  id: string;
  title: string;
  /** The statement, citing the ids of the items it came from. */
  markdown: string;
  kind: "fact" | "preference" | "commitment";
  /** The ids of the items it came from, verbatim. */
  evidence: string[];
}

export interface RecallDayDigest {
  day: string;
  entries: RecallDayEntry[];
  suggestions: RecallDaySuggestion[];
}

export interface RecallDigestEngine {
  buildDay(day: string, items: readonly RecallItem[]): RecallDayDigest;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** One chronological entry per distinct item; no suggestions. */
export const minimalDigestEngine: RecallDigestEngine = {
  buildDay(day, items) {
    if (!DAY.test(day)) throw new Error("day must be YYYY-MM-DD");
    const seen = new Set<string>();
    const entries = [...items]
      .filter(
        (item) =>
          !item.id.startsWith("digest:") &&
          item.source !== "digest" &&
          item.kind !== "digest" &&
          !item.text.includes(DIGEST_MARKER),
      )
      .sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)))
      .map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.text.replace(/\s+/g, " ").trim().slice(0, 160),
        timestamp: item.timestamp,
        source: item.source,
      }));
    return { day, entries, suggestions: [] };
  },
};

/**
 * The engine production uses. Integration point: bind `buildDay` from
 * `./digest.js` here once the digest module is in the tree.
 */
export const recallDigestEngine: RecallDigestEngine = minimalDigestEngine;
