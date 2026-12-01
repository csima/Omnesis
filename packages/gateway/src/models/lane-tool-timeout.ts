// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

export const BACKGROUND_TOOL_TIMEOUT_MS = 30 * 60_000;

/** Background knowledge edits can await minutes of related searches; avoid aborting and repeating them. */
export function laneToolTimeoutMs(
  lane: "interactive" | "background" | "inference" | undefined,
): number | undefined {
  return lane === "background" ? BACKGROUND_TOOL_TIMEOUT_MS : undefined;
}
