// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { AuthoredError } from "./errors.js";
import type { AuthoredActor } from "./types.js";

/** Owner bypasses; a non-owner must hold the namespace explicitly. */
export function canSee(actor: AuthoredActor, namespace: string): boolean {
  return actor.owner || actor.namespaces.includes(namespace);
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
