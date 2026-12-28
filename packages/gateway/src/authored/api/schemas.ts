// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Request shapes at the authored boundary, shared by the owner's HTTP routes
 * and the MCP tools. They follow the shared contract; the store validates
 * again and stays authoritative.
 *
 * Lengths and bounds are the store's own (`AUTHORED_LIMITS`, measured as
 * JavaScript string lengths), so a request the boundary accepts is one the
 * store can accept.
 */

import { z } from "zod";

import { AUTHORED_LIMITS } from "../domain/types.js";
import { AUTHORED_SLUG_PATTERN } from "../access/grants.js";

/** The store's bound on a page id. */
const MAX_ID_LENGTH = 100;

/**
 * A string of `min` to `max` UTF-16 units, as the store measures it. (Zod's
 * own `max` counts code points, which would let an astral-plane value past
 * the boundary that the store then refuses.)
 */
const bounded = (min: number, max: number, what: string) =>
  z
    .string()
    .refine(
      (value) => value.length >= min && value.length <= max,
      `${what} must be ${min} to ${max} characters`,
    );

const authoredFields = {
  id: bounded(1, MAX_ID_LENGTH, "id"),
  namespace: z.string().max(AUTHORED_LIMITS.nameMax).regex(AUTHORED_SLUG_PATTERN),
  slug: z.string().max(AUTHORED_LIMITS.nameMax).regex(AUTHORED_SLUG_PATTERN),
  title: bounded(1, AUTHORED_LIMITS.titleMax, "title"),
  markdown: bounded(1, AUTHORED_LIMITS.markdownMax, "markdown"),
  requestId: z.uuid(),
  revision: z.number().int().positive(),
  reason: bounded(0, AUTHORED_LIMITS.reasonMax, "reason"),
} as const;

const f = authoredFields;

/**
 * The owner's queries: the store's `get`, `history` and `list`, and
 * `capabilities`, which says whether the routes are mounted and what they
 * offer without reading the store. The MCP tools have no such operation.
 */
export const authoredQueryBody = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("capabilities") }),
  z.strictObject({ op: z.literal("get"), id: f.id }),
  z.strictObject({ op: z.literal("history"), id: f.id }),
  z.strictObject({ op: z.literal("list"), namespace: f.namespace.optional() }),
]);

/**
 * Owner commands. Create names its namespace and slug and no id; the others
 * name an id and may never name a namespace or slug, which are immutable.
 * Every command but create must say which revision it read, and patch must
 * change at least one field.
 */
export const authoredCommandBody = z
  .discriminatedUnion("op", [
    z.strictObject({
      op: z.literal("create"),
      requestId: f.requestId,
      namespace: f.namespace,
      slug: f.slug,
      title: f.title,
      markdown: f.markdown,
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("patch"),
      requestId: f.requestId,
      id: f.id,
      expectedRevision: f.revision,
      title: f.title.optional(),
      markdown: f.markdown.optional(),
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("archive"),
      requestId: f.requestId,
      id: f.id,
      expectedRevision: f.revision,
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("restore"),
      requestId: f.requestId,
      id: f.id,
      expectedRevision: f.revision,
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("revert"),
      requestId: f.requestId,
      id: f.id,
      targetRevision: f.revision,
      expectedRevision: f.revision,
      reason: f.reason.optional(),
    }),
  ])
  .refine(
    (command) =>
      command.op !== "patch" || command.title !== undefined || command.markdown !== undefined,
    {
      message: "patch must change title or markdown",
      path: ["title"],
    },
  );

/**
 * MCP tool inputs. An agent's update must always say which revision it read:
 * expectedRevision is required on every operation that changes a page.
 */
export const authoredToolInputs = {
  list: z.strictObject({ namespace: f.namespace.optional() }),
  get: z.strictObject({ id: f.id }),
  history: z.strictObject({ id: f.id }),
  create: z.strictObject({
    requestId: f.requestId,
    namespace: f.namespace,
    slug: f.slug,
    title: f.title,
    markdown: f.markdown,
    reason: f.reason.optional(),
  }),
  patch: z.strictObject({
    requestId: f.requestId,
    id: f.id,
    expectedRevision: f.revision,
    title: f.title.optional(),
    markdown: f.markdown.optional(),
    reason: f.reason.optional(),
  }),
  archive: z.strictObject({
    requestId: f.requestId,
    id: f.id,
    expectedRevision: f.revision,
    reason: f.reason.optional(),
  }),
  restore: z.strictObject({
    requestId: f.requestId,
    id: f.id,
    expectedRevision: f.revision,
    reason: f.reason.optional(),
  }),
  revert: z.strictObject({
    requestId: f.requestId,
    id: f.id,
    targetRevision: f.revision,
    expectedRevision: f.revision,
    reason: f.reason.optional(),
  }),
} as const;
