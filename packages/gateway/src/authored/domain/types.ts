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
}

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
}

export interface AuthoredActor {
  id: string;
  /** The owner portal: bypasses namespace and write checks. */
  owner: boolean;
  namespaces: string[];
  write: boolean;
}

export type AuthoredOp = "create" | "patch" | "archive" | "restore" | "revert";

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
}

export interface AuthoredQuery {
  op: "get" | "history" | "list";
  id?: string;
  namespace?: string;
}

export type AuthoredReadResult = { page: AuthoredPage } | { pages: AuthoredRevision[] };

export interface AuthoredWriteResult {
  page: AuthoredPage;
  replayed: boolean;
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
  /** Rows returned by one list or history query. */
  resultMax: 1000,
} as const;
