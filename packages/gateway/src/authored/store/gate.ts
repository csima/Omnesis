// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { applyAuthoredCommand } from "./commands.js";
import type { Db } from "../../data/types.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";

/** The write-gate slice of the authored module. */
export interface AuthoredWriteGate {
  writeAuthored(actor: AuthoredActor, command: AuthoredCommand): Promise<AuthoredWriteResult>;
}

type Call = (
  op: "authored.command",
  args: [AuthoredActor, AuthoredCommand],
) => Promise<AuthoredWriteResult>;

/** Production binding: every write is one writer-scheduler task. */
export function authoredGateFromCall(call: Call): AuthoredWriteGate {
  return { writeAuthored: (actor, command) => call("authored.command", [actor, command]) };
}

/**
 * Test binding: runs the same handler directly against `db`. A throw from the
 * handler becomes a rejection, as it does across the writer worker.
 */
export function directAuthoredGate(db: Db): AuthoredWriteGate {
  return {
    writeAuthored: (actor, command) =>
      new Promise((resolve) => {
        resolve(applyAuthoredCommand(db, actor, command));
      }),
  };
}
