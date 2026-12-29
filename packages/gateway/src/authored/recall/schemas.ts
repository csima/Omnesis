// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Request shapes at recall's boundary: the owner's routes and the agents'
 * tool. Strict: an unknown field is refused. The store validates again.
 */

import { z } from "zod";

import { RECALL_LIMITS, RECALL_PROPOSAL_KINDS, RECALL_SCOPES } from "./types.js";
import { parseDay } from "./time.js";

const bounded = (min: number, max: number, what: string) =>
  z
    .string()
    .refine(
      (value) => value.length >= min && value.length <= max,
      `${what} must be ${min} to ${max} characters`,
    );

const day = z.string().refine((value) => parseDay(value) !== undefined, "must be YYYY-MM-DD");

/** A non-empty query with at least one letter or digit. */
const text = bounded(1, RECALL_LIMITS.textMax, "text").refine(
  (value) => /[\p{L}\p{N}]/u.test(value),
  "text needs a letter or digit",
);

const evidenceRef = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("authored"),
    pageId: bounded(1, 100, "pageId"),
    revision: z.number().int().positive(),
  }),
  z.strictObject({
    source: z.literal("document"),
    documentId: bounded(1, 200, "documentId"),
    contentHash: bounded(1, 200, "contentHash"),
  }),
]);

const refs = z.array(evidenceRef).min(1).max(RECALL_LIMITS.evidenceMax);
const kind = z.enum(RECALL_PROPOSAL_KINDS);
const title = bounded(1, 200, "title");
const markdown = bounded(1, 65536, "markdown");
const requestId = z.uuid();
const proposalId = bounded(1, 128, "id");
const status = z.enum(["pending", "accepted", "rejected", "stale"]);

/** An IANA zone the runtime knows. */
const timeZone = bounded(1, 64, "timeZone").refine((value) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}, "unknown time zone");

export const recallQueryBody = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("capabilities") }),
  z.strictObject({
    op: z.literal("search"),
    text,
    scopes: z
      .array(z.enum(RECALL_SCOPES as [string, ...string[]]))
      .min(1)
      .max(3)
      .optional(),
    kind: z
      .string()
      .regex(/^[a-z]{1,32}$/)
      .optional(),
    from: day.optional(),
    to: day.optional(),
    limit: z.number().int().min(1).max(RECALL_LIMITS.resultsMax).optional(),
  }),
  z.strictObject({ op: z.literal("evidence"), refs }),
  z.strictObject({
    op: z.literal("proposals"),
    status: status.optional(),
    id: proposalId.optional(),
    pageId: bounded(1, 100, "pageId").optional(),
    limit: z.number().int().min(1).max(RECALL_LIMITS.proposalsMax).optional(),
  }),
  z.strictObject({ op: z.literal("daily"), date: day.optional() }),
  z.strictObject({ op: z.literal("settings") }),
]);

export const recallCommandBody = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("settings"),
    requestId,
    daily: z.boolean(),
    timeZone: timeZone.optional(),
  }),
  z.strictObject({
    op: z.literal("propose"),
    requestId,
    kind,
    title,
    markdown,
    evidence: refs,
    occurredOn: day.optional(),
  }),
  z.strictObject({
    op: z.literal("accept"),
    requestId,
    id: proposalId,
    title: title.optional(),
    markdown: markdown.optional(),
    kind: kind.optional(),
  }),
  z.strictObject({
    op: z.literal("reject"),
    requestId,
    id: proposalId,
    reason: bounded(0, 500, "reason").optional(),
  }),
  z.strictObject({ op: z.literal("digest"), requestId, date: day }),
]);

export type RecallQueryBody = z.infer<typeof recallQueryBody>;
export type RecallCommandBody = z.infer<typeof recallCommandBody>;

/** The agents' tool input. */
export const recallToolInput = z.strictObject({
  text,
  limit: z.number().int().min(1).max(RECALL_LIMITS.mcpResultsMax).optional(),
});
