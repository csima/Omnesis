// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { authoredEnabled } from "../flag.js";

/**
 * Recall is off unless the process booted with both `OMNESIS_AUTHORED=1` and
 * `OMNESIS_AUTHORED_RECALL=1`. Off, its routes and its MCP tool do not exist
 * and its writer command refuses.
 */
export function recallEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return authoredEnabled(env) && env.OMNESIS_AUTHORED_RECALL === "1";
}
