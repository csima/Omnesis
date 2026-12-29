// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The digest engine as recall calls it: a pure, deterministic function of one
 * local day and that day's already-authorized source items. It does no I/O,
 * reads no clock and calls no model. Recall owns everything around it: which
 * rows are eligible, the day window, storage, and writing the journal page
 * and the proposals.
 *
 * The engine itself is `digest.ts` (see `docs/authored-recall-digest.md`);
 * this port is the narrow seam recall depends on, so tests can substitute an
 * engine without touching the real one.
 */

import { buildDay, DIGEST_MARKER, type DayDigest, type RecallItem } from "./digest.js";

export { DIGEST_MARKER, type RecallItem };

export type RecallDayDigest = DayDigest;

export interface RecallDigestEngine {
  buildDay(day: string, items: readonly RecallItem[]): RecallDayDigest;
}

/** The engine production uses: the digest module with its default options. */
export const recallDigestEngine: RecallDigestEngine = {
  buildDay: (day, items) => buildDay(day, items),
};
