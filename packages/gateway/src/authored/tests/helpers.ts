// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type { AuthoredActor, AuthoredCommand } from "../domain/types.js";

export const OWNER: AuthoredActor = { id: "owner", owner: true, namespaces: [], write: true };
export const EDITOR: AuthoredActor = {
  id: "editor",
  owner: false,
  namespaces: ["decisions"],
  write: true,
};
export const READER: AuthoredActor = {
  id: "reader",
  owner: false,
  namespaces: ["decisions"],
  write: false,
};
export const OUTSIDER: AuthoredActor = {
  id: "outsider",
  owner: false,
  namespaces: ["other"],
  write: true,
};

export function create(overrides: Partial<AuthoredCommand> = {}): AuthoredCommand {
  return {
    op: "create",
    requestId: randomUUID(),
    namespace: "decisions",
    slug: "local-inference",
    title: "Use local inference",
    markdown: "We run models on our own hardware.",
    ...overrides,
  };
}

export function counts(db: Database.Database): Record<string, number> {
  const one = (t: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  return {
    pages: one("authored_pages"),
    revisions: one("authored_revisions"),
    receipts: one("authored_receipts"),
    events: one("authored_events"),
  };
}
