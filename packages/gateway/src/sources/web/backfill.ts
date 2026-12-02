// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { createCanonicalizationStateTable } from "../../data/repositories/CanonicalizationStateRepository.js";
import type { Db } from "../../data/types.js";

/** `canonicalization_state` keys holding the rules version each store was redacted with. */
export const WEB_PAGES_REDACTION_KEY = "web_redaction_pages";
export const WEB_VISITS_REDACTION_KEY = "web_redaction_visits";

/**
 * Migration 224: record that stored web data is due a redaction pass. The
 * pass itself runs in the background after boot, so the boot transaction
 * stays short.
 */
export function markWebRedactionDue(db: Db): void {
  createCanonicalizationStateTable(db);
  db.prepare("DELETE FROM canonicalization_state WHERE key IN (?, ?)").run(
    WEB_PAGES_REDACTION_KEY,
    WEB_VISITS_REDACTION_KEY,
  );
}
