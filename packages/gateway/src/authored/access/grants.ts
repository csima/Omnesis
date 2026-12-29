// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Authored grants: the owner's explicit, separate and default-deny statement
 * of which MCP connections, and which verified agents behind a bound
 * connection, may use which authored operations in which namespaces.
 *
 * The grants live in one owner-only file beside `omnesis.json`:
 *
 *     <configDir>/authored-grants.json
 *
 * It is read again on every authorization, so editing or removing an entry
 * (or setting `"revoked": true`) takes effect on the next check: before a
 * write, and again before a result is released. Anything wrong with the file
 * — missing, unreadable, a symlink, not owned by the gateway's user, writable
 * by group or others, malformed JSON, an unknown key, a value out of range —
 * denies every authored operation to every agent; the owner's portal routes
 * do not read it. See `docs/authored-access.md` for the format.
 */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { createLogger } from "@omnesis/core";
import { z } from "zod";

import {
  normalizeHostAgentGrantName,
  normalizeHostIssuer,
  normalizeHostPerson,
} from "../../access/host-identity.js";

const log = createLogger("gateway:authored-access");

export const AUTHORED_GRANTS_FILE = "authored-grants.json";

/** A grants file bigger than this is refused rather than parsed. */
const MAX_GRANTS_FILE_BYTES = 256 * 1024;

/**
 * `graph`, `link` and `unlink` came later. A grant gives only the operations
 * it lists, so an existing file gains none of them.
 */
const AUTHORED_READ_OPERATIONS = ["get", "history", "list", "graph"] as const;
const AUTHORED_WRITE_OPERATIONS = [
  "create",
  "patch",
  "archive",
  "restore",
  "revert",
  "link",
  "unlink",
] as const;
export const AUTHORED_OPERATIONS = [
  ...AUTHORED_READ_OPERATIONS,
  ...AUTHORED_WRITE_OPERATIONS,
] as const;

export type AuthoredWriteOperation = (typeof AUTHORED_WRITE_OPERATIONS)[number];
export type AuthoredOperation = (typeof AUTHORED_OPERATIONS)[number];

export function isAuthoredWriteOperation(op: AuthoredOperation): op is AuthoredWriteOperation {
  return (AUTHORED_WRITE_OPERATIONS as readonly string[]).includes(op);
}

/** The contract's namespace and slug grammar. */
export const AUTHORED_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** A verified host agent, as a grant names it and as a call is matched against it. */
export interface AuthoredAgentSubject {
  issuer: string;
  person: string;
  agent: string;
}

export interface AuthoredGrant {
  id: string;
  /** The Omnesis MCP connection (access principal) the grant is bound to. */
  principalId: string;
  /** Absent: the connection itself, which only an unbound connection's calls use. */
  agent?: AuthoredAgentSubject;
  namespaces: string[];
  operations: AuthoredOperation[];
  /** Epoch milliseconds; the grant is void from this instant on. */
  expiresAt?: number;
  revoked: boolean;
}

const agentSubjectSchema = z
  .strictObject({
    issuer: z.string().max(2048),
    person: z.string().max(512),
    agent: z.string().max(128),
  })
  .transform((value, ctx) => {
    const issuer = normalizeHostIssuer(value.issuer);
    const person = normalizeHostPerson(value.person);
    const agent = normalizeHostAgentGrantName(value.agent);
    if (!issuer) ctx.addIssue({ code: "custom", path: ["issuer"], message: "invalid issuer" });
    if (!person) ctx.addIssue({ code: "custom", path: ["person"], message: "invalid person" });
    if (!agent) ctx.addIssue({ code: "custom", path: ["agent"], message: "invalid agent" });
    return issuer && person && agent ? { issuer, person, agent } : z.NEVER;
  });

const grantSchema = z.strictObject({
  id: z.string().min(1).max(128),
  principalId: z.string().min(1).max(128),
  agent: agentSubjectSchema.optional(),
  namespaces: z.array(z.string().regex(AUTHORED_SLUG_PATTERN)).min(1).max(256),
  operations: z.array(z.enum(AUTHORED_OPERATIONS)).min(1),
  expiresAt: z.number().int().positive().optional(),
  revoked: z.boolean().default(false),
});

const grantsFileSchema = z
  .strictObject({
    version: z.literal(1),
    grants: z.array(grantSchema).max(1024),
  })
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    file.grants.forEach((grant, index) => {
      if (seen.has(grant.id)) {
        ctx.addIssue({ code: "custom", path: ["grants", index, "id"], message: "duplicate id" });
      }
      seen.add(grant.id);
    });
  });

export type AuthoredGrantsSnapshot =
  { ok: true; grants: readonly AuthoredGrant[] } | { ok: false; reason: AuthoredGrantsRefusal };

export type AuthoredGrantsRefusal =
  | "missing"
  | "unreadable"
  | "not-a-file"
  | "not-owner"
  | "writable-by-others"
  | "too-large"
  | "malformed";

/** Where the grants come from; the gateway's is the file, tests may substitute. */
export interface AuthoredGrantSource {
  load(): AuthoredGrantsSnapshot;
}

/** Parse grants file content. Exported for tests and for the documented example. */
export function parseAuthoredGrants(text: string): AuthoredGrantsSnapshot {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  const parsed = grantsFileSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "malformed" };
  return {
    ok: true,
    grants: parsed.data.grants.map((grant) => ({
      id: grant.id,
      principalId: grant.principalId,
      ...(grant.agent ? { agent: grant.agent } : {}),
      namespaces: [...new Set(grant.namespaces)],
      operations: [...new Set(grant.operations)],
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      revoked: grant.revoked,
    })),
  };
}

/**
 * The owner-only grants file under the gateway's config directory. Every
 * `load()` stats and reads it afresh; a refusal is logged once per change of
 * reason, never with the file's content.
 */
export class AuthoredGrantsFile implements AuthoredGrantSource {
  readonly path: string;
  private lastRefusal: AuthoredGrantsRefusal | null = null;

  constructor(
    configDir: string,
    private readonly uid: number | undefined = process.getuid?.(),
  ) {
    this.path = join(configDir, AUTHORED_GRANTS_FILE);
  }

  load(): AuthoredGrantsSnapshot {
    const snapshot = this.read();
    if (!snapshot.ok && snapshot.reason !== "missing" && snapshot.reason !== this.lastRefusal) {
      log.warn(
        `Authored grants refused (${snapshot.reason}); every agent is denied authored access.`,
      );
    }
    this.lastRefusal = snapshot.ok ? null : snapshot.reason;
    return snapshot;
  }

  private read(): AuthoredGrantsSnapshot {
    // Opened without following a symlink, and checked on the descriptor that
    // is then read, so the file checked is the file parsed.
    let fd: number;
    try {
      fd = openSync(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { ok: false, reason: "missing" };
      return { ok: false, reason: code === "ELOOP" ? "not-a-file" : "unreadable" };
    }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) return { ok: false, reason: "not-a-file" };
      if (this.uid !== undefined) {
        if (stat.uid !== this.uid) return { ok: false, reason: "not-owner" };
        if ((stat.mode & 0o022) !== 0) return { ok: false, reason: "writable-by-others" };
      }
      if (stat.size > MAX_GRANTS_FILE_BYTES) return { ok: false, reason: "too-large" };
      return parseAuthoredGrants(readFileSync(fd, "utf8"));
    } catch {
      return { ok: false, reason: "unreadable" };
    } finally {
      closeSync(fd);
    }
  }
}
