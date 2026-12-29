// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The owner's authored routes, for the portal:
 *
 *   POST /api/authored/v1/query    { op: "get" | "history" | "list", … }
 *                                  → { page } | { pages }
 *                                  { op: "graph", id, asOf? } → { edges }
 *                                  { op: "capabilities" } → { capabilities }
 *                                  (answered without reading the store)
 *   POST /api/authored/v1/command  { op: "create" | "patch" | "archive" | "restore" | "revert"
 *                                        | "link" | "unlink", … }
 *                                  → { page, replayed, edge? }
 *
 * Guarded by `scope.portalAdmin()`: a portal session with admin scope and
 * its CSRF synchronizer token. A bearer token, even an admin one, is
 * refused. The actor is the owner, derived from that session alone; nothing
 * in the body chooses it. Failures are `{ error, code }` with the store's
 * code: 400 AUTHORED_INVALID, 403 AUTHORED_FORBIDDEN, 404 AUTHORED_NOT_FOUND,
 * 409 AUTHORED_CONFLICT. Any other failure is the gateway's ordinary error.
 */

import { createLogger } from "@omnesis/core";
import { bodyLimit } from "hono/body-limit";

import { AUTHORED_HTTP_STATUS, authoredErrorCode, authoredErrorMessage } from "../access/errors.js";
import { HttpError } from "../../http/errors.js";
import { scope } from "../../http/scope.js";
import { AUTHORED_KINDS, AUTHORED_LIMITS, AUTHORED_VISIBILITIES } from "../index.js";
import { authoredCommandBody, authoredQueryBody } from "./schemas.js";
import type { AuthoredStorePort } from "./port.js";
import type { AuthoredActor, AuthoredCommand, AuthoredQuery } from "../index.js";
import type { RouteApp } from "../../http/routes/types.js";
import type { z } from "zod";

const log = createLogger("gateway:authored-http");

/**
 * A 65 536-character body can take four bytes a character, and JSON escaping
 * more; this leaves room for that and nothing like an unbounded upload.
 */
const AUTHORED_HTTP_BODY_LIMIT_BYTES = 1024 * 1024;

const OWNER: AuthoredActor = Object.freeze({
  id: "owner",
  owner: true,
  namespaces: [],
  write: true,
}) as AuthoredActor;

/**
 * What the owner's routes offer. Static: the routes exist only when the
 * module booted on, so answering proves availability without a store read,
 * and nothing here describes any page.
 */
const AUTHORED_OWNER_CAPABILITIES = Object.freeze({
  version: 1,
  query: Object.freeze(["get", "history", "list", "graph"] as const),
  command: Object.freeze([
    "create",
    "patch",
    "archive",
    "restore",
    "revert",
    "link",
    "unlink",
  ] as const),
  /** Owner history rows carry the revision's `actorId`, `reason` and `op`. */
  historyAuthorship: true,
  kinds: AUTHORED_KINDS,
  visibilities: AUTHORED_VISIBILITIES,
  limits: Object.freeze({
    title: AUTHORED_LIMITS.titleMax,
    markdown: AUTHORED_LIMITS.markdownMax,
    reason: AUTHORED_LIMITS.reasonMax,
    label: AUTHORED_LIMITS.labelMax,
    metadataBytes: AUTHORED_LIMITS.metadataMax,
  }),
});

export function mountAuthoredRoutes(app: RouteApp, deps: { store: AuthoredStorePort }): void {
  const limit = bodyLimit({
    maxSize: AUTHORED_HTTP_BODY_LIMIT_BYTES,
    onError: () => {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    },
  });

  app.post("/api/authored/v1/query", scope.portalAdmin(), limit, async (c) => {
    const query = await parsed(c.req.raw, authoredQueryBody);
    if (query.op === "capabilities") return c.json({ capabilities: AUTHORED_OWNER_CAPABILITIES });
    try {
      const result = await deps.store.read(OWNER, query as AuthoredQuery);
      return c.json(result);
    } catch (error) {
      throw asHttpError(error);
    }
  });

  app.post("/api/authored/v1/command", scope.portalAdmin(), limit, async (c) => {
    const command = await parsed(c.req.raw, authoredCommandBody);
    try {
      const result = await deps.store.write(OWNER, command as AuthoredCommand);
      log.info(
        `owner ${command.op} page=${result.page.id} revision=${result.page.revision}${result.edge ? ` edge=${result.edge.id}` : ""}${result.replayed ? " (replayed)" : ""}`,
      );
      return c.json(
        result.edge
          ? { page: result.page, replayed: result.replayed, edge: result.edge }
          : { page: result.page, replayed: result.replayed },
      );
    } catch (error) {
      throw asHttpError(error);
    }
  });
}

export async function parsed<S extends z.ZodTypeAny>(
  request: Request,
  schema: S,
): Promise<z.infer<S>> {
  const mediaType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new HttpError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Authored requests require application/json.",
    );
  }
  let json: unknown;
  try {
    json = await request.json();
  } catch {
    throw new HttpError(400, "AUTHORED_INVALID", "The request body is not valid JSON.");
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new HttpError(
      400,
      "AUTHORED_INVALID",
      "The request does not match the authored contract.",
      result.error.issues.map((issue) => ({
        path: issue.path.join("/"),
        message: issue.message,
      })),
    );
  }
  return result.data;
}

/** A store failure with a public code becomes its status; anything else is left to the gateway. */
export function asHttpError(error: unknown): unknown {
  const code = authoredErrorCode(error);
  if (!code) return error;
  return new HttpError(AUTHORED_HTTP_STATUS[code], code, authoredErrorMessage(error, code));
}
