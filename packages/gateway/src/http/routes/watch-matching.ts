// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/** Operator-only matching edits, without replacing a watch or its wake anchor. */
import {
  Ontology,
  RecordingOntology,
  validateWatch,
  watchDslSchema,
  type WatchNode,
} from "@omnesis/watch";
import { watchDefinitionSha256, type WatchDefinitionStore } from "../../watch/definitions.js";
import { buildOntologySnapshot, type OntologyDeps } from "../../watch/ontology.js";
import { BadRequestError, ConflictError, NotFoundError } from "../errors.js";
import { scope } from "../scope.js";
import { validateJson } from "../validate.js";
import { watchMatchingBody } from "../schemas/watch-matching.js";
import type { WriteLease } from "../../watch/write-lease.js";
import type { RouteApp } from "./types.js";

interface MatchingDeps {
  definitions: WatchDefinitionStore;
  ontology: OntologyDeps;
  writes: WriteLease;
}

/** No timers, parked judge work, level memory, or keyed state may be reinterpreted. */
function stateless(nodes: readonly WatchNode[]): boolean {
  return nodes.every((node) =>
    node.type === "source.document_event"
      ? node.recall === undefined && node.judge === undefined
      : node.type === "stateless.transform" || node.type === "stateless.or",
  );
}

export function mountWatchMatchingRoutes(app: RouteApp, deps: MatchingDeps): void {
  app.put(
    "/admin/watch/watches/:id/matching",
    scope.admin(),
    validateJson(watchMatchingBody),
    async (c) => {
      const id = c.req.param("id");
      const body = c.req.valid("json");
      const current = deps.definitions.get(id);
      if (!current) throw new NotFoundError("no such watch");
      if (watchDefinitionSha256(current.dsl) !== body.expectedDefinitionSha256) {
        throw new ConflictError("watch definition changed; read it again before updating");
      }
      const parsed = watchDslSchema.safeParse(current.dsl);
      if (!parsed.success) throw new BadRequestError("stored definition is unreadable");
      if (!stateless(parsed.data.watch.nodes) || !stateless(body.nodes)) {
        throw new BadRequestError(
          "matching updates support only stateless document source/filter graphs without recall or judges",
        );
      }
      // Keep node identities as well as the sink so existing evidence and any
      // pending delivery retain their original meaning. No runtime reset occurs.
      const identities = (nodes: readonly WatchNode[]) =>
        JSON.stringify(
          nodes.map(({ id, type }) => [id, type]).sort(([a], [b]) => a!.localeCompare(b!)),
        );
      if (identities(parsed.data.watch.nodes) !== identities(body.nodes)) {
        throw new BadRequestError("matching updates must preserve node IDs and types");
      }
      // Clone the raw accepted value, not Zod's normalized representation: delivery
      // aliases, optional fields and property order outside nodes remain intact.
      const proposed = JSON.parse(JSON.stringify(current.dsl)) as { watch: { nodes: unknown } };
      proposed.watch.nodes = body.nodes;
      const ontology = Ontology.parse(await buildOntologySnapshot(deps.ontology));
      const reading = new RecordingOntology(ontology);
      const check = validateWatch(proposed, reading);
      if (!check.valid) {
        return c.json(
          {
            error: "watch does not validate against this install's ontology",
            diagnostics: check.diagnostics,
          },
          400,
        );
      }
      const applied = await deps.writes.run(() =>
        Promise.resolve(
          deps.definitions.replaceMatching(
            id,
            body.expectedDefinitionSha256,
            proposed,
            reading.digest(),
            reading.surfaceEntries(),
            String(c.get("auth")!.tokenId),
            new Date().toISOString(),
          ),
        ),
      );
      if (applied === "missing") throw new NotFoundError("no such watch");
      if (applied === "stale")
        throw new ConflictError("watch definition changed; read it again before updating");
      const after = deps.definitions.get(id);
      if (!after) throw new NotFoundError("no such watch");
      return c.json({ watch: after, definitionSha256: watchDefinitionSha256(after.dsl) });
    },
  );
}
