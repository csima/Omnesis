// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The owner's recall routes, for the portal:
 *
 *   POST /api/authored/v1/recall/query    { op: "capabilities" | "search" | "evidence"
 *                                                | "proposals" | "daily" | "settings", … }
 *   POST /api/authored/v1/recall/command  { op: "settings" | "propose" | "accept"
 *                                                | "reject" | "digest", … }
 *
 * Mounted only when `OMNESIS_AUTHORED=1` and `OMNESIS_AUTHORED_RECALL=1` at
 * boot. Guarded like the authored routes (`scope.portalAdmin()`: a portal
 * session with admin scope and its CSRF token; a bearer token is refused).
 * The actor is the owner. Failures are `{ error, code }` with the authored
 * codes. Shapes: `docs/authored-recall.md`.
 */

import { bodyLimit } from "hono/body-limit";

import { asHttpError, parsed } from "../api/http.js";
import { HttpError } from "../../http/errors.js";
import { scope } from "../../http/scope.js";
import { recallCommandBody, recallQueryBody } from "./schemas.js";
import type { RecallService } from "./service.js";
import type { RouteApp } from "../../http/routes/types.js";

const RECALL_HTTP_BODY_LIMIT_BYTES = 1024 * 1024;

export function mountRecallRoutes(app: RouteApp, deps: { service: RecallService }): void {
  const limit = bodyLimit({
    maxSize: RECALL_HTTP_BODY_LIMIT_BYTES,
    onError: () => {
      throw new HttpError(413, "PAYLOAD_TOO_LARGE", "The request body is too large.");
    },
  });

  app.post("/api/authored/v1/recall/query", scope.portalAdmin(), limit, async (c) => {
    const body = await parsed(c.req.raw, recallQueryBody);
    try {
      return c.json(await deps.service.query(body, c.req.raw.signal));
    } catch (error) {
      throw asHttpError(error);
    }
  });

  app.post("/api/authored/v1/recall/command", scope.portalAdmin(), limit, async (c) => {
    const body = await parsed(c.req.raw, recallCommandBody);
    try {
      return c.json(await deps.service.command(body));
    } catch (error) {
      throw asHttpError(error);
    }
  });
}
