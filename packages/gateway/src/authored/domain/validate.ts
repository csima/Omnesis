// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { createHash } from "node:crypto";
import { AuthoredError } from "./errors.js";
import {
  AUTHORED_KINDS,
  AUTHORED_LIMITS,
  AUTHORED_VISIBILITIES,
  type AuthoredActor,
  type AuthoredCommand,
  type AuthoredKind,
  type AuthoredOp,
  type AuthoredQuery,
  type AuthoredVisibility,
} from "./types.js";

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PREDICATE = /^[a-z][a-z0-9_]*$/;
const OPS: readonly AuthoredOp[] = [
  "create",
  "patch",
  "archive",
  "restore",
  "revert",
  "link",
  "unlink",
];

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

/** A real calendar day, `YYYY-MM-DD`. */
function validateDate(key: string, value: string): string {
  const match = DATE.exec(value);
  const ok =
    match !== null &&
    (() => {
      const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
      const date = new Date(Date.UTC(y, m - 1, d));
      return (
        y >= 1 &&
        date.getUTCFullYear() === y &&
        date.getUTCMonth() === m - 1 &&
        date.getUTCDate() === d
      );
    })();
  if (!ok) throw invalid(`${key} must be a calendar date, YYYY-MM-DD`);
  return value;
}

/**
 * The stored form of a relationship: trimmed, lowercased, every run of other
 * characters a single underscore, no underscore at either end. "Works at" and
 * "works-at" are both `works_at`.
 */
export function normalizePredicate(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (
    normalized.length < 1 ||
    normalized.length > AUTHORED_LIMITS.predicateMax ||
    !PREDICATE.test(normalized)
  )
    throw invalid(
      `predicate must normalize to 1-${AUTHORED_LIMITS.predicateMax} lowercase letters, digits or underscores, starting with a letter`,
    );
  return normalized;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function depth(value: unknown): number {
  if (Array.isArray(value)) return 1 + Math.max(0, ...value.map(depth));
  if (isRecord(value)) return 1 + Math.max(0, ...Object.values(value).map(depth));
  return 0;
}

/** A JSON object within the size and depth bounds, as JSON would round-trip it. */
function validateMetadata(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) throw invalid("metadata must be a JSON object");
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw invalid("metadata must be a JSON object");
  }
  if (text.length > AUTHORED_LIMITS.metadataMax)
    throw invalid(`metadata must be at most ${AUTHORED_LIMITS.metadataMax} characters as JSON`);
  const parsed = JSON.parse(text) as unknown;
  if (!isPlainObject(parsed) || depth(parsed) > AUTHORED_LIMITS.metadataDepthMax)
    throw invalid(`metadata must nest at most ${AUTHORED_LIMITS.metadataDepthMax} levels`);
  return parsed;
}

function optEnum<T extends string>(
  input: Record<string, unknown>,
  key: string,
  values: readonly T[],
): T | undefined {
  const value = input[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !values.includes(value as T))
    throw invalid(`${key} must be one of ${values.join(", ")}`);
  return value as T;
}

function optDate(input: Record<string, unknown>, key: string): string | undefined {
  const value = optString(input, key);
  return value === undefined ? undefined : validateDate(key, value);
}

const validId = (id: string | undefined, key = "id"): void => {
  if (id !== undefined && (id.length < 1 || id.length > 100)) throw invalid(`${key} is malformed`);
};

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
  const kind = optEnum<AuthoredKind>(input, "kind", AUTHORED_KINDS);
  const visibility = optEnum<AuthoredVisibility>(input, "visibility", AUTHORED_VISIBILITIES);
  const occurredOn = optDate(input, "occurredOn");
  const metadata = input.metadata === undefined ? undefined : validateMetadata(input.metadata);
  const toId = optString(input, "toId");
  const predicateInput = optString(input, "predicate");
  let label = optString(input, "label");
  const validFrom = optDate(input, "validFrom");
  const validTo = optDate(input, "validTo");
  if (reason !== undefined && reason.length > AUTHORED_LIMITS.reasonMax)
    throw invalid(`reason must be at most ${AUTHORED_LIMITS.reasonMax} characters`);
  if (namespace !== undefined) validateName("namespace", namespace);
  if (slug !== undefined) validateName("slug", slug);
  if (title !== undefined) validateTitle(title);
  if (markdown !== undefined) validateMarkdown(markdown);
  validId(id);
  validId(toId, "toId");
  if (label !== undefined && (label.length < 1 || label.length > AUTHORED_LIMITS.labelMax))
    throw invalid(`label must be 1-${AUTHORED_LIMITS.labelMax} characters`);
  const predicate = predicateInput === undefined ? undefined : normalizePredicate(predicateInput);

  const isEdge = op === "link" || op === "unlink";
  if (op !== "create") {
    for (const [key, value] of [
      ["kind", kind],
      ["occurredOn", occurredOn],
      ["metadata", metadata],
    ] as const) {
      if (value !== undefined) throw invalid(`${key} is set only at create and never changes`);
    }
  }
  if (visibility !== undefined && op !== "create" && op !== "link")
    throw invalid(`${op} takes no visibility`);
  if (!isEdge) {
    for (const [key, value] of [
      ["toId", toId],
      ["predicate", predicate],
      ["label", label],
      ["validFrom", validFrom],
      ["validTo", validTo],
    ] as const) {
      if (value !== undefined) throw invalid(`${op} takes no ${key}`);
    }
  }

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
    if (kind === "journal" && occurredOn === undefined)
      throw invalid("a journal requires occurredOn");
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
    if (isEdge) {
      if (namespace !== undefined || slug !== undefined)
        throw invalid(`${op} takes no namespace or slug`);
      if (toId === undefined || predicate === undefined)
        throw invalid(`${op} requires toId and predicate`);
      if (toId === id) throw invalid("an edge must join two different pages");
      if (op === "unlink" && (label !== undefined || validTo !== undefined))
        throw invalid("unlink takes no label or validTo");
      if (validFrom !== undefined && validTo !== undefined && validFrom > validTo)
        throw invalid("validFrom must not be after validTo");
      if (op === "link" && label === undefined) label = predicateInput!.trim();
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
  if (kind !== undefined) command.kind = kind;
  if (occurredOn !== undefined) command.occurredOn = occurredOn;
  if (visibility !== undefined) command.visibility = visibility;
  if (metadata !== undefined) command.metadata = metadata;
  if (toId !== undefined) command.toId = toId;
  if (predicate !== undefined) command.predicate = predicate;
  if (label !== undefined) command.label = label;
  if (validFrom !== undefined) command.validFrom = validFrom;
  if (validTo !== undefined) command.validTo = validTo;
  return command;
}

export function validateQuery(input: unknown): AuthoredQuery {
  if (!isRecord(input)) throw invalid("query must be an object");
  const op = input.op;
  if (op !== "get" && op !== "history" && op !== "list" && op !== "graph")
    throw invalid("unknown op");
  const id = optString(input, "id");
  const namespace = optString(input, "namespace");
  const kind = optEnum<AuthoredKind>(input, "kind", AUTHORED_KINDS);
  const occurredOn = optDate(input, "occurredOn");
  const asOf = optDate(input, "asOf");
  const after = optString(input, "after");
  if (namespace !== undefined) validateName("namespace", namespace);
  if (op === "list") {
    if (id !== undefined) throw invalid("list takes no id");
    if (asOf !== undefined) throw invalid("list takes no asOf");
    if (after !== undefined) parseListCursor(after);
  } else {
    if (after !== undefined) throw invalid(`${op} takes no after`);
    if (id === undefined || id.length < 1 || id.length > 100) throw invalid(`${op} requires id`);
    if (kind !== undefined || occurredOn !== undefined)
      throw invalid(`${op} takes no kind or occurredOn`);
    if (op !== "graph" && asOf !== undefined) throw invalid(`${op} takes no asOf`);
  }
  const query: AuthoredQuery = { op };
  if (id !== undefined) query.id = id;
  if (namespace !== undefined) query.namespace = namespace;
  if (kind !== undefined) query.kind = kind;
  if (occurredOn !== undefined) query.occurredOn = occurredOn;
  if (asOf !== undefined) query.asOf = asOf;
  if (after !== undefined) query.after = after;
  return query;
}

/**
 * A list cursor is `namespace/slug` of the last page returned. Neither name
 * can hold a `/`, so the split is unambiguous.
 */
export function parseListCursor(cursor: string): { namespace: string; slug: string } {
  const parts = cursor.split("/");
  if (parts.length !== 2) throw invalid("after must be a list cursor");
  const [namespace, slug] = parts as [string, string];
  validateName("namespace", namespace);
  validateName("slug", slug);
  return { namespace, slug };
}

export function listCursor(page: { namespace: string; slug: string }): string {
  return `${page.namespace}/${page.slug}`;
}

/**
 * Digest of what a command asks for, excluding nothing the caller controls:
 * the same request id with different input must be detected.
 */
export function commandDigest(command: AuthoredCommand): string {
  const fields: unknown[] = [
    command.op,
    command.id ?? null,
    command.namespace ?? null,
    command.slug ?? null,
    command.title ?? null,
    command.markdown ?? null,
    command.expectedRevision ?? null,
    command.targetRevision ?? null,
    command.reason ?? null,
  ];
  // Fields added later are appended only when present, so a command that
  // uses none of them digests exactly as it did before they existed and an
  // earlier receipt still replays.
  const extended: Record<string, unknown> = {};
  for (const key of EXTENDED_DIGEST_FIELDS) {
    if (command[key] !== undefined) extended[key] = command[key];
  }
  if (Object.keys(extended).length > 0) fields.push(extended);
  return createHash("sha256").update(canonicalJson(fields)).digest("hex");
}

const EXTENDED_DIGEST_FIELDS = [
  "kind",
  "occurredOn",
  "visibility",
  "metadata",
  "toId",
  "predicate",
  "label",
  "validFrom",
  "validTo",
] as const satisfies readonly (keyof AuthoredCommand)[];

/** JSON with object keys sorted at every level, so equal input digests equally. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = sortKeys(value[key]);
    return sorted;
  }
  return value;
}
