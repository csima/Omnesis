// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { Db } from "../../data/types.js";
import { AuthoredError } from "../domain/errors.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";
import { authoredEnabled } from "../flag.js";

/**
 * Applies one authored command inside the single writer. This slice only
 * enforces the default-off gate; the command contract lands in the next
 * commit.
 */
export function applyAuthoredCommand(
  _db: Db,
  _actor: AuthoredActor,
  _command: AuthoredCommand,
  enabled: boolean = authoredEnabled(),
): AuthoredWriteResult {
  if (!enabled) throw new AuthoredError("AUTHORED_FORBIDDEN", "the authored module is disabled");
  throw new AuthoredError("AUTHORED_INVALID", "authored commands are not implemented yet");
}
