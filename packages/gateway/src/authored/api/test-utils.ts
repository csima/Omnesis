// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The real authored store for the transport's tests: an in-memory database
 * with the gateway's schema, read with `readAuthored` and written with
 * `applyAuthoredCommand`, an agent's write fenced by the same
 * `authoredWriteAuthorizer` the writer runs. Only the inputs of that check are
 * the test's: the grants the writer reads and whether the connection's
 * authority holds on the access ledger.
 *
 * `workerShaped` wraps every failure as the writer worker hands a rejection
 * back to the gateway thread, so the transport is tested against both forms.
 */

import { randomUUID } from "node:crypto";

import Database from "better-sqlite3";

import { runSchemaSetup } from "../../data/schema.js";
import { TaskExecutionError } from "../../scheduler/types.js";
import { applyAuthoredCommand } from "../store/commands.js";
import { readAuthored } from "../store/repository.js";
import {
  authoredWriteAuthorizer,
  type AuthoredAgentWrite,
  type AuthoredConnectionAuthority,
} from "../access/writer.js";
import type { AuthoredGrantSource, AuthoredGrant } from "../access/grants.js";
import type { AuthoredStorePort } from "./port.js";
import type { Db } from "../../data/types.js";
import type {
  AuthoredActor,
  AuthoredCommand,
  AuthoredPage,
  AuthoredQuery,
  AuthoredReadResult,
  AuthoredWriteResult,
} from "../index.js";

const SEED_OWNER: AuthoredActor = { id: "owner", owner: true, namespaces: [], write: true };

export interface AttemptedWrite {
  actor: AuthoredActor;
  command: AuthoredCommand;
  agent: AuthoredAgentWrite | undefined;
}

export class TestAuthoredStore implements AuthoredStorePort {
  readonly db: Db;
  /** The grants the writer reads for an agent's write; the gateway's by default. */
  writerGrants: AuthoredGrantSource | undefined;
  /** Whether the connection's authority holds on the access ledger, as the writer asks. */
  connectionAuthorityHolds: (connection: AuthoredConnectionAuthority, now: number) => boolean =
    () => true;
  /** Fail as the writer worker reports a failure: wrapped, with the cause carrying it. */
  workerShaped = false;
  /** Every write asked of the store, committed or not, in order. */
  readonly writes: AttemptedWrite[] = [];
  readonly reads: Array<{ actor: AuthoredActor; query: AuthoredQuery }> = [];
  /** Runs before a read is answered; a test revokes a grant here. */
  onRead: (() => void) | undefined;
  /** Runs when a write reaches the store, before the writer's checks. */
  beforeWrite: (() => void) | undefined;
  /** Runs after a write is committed, before it returns. */
  onWrite: (() => void) | undefined;
  /** A failure the next call throws instead of answering, as is. */
  failNext: unknown;

  constructor(writerGrants?: AuthoredGrantSource) {
    this.writerGrants = writerGrants;
    this.db = new Database(":memory:") as unknown as Db;
    this.db.pragma("foreign_keys = ON");
    runSchemaSetup(this.db);
  }

  /** Seeds a page as the owner would create it. */
  seed(namespace: string, slug: string, title = `Fictional ${slug}`): AuthoredPage {
    return applyAuthoredCommand(
      this.db,
      SEED_OWNER,
      {
        op: "create",
        requestId: randomUUID(),
        namespace,
        slug,
        title,
        markdown: `# ${title}\n\nSynthetic body.`,
      },
      true,
    ).page;
  }

  read(actor: AuthoredActor, query: AuthoredQuery): AuthoredReadResult {
    this.reads.push({ actor, query });
    this.onRead?.();
    return this.shaped(() => {
      this.throwPending();
      return readAuthored(this.db, actor, query, true);
    });
  }

  async write(
    actor: AuthoredActor,
    command: AuthoredCommand,
    agent?: AuthoredAgentWrite,
  ): Promise<AuthoredWriteResult> {
    this.writes.push({ actor, command, agent });
    this.beforeWrite?.();
    const result = this.shaped(() => {
      this.throwPending();
      const now = Date.now();
      const grants = this.writerGrants;
      return applyAuthoredCommand(
        this.db,
        actor,
        command,
        true,
        () => now,
        agent &&
          authoredWriteAuthorizer(actor, command, agent, {
            grants: grants ?? { load: () => ({ ok: false, reason: "missing" }) },
            connectionAuthorityHolds: this.connectionAuthorityHolds,
            now,
          }),
      );
    });
    this.onWrite?.();
    return result;
  }

  /** The head of a page as the store holds it, ignoring every grant. */
  head(id: string): AuthoredPage | undefined {
    try {
      const result = readAuthored(this.db, SEED_OWNER, { op: "get", id }, true);
      return "page" in result ? result.page : undefined;
    } catch {
      return undefined;
    }
  }

  /** Revisions the store holds, across every page. */
  revisionCount(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM authored_revisions").get() as { n: number })
      .n;
  }

  close(): void {
    this.db.close();
  }

  private shaped<T>(call: () => T): T {
    try {
      return call();
    } catch (error) {
      throw this.workerShaped ? asWorkerFailure(error) : error;
    }
  }

  private throwPending(): void {
    if (this.failNext === undefined) return;
    const failure = this.failNext;
    this.failNext = undefined;
    throw failure;
  }
}

/** A failure as the writer worker revives it on the gateway thread. */
export function asWorkerFailure(error: unknown): Error {
  const source = error instanceof Error ? error : new Error(String(error));
  const cause = new Error(source.message);
  cause.name = source.name;
  const code = (source as { code?: unknown }).code;
  if (code !== undefined) {
    Object.defineProperty(cause, "code", { value: code, enumerable: true });
  }
  return new TaskExecutionError("authored.command", cause);
}

/** Grants a test changes between and during calls. */
export class MutableGrants implements AuthoredGrantSource {
  constructor(public grants: AuthoredGrant[] = []) {}

  load() {
    return { ok: true as const, grants: this.grants.map((grant) => ({ ...grant })) };
  }

  revoke(id: string): void {
    this.grants = this.grants.map((grant) =>
      grant.id === id ? { ...grant, revoked: true } : grant,
    );
  }
}
