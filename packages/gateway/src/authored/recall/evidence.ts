// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Evidence: the refs a hit or proposal cites, revalidated against what they
 * name now. Every read revalidates; nothing trusts a status it stored.
 */

import { authoredEvidence, type RecallViewer } from "./pages.js";
import { documentEvidence } from "./sources.js";
import type { RecallEvidence, RecallEvidenceRef } from "./types.js";
import type { Db } from "../../data/types.js";

export function revalidateEvidence(
  db: Db,
  refs: readonly RecallEvidenceRef[],
  viewer: RecallViewer,
): RecallEvidence[] {
  return refs.map((ref) =>
    ref.source === "authored"
      ? authoredEvidence(db, ref, viewer)
      : // The corpus is the owner's alone; any other viewer sees a document ref withdrawn.
        viewer.owner
        ? documentEvidence(db, ref)
        : { ...ref, status: "withdrawn" as const },
  );
}

/** A stable identity for one ref, for de-duplication and digests. */
export function evidenceKey(ref: RecallEvidenceRef): string {
  return ref.source === "authored"
    ? `authored:${ref.pageId}@${ref.revision}`
    : `document:${ref.documentId}#${ref.contentHash}`;
}

/** The refs of a list without repeats, first occurrence kept. */
export function uniqueRefs(refs: readonly RecallEvidenceRef[]): RecallEvidenceRef[] {
  const seen = new Set<string>();
  const out: RecallEvidenceRef[] = [];
  for (const ref of refs) {
    const key = evidenceKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(
      ref.source === "authored"
        ? { source: "authored", pageId: ref.pageId, revision: ref.revision }
        : { source: "document", documentId: ref.documentId, contentHash: ref.contentHash },
    );
  }
  return out;
}

/** The first ref that is not current, or undefined when all are. */
export function firstNotCurrent(evidence: readonly RecallEvidence[]): RecallEvidence | undefined {
  return evidence.find((item) => item.status !== "current");
}
