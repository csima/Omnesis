// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The store's public error codes, recognised wherever they arrive.
 *
 * The contract lets a code travel as an error's `code` or in its message. A
 * write rejected in the writer worker reaches the gateway thread as a
 * `TaskExecutionError` whose `cause` carries the worker error's name,
 * message and `code`, so the whole cause chain is searched.
 */

import { AUTHORED_ERROR_CODES, type AuthoredErrorCode } from "../domain/types.js";

export type { AuthoredErrorCode };

const CODE_IN_MESSAGE = new RegExp(`\\b(${AUTHORED_ERROR_CODES.join("|")})\\b`);
const MAX_CAUSE_DEPTH = 8;

export function authoredErrorCode(error: unknown): AuthoredErrorCode | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && (AUTHORED_ERROR_CODES as readonly string[]).includes(code)) {
      return code as AuthoredErrorCode;
    }
    const match = CODE_IN_MESSAGE.exec(current.message);
    if (match) return match[1] as AuthoredErrorCode;
    current = current.cause;
  }
  return null;
}

/** The message an error carried with its code, for the owner; never shown to an agent. */
export function authoredErrorMessage(error: unknown, code: AuthoredErrorCode): string {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if ((current as { code?: unknown }).code === code || current.message.includes(code)) {
      const message = current.message
        .replace(new RegExp(`^\\s*${code}\\s*[:\\-–]?\\s*`), "")
        .trim();
      if (message.length > 0 && message.length <= 500) return message;
      break;
    }
    current = current.cause;
  }
  return OWNER_DEFAULT_MESSAGES[code];
}

const OWNER_DEFAULT_MESSAGES: Record<AuthoredErrorCode, string> = {
  AUTHORED_CONFLICT: "The page changed or the request conflicts with an earlier one.",
  AUTHORED_INVALID: "The request is not valid.",
  AUTHORED_NOT_FOUND: "No such page.",
  AUTHORED_FORBIDDEN: "This operation is not allowed.",
};

export const AUTHORED_HTTP_STATUS: Record<AuthoredErrorCode, 400 | 403 | 404 | 409> = {
  AUTHORED_CONFLICT: 409,
  AUTHORED_INVALID: 400,
  AUTHORED_NOT_FOUND: 404,
  AUTHORED_FORBIDDEN: 403,
};

/**
 * The writer refused an agent's write because the agent's authority no longer
 * held when the write was about to commit: its connection's token, grant
 * revision, Direct rule or host agent grants, or the owner's authored grant
 * for that operation in that namespace. Nothing was written.
 */
const AUTHORED_ACCESS_CHANGED = "AUTHORED_ACCESS_CHANGED";

export class AuthoredAccessChangedError extends Error {
  readonly code = AUTHORED_ACCESS_CHANGED;
  constructor(detail: string) {
    super(`${AUTHORED_ACCESS_CHANGED}: ${detail}`);
    this.name = "AuthoredAccessChangedError";
  }
}

/** Whether `error`, or a cause the writer worker wrapped it in, is that refusal. */
export function isAuthoredAccessChanged(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (
      (current as { code?: unknown }).code === AUTHORED_ACCESS_CHANGED ||
      current.message.startsWith(`${AUTHORED_ACCESS_CHANGED}:`)
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}
