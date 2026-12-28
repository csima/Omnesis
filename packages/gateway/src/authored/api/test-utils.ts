// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * An in-memory authored store that follows the shared contract's semantics,
 * for the transport's tests while the real store lands separately: the owner
 * bypasses namespace and write checks, a non-owner sees only the namespaces
 * its actor names and writes only with `write`, a requestId replays its
 * original result, and failures carry the public codes.
 *
 * `errorStyle` chooses how a failure is shaped, so the transport is tested
 * against every form the contract allows: a `code`, a message prefix, or
 * either one wrapped as the writer worker revives a rejection.
 */

import type { AuthoredGrantSource, AuthoredGrant } from "../access/grants.js";
import type { AuthoredStorePort, AuthoredReadResult, AuthoredWriteResult } from "./port.js";
import type { AuthoredActor, AuthoredCommand, AuthoredPage, AuthoredQuery } from "../index.js";

type Code = "AUTHORED_CONFLICT" | "AUTHORED_INVALID" | "AUTHORED_NOT_FOUND" | "AUTHORED_FORBIDDEN";
export type ErrorStyle = "code" | "message" | "worker-code" | "worker-message";

export class FakeAuthoredStore implements AuthoredStorePort {
  errorStyle: ErrorStyle = "code";
  /** Every write attempted, owner or not, in order. */
  readonly writes: Array<{ actor: AuthoredActor; command: AuthoredCommand }> = [];
  readonly reads: Array<{ actor: AuthoredActor; query: AuthoredQuery }> = [];
  /** Runs before a read is answered; a test revokes a grant here. */
  onRead: (() => void) | undefined;
  /** Runs after a write is committed, before it returns. */
  onWrite: (() => void) | undefined;
  /** A failure the next call throws instead of answering, as is. */
  failNext: unknown;

  private readonly revisions = new Map<string, AuthoredPage[]>();
  private readonly requests = new Map<string, { input: string; result: AuthoredPage }>();
  private nextId = 1;
  private clock = 1_700_000_000_000;

  /** Seeds a page as the owner would create it. */
  seed(namespace: string, slug: string, title = `Fictional ${slug}`): AuthoredPage {
    const page = this.commit(undefined, {
      namespace,
      slug,
      title,
      markdown: `# ${title}\n\nSynthetic body.`,
      archived: false,
    });
    return page;
  }

  read(actor: AuthoredActor, query: AuthoredQuery): AuthoredReadResult {
    this.reads.push({ actor, query });
    this.onRead?.();
    this.throwPending();
    if (query.op === "list") {
      if (query.namespace !== undefined && !this.sees(actor, query.namespace)) {
        this.fail("AUTHORED_FORBIDDEN", "namespace not granted");
      }
      return {
        pages: [...this.revisions.values()]
          .map((revisions) => revisions[0]!)
          .filter((page) => this.sees(actor, page.namespace))
          .filter((page) => query.namespace === undefined || page.namespace === query.namespace),
      };
    }
    const revisions = this.revisions.get(query.id ?? "");
    if (!revisions) this.fail("AUTHORED_NOT_FOUND", "no such page");
    if (!this.sees(actor, revisions[0]!.namespace)) {
      this.fail("AUTHORED_FORBIDDEN", "namespace not granted");
    }
    return query.op === "get" ? { page: revisions[0]! } : { pages: [...revisions] };
  }

  async write(actor: AuthoredActor, command: AuthoredCommand): Promise<AuthoredWriteResult> {
    this.writes.push({ actor, command });
    this.throwPending();
    if (!actor.owner && !actor.write) this.fail("AUTHORED_FORBIDDEN", "read-only actor");
    const { requestId, ...rest } = command;
    const input = JSON.stringify(rest);
    const prior = this.requests.get(requestId);
    if (prior) {
      if (prior.input !== input) this.fail("AUTHORED_CONFLICT", "requestId reused");
      return { page: prior.result, replayed: true };
    }
    const page = this.apply(actor, command);
    this.requests.set(requestId, { input, result: page });
    this.onWrite?.();
    return { page, replayed: false };
  }

  /** The head of a page as the store holds it, ignoring every grant. */
  head(id: string): AuthoredPage | undefined {
    return this.revisions.get(id)?.[0];
  }

  private apply(actor: AuthoredActor, command: AuthoredCommand): AuthoredPage {
    if (command.op === "create") {
      const { namespace, slug, title, markdown } = command;
      if (!namespace || !slug || !title || !markdown) this.fail("AUTHORED_INVALID", "missing");
      if (!this.sees(actor, namespace)) this.fail("AUTHORED_FORBIDDEN", "namespace not granted");
      for (const revisions of this.revisions.values()) {
        const head = revisions[0]!;
        if (head.namespace === namespace && head.slug === slug) {
          this.fail("AUTHORED_CONFLICT", "slug taken");
        }
      }
      return this.commit(undefined, { namespace, slug, title, markdown, archived: false });
    }
    const revisions = this.revisions.get(command.id ?? "");
    if (!revisions) this.fail("AUTHORED_NOT_FOUND", "no such page");
    const head = revisions[0]!;
    if (!this.sees(actor, head.namespace)) this.fail("AUTHORED_FORBIDDEN", "namespace not granted");
    if (command.namespace !== undefined || command.slug !== undefined) {
      this.fail("AUTHORED_INVALID", "namespace and slug are immutable");
    }
    if (command.expectedRevision !== undefined && command.expectedRevision !== head.revision) {
      this.fail("AUTHORED_CONFLICT", `revision ${command.expectedRevision} is stale`);
    }
    switch (command.op) {
      case "patch":
        return this.commit(head, {
          title: command.title ?? head.title,
          markdown: command.markdown ?? head.markdown,
        });
      case "archive":
        if (head.archived) this.fail("AUTHORED_CONFLICT", "already archived");
        return this.commit(head, { archived: true });
      case "restore":
        if (!head.archived) this.fail("AUTHORED_CONFLICT", "not archived");
        return this.commit(head, { archived: false });
      case "revert": {
        const target = revisions.find((page) => page.revision === command.targetRevision);
        if (!target) this.fail("AUTHORED_INVALID", "no such revision");
        return this.commit(head, {
          title: target.title,
          markdown: target.markdown,
          archived: target.archived,
        });
      }
    }
  }

  private commit(head: AuthoredPage | undefined, change: Partial<AuthoredPage>): AuthoredPage {
    const now = ++this.clock;
    const page: AuthoredPage = head
      ? { ...head, ...change, revision: head.revision + 1, updatedAt: now }
      : {
          id: `page-${this.nextId++}`,
          namespace: change.namespace!,
          slug: change.slug!,
          title: change.title!,
          markdown: change.markdown!,
          revision: 1,
          archived: change.archived ?? false,
          createdAt: now,
          updatedAt: now,
        };
    this.revisions.set(page.id, [page, ...(this.revisions.get(page.id) ?? [])]);
    return page;
  }

  private sees(actor: AuthoredActor, namespace: string): boolean {
    return actor.owner || actor.namespaces.includes(namespace);
  }

  private throwPending(): void {
    if (this.failNext === undefined) return;
    const failure = this.failNext;
    this.failNext = undefined;
    throw failure;
  }

  private fail(code: Code, detail: string): never {
    throw authoredFailure(code, detail, this.errorStyle);
  }
}

/** A failure shaped as the store, or the writer worker carrying it, may throw one. */
export function authoredFailure(code: Code, detail: string, style: ErrorStyle): Error {
  const withCode = (message: string) =>
    Object.defineProperty(new Error(message), "code", { value: code, enumerable: true });
  switch (style) {
    case "code":
      return withCode(detail);
    case "message":
      return new Error(`${code}: ${detail}`);
    case "worker-code":
    case "worker-message": {
      const cause = style === "worker-code" ? withCode(detail) : new Error(`${code}: ${detail}`);
      cause.name = "AuthoredError";
      const wrapped = new Error("Task writeAuthored failed", { cause });
      wrapped.name = "TaskExecutionError";
      return wrapped;
    }
  }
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
