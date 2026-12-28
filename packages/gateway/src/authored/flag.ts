// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The authored module is off unless the process was booted with
 * `OMNESIS_AUTHORED=1`. The worker threads inherit the boot environment, so
 * the writer and the readers agree.
 */
export function authoredEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.OMNESIS_AUTHORED === "1";
}
