// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import type { AuthoredActor, AuthoredCommand, AuthoredPage, AuthoredQuery } from "../index.js";

export type AuthoredReadResult = { page: AuthoredPage } | { pages: AuthoredPage[] };
export interface AuthoredWriteResult {
  page: AuthoredPage;
  replayed: boolean;
}

/**
 * The store as the transport sees it: the contract's `readAuthored` over the
 * reader handle and `WriteGate.writeAuthored` through the single writer.
 */
export interface AuthoredStorePort {
  read(
    actor: AuthoredActor,
    query: AuthoredQuery,
  ): AuthoredReadResult | Promise<AuthoredReadResult>;
  write(actor: AuthoredActor, command: AuthoredCommand): Promise<AuthoredWriteResult>;
}
