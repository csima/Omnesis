// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { AuthoredAgentWrite } from "../access/writer.js";
import type {
  AuthoredActor,
  AuthoredCommand,
  AuthoredQuery,
  AuthoredReadResult,
  AuthoredWriteResult,
} from "../index.js";

/**
 * The store as the transport sees it: the contract's `readAuthored` over the
 * reader handle and `WriteGate.writeAuthored` through the single writer. An
 * agent's write carries its authority, which the writer checks again inside
 * the command's transaction; the owner's carries none.
 */
export interface AuthoredStorePort {
  read(
    actor: AuthoredActor,
    query: AuthoredQuery,
  ): AuthoredReadResult | Promise<AuthoredReadResult>;
  write(
    actor: AuthoredActor,
    command: AuthoredCommand,
    agent?: AuthoredAgentWrite,
  ): Promise<AuthoredWriteResult>;
}
