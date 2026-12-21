// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { z } from "zod";
import { watchDslSchema } from "@omnesis/watch";

/** Only matching nodes are writable; every other definition field is kept. */
export const watchMatchingBody = z
  .object({
    expectedDefinitionSha256: z.string().regex(/^[a-f0-9]{64}$/),
    nodes: watchDslSchema.shape.watch.shape.nodes,
  })
  .strict();
