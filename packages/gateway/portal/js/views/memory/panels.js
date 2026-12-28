// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Puts recall's panels (scoped search, suggestions, the daily recap) into the
 * Memory and Journal page slots. Both pages import this module, so the panels
 * register once, whichever page loads first. Registering asks nothing of the
 * gateway: each panel renders nothing until recall says it is served.
 */

import { installRecallPanels } from "./recall.js";
import { registerMemorySlot } from "./slots.js";

installRecallPanels(registerMemorySlot);
