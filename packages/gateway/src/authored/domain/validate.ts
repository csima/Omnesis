// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { createHash } from "node:crypto";
import { AuthoredError } from "./errors.js";
import {
  AUTHORED_LIMITS,
  type AuthoredActor,
  type AuthoredCommand,
  type AuthoredOp,
  type AuthoredQuery,
} from "./types.js";

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPS: readonly AuthoredOp[] = ["create", "patch", "archive", "restore", "revert"];

const invalid = (detail: string): AuthoredError => new AuthoredError("AUTHORED_INVALID", detail);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw invalid(`${key} must be a string`);
  return value;
}

function optRevision(input: Record<string, unknown>, key: string): number | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw invalid(`${key} must be a positive integer`);
  return value;
}

export function validateName(kind: "namespace" | "slug", value: string): string {
  if (value.length < 1 || value.length > AUTHORED_LIMITS.nameMax || !NAME.test(value))
    throw invalid(
      `${kind} must be 1-${AUTHORED_LIMITS.nameMax} lowercase ASCII letters, digits or hyphens, starting with a letter or digit`,
    );
  return value;
}

function validateTitle(value: string): string {
  if (value.length < 1 || value.length > AUTHORED_LIMITS.titleMax)
    throw invalid(`title must be 1-${AUTHORED_LIMITS.titleMax} characters`);
  return value;
}

function validateMarkdown(value: string): string {
  if (value.length < 1 || value.length > AUTHORED_LIMITS.markdownMax)
    throw invalid(`markdown must be 1-${AUTHORED_LIMITS.markdownMax} characters`);
  return value;
}

export function validateActor(input: unknown): AuthoredActor {
  if (!isRecord(input)) throw invalid("actor must be an object");
  const { id, owner, namespaces, write } = input;
  if (typeof id !== "string" || id.length < 1 || id.length > AUTHORED_LIMITS.actorIdMax)
    throw invalid("actor id is required");
  if (typeof owner !== "boolean" || typeof write !== "boolean")
    throw invalid("actor owner and write must be booleans");
  if (!Array.isArray(namespaces) || namespaces.some((n) => typeof n !== "string"))
    throw invalid("actor namespaces must be strings");
  return { id, owner, namespaces: [...(namespaces as string[])], write };
}

/** Server-side validation of an untrusted command. Throws AUTHORED_INVALID. */
export function validateCommand(input: unknown): AuthoredCommand {
  if (!isRecord(input)) throw invalid("command must be an object");
  const op = input.op;
  if (typeof op !== "string" || !OPS.includes(op as AuthoredOp)) throw invalid("unknown op");
  const requestId = input.requestId;
  if (typeof requestId !== "string" || !UUID.test(requestId))
    throw invalid("requestId must be a UUID");
  const id = optString(input, "id");
  const namespace = optString(input, "namespace");
  const slug = optString(input, "slug");
  const title = optString(input, "title");
  const markdown = optString(input, "markdown");
  const reason = optString(input, "reason");
  const expectedRevision = optRevision(input, "expectedRevision");
  const targetRevision = optRevision(input, "targetRevision");
  if (reason !== undefined && reason.length > AUTHORED_LIMITS.reasonMax)
    throw invalid(`reason must be at most ${AUTHORED_LIMITS.reasonMax} characters`);
  if (namespace !== undefined) validateName("namespace", namespace);
  if (slug !== undefined) validateName("slug", slug);
  if (title !== undefined) validateTitle(title);
  if (markdown !== undefined) validateMarkdown(markdown);
  if (id !== undefined && (id.length < 1 || id.length > 100)) throw invalid("id is malformed");

  if (op === "create") {
    if (id !== undefined) throw invalid("create must not carry an id; the server assigns it");
    if (expectedRevision !== undefined || targetRevision !== undefined)
      throw invalid("create takes no revision");
    if (
      namespace === undefined ||
      slug === undefined ||
      title === undefined ||
      markdown === undefined
    )
      throw invalid("create requires namespace, slug, title and markdown");
  } else {
    if (id === undefined) throw invalid(`${op} requires id`);
    if (expectedRevision === undefined) throw invalid(`${op} requires expectedRevision`);
    if (op === "patch") {
      if (title === undefined && markdown === undefined)
        throw invalid("patch requires a title or markdown");
    } else if (title !== undefined || markdown !== undefined) {
      throw invalid(`${op} takes no title or markdown`);
    }
    if (op === "revert") {
      if (targetRevision === undefined) throw invalid("revert requires targetRevision");
      if (targetRevision >= expectedRevision)
        throw invalid("targetRevision must be older than expectedRevision");
    } else if (targetRevision !== undefined) {
      throw invalid(`${op} takes no targetRevision`);
    }
  }
  const command: AuthoredCommand = { op: op as AuthoredOp, requestId };
  if (id !== undefined) command.id = id;
  if (namespace !== undefined) command.namespace = namespace;
  if (slug !== undefined) command.slug = slug;
  if (title !== undefined) command.title = title;
  if (markdown !== undefined) command.markdown = markdown;
  if (expectedRevision !== undefined) command.expectedRevision = expectedRevision;
  if (targetRevision !== undefined) command.targetRevision = targetRevision;
  if (reason !== undefined) command.reason = reason;
  return command;
}

export function validateQuery(input: unknown): AuthoredQuery {
  if (!isRecord(input)) throw invalid("query must be an object");
  const op = input.op;
  if (op !== "get" && op !== "history" && op !== "list") throw invalid("unknown op");
  const id = optString(input, "id");
  const namespace = optString(input, "namespace");
  if (namespace !== undefined) validateName("namespace", namespace);
  if (op === "list") {
    if (id !== undefined) throw invalid("list takes no id");
  } else if (id === undefined || id.length < 1 || id.length > 100) {
    throw invalid(`${op} requires id`);
  }
  const query: AuthoredQuery = { op };
  if (id !== undefined) query.id = id;
  if (namespace !== undefined) query.namespace = namespace;
  return query;
}

/**
 * Digest of what a command asks for, excluding nothing the caller controls:
 * the same request id with different input must be detected.
 */
export function commandDigest(command: AuthoredCommand): string {
  const canonical = JSON.stringify([
    command.op,
    command.id ?? null,
    command.namespace ?? null,
    command.slug ?? null,
    command.title ?? null,
    command.markdown ?? null,
    command.expectedRevision ?? null,
    command.targetRevision ?? null,
    command.reason ?? null,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}
