// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { applyRecallCommand, type RecallWriterCommand, type RecallWriterResult } from "./store.js";
import type { AuthoredActor } from "../domain/types.js";
import type { Db } from "../../data/types.js";

/** The write-gate slice of authored recall: its owner-only writes (`recall/store.ts`). */
export interface RecallWriteGate {
  writeRecall(actor: AuthoredActor, command: RecallWriterCommand): Promise<RecallWriterResult>;
}

type Call = (
  op: "authored.recall.command",
  args: [AuthoredActor, RecallWriterCommand],
) => Promise<RecallWriterResult>;

/** Production binding: every recall write is one writer-scheduler task. */
export function recallGateFromCall(call: Call): RecallWriteGate {
  return { writeRecall: (actor, command) => call("authored.recall.command", [actor, command]) };
}

/** Test binding: the same handler, directly against `db`; a throw becomes a rejection. */
export function directRecallGate(db: Db): RecallWriteGate {
  return {
    writeRecall: (actor, command) =>
      new Promise((resolve) => {
        resolve(applyRecallCommand(db, actor, command));
      }),
  };
}
