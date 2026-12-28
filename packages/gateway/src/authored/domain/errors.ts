// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { AUTHORED_ERROR_CODES, type AuthoredErrorCode } from "./types.js";

/**
 * A public authored failure. The code is both a property and the start of the
 * message, so it survives a worker boundary that keeps only one of them.
 */
export class AuthoredError extends Error {
  readonly code: AuthoredErrorCode;
  constructor(code: AuthoredErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "AuthoredError";
    this.code = code;
  }
}

export function isAuthoredErrorCode(value: unknown): value is AuthoredErrorCode {
  return typeof value === "string" && (AUTHORED_ERROR_CODES as readonly string[]).includes(value);
}

/** Rebuilds an AuthoredError from what a writer-worker rejection kept of it. */
export function rehydrateAuthoredError(cause: unknown): AuthoredError | undefined {
  if (!(cause instanceof Error)) return undefined;
  let code: unknown = (cause as Error & { code?: unknown }).code;
  if (!isAuthoredErrorCode(code)) {
    code = AUTHORED_ERROR_CODES.find((c) => cause.message.startsWith(`${c}:`));
  }
  if (!isAuthoredErrorCode(code)) return undefined;
  const detail = cause.message.startsWith(`${code}: `)
    ? cause.message.slice(code.length + 2)
    : cause.message;
  return new AuthoredError(code, detail);
}
