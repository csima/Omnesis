// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { expect, test } from "vitest";
// @ts-expect-error — portal modules are plain JavaScript.
import { MEMORY_SLOTS, memorySlotComponents } from "./slots.js";
// @ts-expect-error — portal modules are plain JavaScript.
import { RECALL_PANELS } from "./recall.js";
import "./panels.js";

test("loading the Memory or Journal page puts each recall panel in its slot exactly once", () => {
  const slots = Object.values(MEMORY_SLOTS) as string[];
  expect(Object.keys(RECALL_PANELS).sort()).toEqual([...slots].sort());
  for (const name of slots) {
    expect(memorySlotComponents(name)).toEqual([(RECALL_PANELS as Record<string, unknown>)[name]]);
  }
});
