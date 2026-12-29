// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Public shapes of the authored page module. Shared by the store, the future
 * HTTP/MCP layers and the portal: change them only in coordination.
 */

export interface AuthoredPage {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: boolean;
  /** Epoch ms the page was first created. */
  createdAt: number;
  /** Epoch ms of the revision this snapshot shows. */
  updatedAt: number;
  /** What the record is. Pages written before kinds existed read `decision`. Immutable. */
  kind: AuthoredKind;
  /**
   * Who may read the page besides the owner. `owner`: nobody else, whatever
   * their namespace grants. `shared`: anyone granted its namespace. Immutable.
   */
  visibility: AuthoredVisibility;
  /** The calendar day the record is about (`YYYY-MM-DD`). Always set on a journal. Immutable. */
  occurredOn?: string;
  /** Caller-supplied JSON object, fixed at create. `{}` when none was given. Immutable. */
  metadata: Record<string, unknown>;
}

export const AUTHORED_KINDS = [
  "decision",
  "fact",
  "preference",
  "note",
  "person",
  "company",
  "commitment",
  "journal",
] as const;
export type AuthoredKind = (typeof AUTHORED_KINDS)[number];

export const AUTHORED_VISIBILITIES = ["owner", "shared"] as const;
export type AuthoredVisibility = (typeof AUTHORED_VISIBILITIES)[number];

/**
 * One row of a page's history. Only the owner's history carries who made the
 * revision and why; every other reader, and every other query, gets the bare
 * page snapshot.
 */
export interface AuthoredRevision extends AuthoredPage {
  /** The actor that wrote this revision. Owner history only. */
  actorId?: string;
  /** The reason given with this revision, when there was one. Owner history only. */
  reason?: string;
  /** The command that made this revision. Owner history only. */
  op?: AuthoredOp;
}

export interface AuthoredActor {
  id: string;
  /** The owner portal: bypasses namespace and write checks. */
  owner: boolean;
  namespaces: string[];
  write: boolean;
}

export type AuthoredOp = "create" | "patch" | "archive" | "restore" | "revert" | "link" | "unlink";

export interface AuthoredCommand {
  op: AuthoredOp;
  /** UUID chosen by the caller; scoped to the actor. */
  requestId: string;
  id?: string;
  namespace?: string;
  slug?: string;
  title?: string;
  markdown?: string;
  expectedRevision?: number;
  targetRevision?: number;
  reason?: string;
  /** Create only. Defaults to `decision`. */
  kind?: AuthoredKind;
  /** Create only; required for a journal. */
  occurredOn?: string;
  /** Create only. Defaults to `shared` for a decision, `owner` for every other kind. */
  visibility?: AuthoredVisibility;
  /** Create only. */
  metadata?: Record<string, unknown>;
  /** Link and unlink: the other end of the edge; `id` is its source. */
  toId?: string;
  /** Link and unlink: the relationship, normalized server side. */
  predicate?: string;
  /** Link only: the relationship as written. Defaults to the predicate as given. */
  label?: string;
  /** Link: first valid day. Unlink: picks the edge with that start (none: the undated one). */
  validFrom?: string;
  /** Link only: last valid day, inclusive. */
  validTo?: string;
}

export interface AuthoredQuery {
  op: "get" | "history" | "list" | "graph";
  id?: string;
  namespace?: string;
  /** List only. */
  kind?: AuthoredKind;
  /** List only. */
  occurredOn?: string;
  /**
   * List only, owner only: the `nextCursor` of the previous list, so the next
   * list starts after it in `namespace, slug` order.
   */
  after?: string;
  /** Graph only: only edges valid on this day. */
  asOf?: string;
}

/** The other end of an edge, as the reader may see it. */
export interface AuthoredEdgePeer {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  kind: AuthoredKind;
  visibility: AuthoredVisibility;
}

/** One active relationship between two authored pages. */
export interface AuthoredEdge {
  id: string;
  fromId: string;
  toId: string;
  /** Normalized: `[a-z][a-z0-9_]*`. */
  predicate: string;
  /** The relationship as written. */
  label: string;
  validFrom?: string;
  validTo?: string;
  visibility: AuthoredVisibility;
  /** Relative to the page the graph was asked for. */
  direction: "out" | "in";
  peer: AuthoredEdgePeer;
  createdAt: number;
  updatedAt: number;
  /** Epoch ms the edge was retired; only on the result of the unlink that retired it. */
  retiredAt?: number;
  /** Who made the edge. Owner only. */
  actorId?: string;
  /** How the edge was made. Owner only. */
  provenance?: Record<string, unknown>;
}

export type AuthoredReadResult =
  | { page: AuthoredPage }
  /** `nextCursor` is set only on an owner's list that stopped at `resultMax`. */
  | { pages: AuthoredRevision[]; nextCursor?: string }
  | { edges: AuthoredEdge[] };

export interface AuthoredWriteResult {
  page: AuthoredPage;
  replayed: boolean;
  /** Link and unlink: the edge made or retired. */
  edge?: AuthoredEdge;
}

/** Stable public codes. They also prefix the error message. */
export const AUTHORED_ERROR_CODES = [
  "AUTHORED_CONFLICT",
  "AUTHORED_INVALID",
  "AUTHORED_NOT_FOUND",
  "AUTHORED_FORBIDDEN",
] as const;
export type AuthoredErrorCode = (typeof AUTHORED_ERROR_CODES)[number];

/** Hard bounds, enforced server side. */
export const AUTHORED_LIMITS = {
  nameMax: 80,
  titleMax: 200,
  markdownMax: 65536,
  reasonMax: 500,
  actorIdMax: 200,
  /** A create's metadata, serialized as JSON (UTF-16 units). */
  metadataMax: 8192,
  /** Nesting depth of a create's metadata. */
  metadataDepthMax: 8,
  /** A link's label. */
  labelMax: 200,
  /** A normalized predicate. */
  predicateMax: 64,
  /** Rows returned by one list or history query. */
  resultMax: 1000,
} as const;
