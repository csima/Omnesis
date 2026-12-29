// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Public shapes of authored recall: scoped search over active Memory and
 * Journal pages and the owner's Omnesis sources, the evidence behind a hit,
 * proposals the owner reviews, and the opt-in daily journal. Shared by the
 * owner's HTTP routes, the agents' MCP tool and the portal; change them only
 * in coordination (see `docs/authored-recall.md`).
 */

/** What a hit or a proposal cites. Immutable: a ref names one version of its source. */
export type RecallEvidenceRef =
  | { source: "authored"; pageId: string; revision: number }
  | { source: "document"; documentId: string; contentHash: string };

/**
 * A ref as it stands now. `current`: the cited version is still the live,
 * readable one. `changed`: it still exists but no longer reads as cited.
 * `withdrawn`: gone, archived, unreadable, or never citable (self-citation).
 */
export type RecallEvidenceStatus = "current" | "changed" | "withdrawn";

export type RecallEvidence = RecallEvidenceRef & {
  status: RecallEvidenceStatus;
  /** Present unless withdrawn. */
  title?: string;
  namespace?: string;
  sourceId?: string;
};

export type RecallScope = "memory" | "journal" | "sources";
export const RECALL_SCOPES: readonly RecallScope[] = ["memory", "journal", "sources"];

export interface RecallHit {
  ref: RecallEvidenceRef;
  scope: RecallScope;
  title: string;
  snippet: string;
  /** Fused rank score; comparable within one response only. */
  score: number;
  /** Epoch ms: an authored revision's time, or a document's source update time. */
  updatedAt: number;
  /** False for a page recall wrote itself: found, but never cited as evidence. */
  citable: boolean;
  namespace?: string;
  slug?: string;
  kind?: string;
  occurredOn?: string;
  revision?: number;
  sourceId?: string;
  createdAt?: number;
}

/** The kinds a proposal may become; `decision` and `journal` are written by people. */
export const RECALL_PROPOSAL_KINDS = [
  "fact",
  "preference",
  "note",
  "person",
  "company",
  "commitment",
] as const;
export type RecallProposalKind = (typeof RECALL_PROPOSAL_KINDS)[number];

export type RecallProposalStatus = "pending" | "accepted" | "rejected" | "stale";
export type RecallProposalOrigin = "owner" | "daily";

export interface RecallProposal {
  id: string;
  status: RecallProposalStatus;
  origin: RecallProposalOrigin;
  kind: RecallProposalKind;
  title: string;
  markdown: string;
  occurredOn?: string;
  evidence: RecallEvidence[];
  createdAt: number;
  decidedAt?: number;
  pageId?: string;
  pageRevision?: number;
  staleReason?: string;
  rejectReason?: string;
}

export type RecallDailyState = "written" | "empty" | "skipped" | "missing" | "disabled";

export interface RecallDailyStatus {
  date: string;
  status: RecallDailyState;
  journalPageId?: string;
  proposalIds: string[];
  itemCount: number;
  generatedAt?: number;
}

export interface RecallSettings {
  daily: boolean;
  timeZone: string;
  updatedAt?: number;
}

/** Where the authored module writes what recall produces. */
export const RECALL_NAMESPACES = { memory: "memory", journal: "journal" } as const;

/** Hard bounds, enforced server side. */
export const RECALL_LIMITS = {
  textMax: 200,
  resultsDefault: 20,
  resultsMax: 50,
  mcpResultsMax: 20,
  evidenceMax: 20,
  proposalsDefault: 50,
  proposalsMax: 200,
  snippetMax: 280,
  /** Query terms used; the rest are ignored. */
  termsMax: 8,
  /** Authored candidates read before ranking. */
  authoredCandidatesMax: 400,
  /** Days back the owner may ask a digest for. */
  digestDaysBack: 31,
  /** Source rows one day's digest reads, per kind of source. */
  dayDocumentsMax: 400,
  dayPagesMax: 200,
  /** Characters of one source row handed to the digest. */
  dayItemTextMax: 4000,
  /** Proposals one day's digest may add. */
  dayProposalsMax: 20,
} as const;
