// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { createLogger, type Logger } from "@omnesis/core";
import type { Db } from "./types.js";

const log = createLogger("gateway:migrations");

/**
 * A run of schema versions the `csima/Omnesis` fork numbered for its own
 * migrations while upstream gave the same numbers to different ones.
 */
export interface ForkLineage {
  /** The schema both lineages share: the last migration before they diverged. */
  readonly base: number;
  /** What the fork recorded in `schema_migrations` past {@link base}, in order. */
  readonly migrations: ReadonlyArray<{ version: number; description: string }>;
}

const HOST_AGENT_GRANTS =
  "agent hosts that say who is calling, and the access level of each host agent";
const WEB_REDACTION_DUE =
  "mark stored web pages and visits due a background redaction pass with the shaped rules";
const HOST_AGENT_DENIALS =
  "host agents denied by name, and no host access left behind a removed connection";
const DATES_PENDING_AGE_INDEX = "index the date pass's pending documents by arrival again";

/**
 * Every numbering the fork has shipped that this build's chain replaced,
 * oldest first.
 *
 * The first is what the fork recorded as 206-209, before upstream numbered
 * its own 206-211. The second is what it recorded as 213-215 on top of the
 * shared 212, before upstream numbered its own 213-222. On this build the
 * date index runs as 212 and the fork's three other steps as 223, 224 and
 * 225.
 */
export const FORK_LINEAGES: readonly ForkLineage[] = [
  {
    base: 205,
    migrations: [
      { version: 206, description: HOST_AGENT_GRANTS },
      { version: 207, description: WEB_REDACTION_DUE },
      { version: 208, description: HOST_AGENT_DENIALS },
      { version: 209, description: DATES_PENDING_AGE_INDEX },
    ],
  },
  {
    base: 212,
    migrations: [
      { version: 213, description: HOST_AGENT_GRANTS },
      { version: 214, description: WEB_REDACTION_DUE },
      { version: 215, description: HOST_AGENT_DENIALS },
    ],
  },
];

/**
 * The lineage `db` stopped inside, if its history past that lineage's base is
 * the fork's: its `user_version` is one of the lineage's numbers, and every
 * history row it holds past the base, starting with the first, carries the
 * fork's description for its version.
 */
function forkLineageOf(db: Db, version: number): ForkLineage | undefined {
  return FORK_LINEAGES.find((lineage) => {
    const last = lineage.migrations[lineage.migrations.length - 1]!.version;
    if (version <= lineage.base || version > last) return false;
    const rows = db
      .prepare<[number], { version: number; description: string }>(
        "SELECT version, description FROM schema_migrations WHERE version > ? ORDER BY version",
      )
      .all(lineage.base);
    const fork = new Map(lineage.migrations.map((m) => [m.version, m.description]));
    return (
      rows.length > 0 &&
      rows[0]!.version === lineage.base + 1 &&
      rows.every((row) => fork.get(row.version) === row.description)
    );
  });
}

/**
 * Move a database the fork migrated past a {@link ForkLineage} base back onto
 * this build's chain. Its `user_version` says 206-209 or 213-215, but those
 * numbers name the fork's migrations, so the runner would skip upstream's
 * 206-211 or 213-222 for good. Rewinding to the base, 205 or 212, and
 * dropping the fork's history rows lets the runner apply upstream's
 * migrations from there and then the fork's own steps as 223-225; each of
 * those is idempotent, so running them again over their own work leaves the
 * schema and every row as they were, and the stored web pages are scanned
 * for redaction once more. A database is taken for the fork's only when every
 * history row it holds past the base is the fork's, so upstream databases,
 * and any database already past the lineage's last number, are never touched:
 * one at the numbered head, 225, or one whose migrations are recorded by key,
 * whose `user_version` is far above every lineage. The numbered chain is
 * closed, so no later numbering can overlap these. Runs before the downgrade
 * check and the migration runner, in one transaction.
 */
export function rewindForkLineage(db: Db, opts?: { log?: Logger }): boolean {
  const logger = opts?.log ?? log;
  const version = db.prepare<[], { user_version: number }>("PRAGMA user_version").get()!
    .user_version;
  const lineage = forkLineageOf(db, version);
  if (!lineage) return false;
  const { base } = lineage;
  db.transaction(() => {
    db.prepare("DELETE FROM schema_migrations WHERE version > ?").run(base);
    db.exec(`PRAGMA user_version = ${base}`);
  })();
  logger.warn(
    `schema from the csima/Omnesis fork at v${version}: rewound to v${base} so upstream's ` +
      `migrations from v${base + 1} run, then the fork's again under their new numbers`,
  );
  return true;
}
