// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Request shapes at the authored boundary, shared by the owner's HTTP routes
 * and the MCP tools. They follow the shared contract; the store validates
 * again and stays authoritative.
 *
 * Lengths are counted in characters (code points), as the contract states.
 */

import { z } from "zod";

import { AUTHORED_SLUG_PATTERN } from "../access/grants.js";

const MAX_TITLE_CHARACTERS = 200;
const MAX_MARKDOWN_CHARACTERS = 65_536;
/** Not bounded by the contract; bounded here so a reason cannot become a second body. */
const MAX_REASON_CHARACTERS = 2_000;
const MAX_ID_LENGTH = 128;

function characters(value: string): number {
  let count = 0;
  for (const _ of value) count++;
  return count;
}

function boundedText(min: number, max: number, what: string) {
  // The UTF-16 bound rejects an absurd value before it is walked.
  return z
    .string()
    .max(max * 2)
    .refine((value) => {
      const length = characters(value);
      return length >= min && length <= max;
    }, `${what} must be ${min} to ${max} characters`);
}

const authoredFields = {
  id: z.string().min(1).max(MAX_ID_LENGTH),
  namespace: z.string().regex(AUTHORED_SLUG_PATTERN),
  slug: z.string().regex(AUTHORED_SLUG_PATTERN),
  title: boundedText(1, MAX_TITLE_CHARACTERS, "title"),
  markdown: boundedText(1, MAX_MARKDOWN_CHARACTERS, "markdown"),
  requestId: z.uuid(),
  revision: z.number().int().positive(),
  reason: boundedText(1, MAX_REASON_CHARACTERS, "reason"),
} as const;

const f = authoredFields;

export const authoredQueryBody = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("get"), id: f.id }),
  z.strictObject({ op: z.literal("history"), id: f.id }),
  z.strictObject({ op: z.literal("list"), namespace: f.namespace.optional() }),
]);

/**
 * Owner commands. Create names its namespace and slug and no id; the others
 * name an id and may never name a namespace or slug, which are immutable.
 * Patch must say which revision it read and change at least one field.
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
      expectedRevision: f.revision.optional(),
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("restore"),
      requestId: f.requestId,
      id: f.id,
      expectedRevision: f.revision.optional(),
      reason: f.reason.optional(),
    }),
    z.strictObject({
      op: z.literal("revert"),
      requestId: f.requestId,
      id: f.id,
      targetRevision: f.revision,
      expectedRevision: f.revision.optional(),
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
