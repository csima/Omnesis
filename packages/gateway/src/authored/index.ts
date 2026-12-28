// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/** Public surface of the authored module. Shared code imports only from here. */
export type {
  AuthoredActor,
  AuthoredCommand,
  AuthoredEdge,
  AuthoredEdgePeer,
  AuthoredErrorCode,
  AuthoredKind,
  AuthoredOp,
  AuthoredPage,
  AuthoredQuery,
  AuthoredReadResult,
  AuthoredVisibility,
  AuthoredWriteResult,
} from "./domain/types.js";
export {
  AUTHORED_ERROR_CODES,
  AUTHORED_KINDS,
  AUTHORED_LIMITS,
  AUTHORED_VISIBILITIES,
} from "./domain/types.js";
export { AuthoredError, rehydrateAuthoredError } from "./domain/errors.js";
export { authoredEnabled } from "./flag.js";
export { AUTHORED_MIGRATIONS } from "./store/migrations.js";
export { authoredGateFromCall, directAuthoredGate } from "./store/gate.js";
export type { AuthoredWriteGate } from "./store/gate.js";
export { applyAuthoredCommand } from "./store/commands.js";
export { readAuthored } from "./store/repository.js";
export { validateCommand, validateQuery } from "./domain/validate.js";
export { createAuthoredApi } from "./api/index.js";
export type { AuthoredApi } from "./api/index.js";
