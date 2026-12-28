// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { applyAuthoredWrite, type AuthoredWriteAuthority } from "../access/writer.js";
import type { Db } from "../../data/types.js";
import type { AuthoredActor, AuthoredCommand, AuthoredWriteResult } from "../domain/types.js";

/** The write-gate slice of the authored module. */
export interface AuthoredWriteGate {
  /**
   * `authority` is an agent's: the writer checks it again inside the
   * command's transaction (see `access/writer.ts`). The owner passes none.
   */
  writeAuthored(
    actor: AuthoredActor,
    command: AuthoredCommand,
    authority?: AuthoredWriteAuthority,
  ): Promise<AuthoredWriteResult>;
}

type Call = (
  op: "authored.command",
  args: [AuthoredActor, AuthoredCommand, AuthoredWriteAuthority | undefined],
) => Promise<AuthoredWriteResult>;

/** Production binding: every write is one writer-scheduler task. */
export function authoredGateFromCall(call: Call): AuthoredWriteGate {
  return {
    writeAuthored: (actor, command, authority) =>
      call("authored.command", [actor, command, authority]),
  };
}

/**
 * Test binding: runs the same handler directly against `db`. A throw from the
 * handler becomes a rejection, as it does across the writer worker.
 */
export function directAuthoredGate(db: Db): AuthoredWriteGate {
  return {
    writeAuthored: (actor, command, authority) =>
      new Promise((resolve) => {
        resolve(applyAuthoredWrite(db, actor, command, authority));
      }),
  };
}
