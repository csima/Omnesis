// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { AuthoredError } from "./errors.js";
import type { AuthoredActor, AuthoredVisibility } from "./types.js";

/** Owner bypasses; a non-owner must hold the namespace explicitly. */
export function canSee(actor: AuthoredActor, namespace: string): boolean {
  return actor.owner || actor.namespaces.includes(namespace);
}

/**
 * Whether the actor may see this page at all: the owner always; anyone else
 * only a `shared` page in a namespace they hold. An `owner` page is the
 * owner's alone, whatever namespace grants say.
 */
export function canSeePage(
  actor: AuthoredActor,
  page: { namespace: string; visibility: AuthoredVisibility },
): boolean {
  return actor.owner || (page.visibility === "shared" && canSee(actor, page.namespace));
}

/** Like `requireVisible`, for a page whose visibility is known. */
export function requireVisiblePage(
  actor: AuthoredActor,
  page: { namespace: string; visibility: AuthoredVisibility },
): void {
  if (!canSeePage(actor, page)) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
}

/**
 * Reads and writes of an existing page. A page the actor cannot see is
 * reported as not found, never as forbidden, so its existence stays hidden.
 */
export function requireVisible(actor: AuthoredActor, namespace: string): void {
  if (!canSee(actor, namespace)) throw new AuthoredError("AUTHORED_NOT_FOUND", "page not found");
}

export function requireWrite(actor: AuthoredActor): void {
  if (!actor.owner && !actor.write)
    throw new AuthoredError("AUTHORED_FORBIDDEN", "the actor may not write");
}

/** Creating names a namespace the actor supplied itself, so refusing leaks nothing. */
export function requireCreate(actor: AuthoredActor, namespace: string): void {
  if (!canSee(actor, namespace))
    throw new AuthoredError("AUTHORED_FORBIDDEN", "the actor has no access to that namespace");
  requireWrite(actor);
}
