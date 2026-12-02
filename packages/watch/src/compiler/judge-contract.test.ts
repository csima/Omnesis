// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { describe, expect, it } from "vitest";
import { watchDslSchema } from "../dsl/schema.js";
import { loadOntology } from "../universe/paths.js";
import { COMPILER_ONLY_DIAGNOSTIC_CODES } from "../validator/diagnostics.js";
import { validateWatch } from "../validator/validate.js";
import { compile } from "./compile.js";
import { ScriptedModel } from "./model.js";

const ontology = loadOntology();
const context = { ontology, loops: [], examples: [] };
const source = {
  id: "document",
  type: "source.document_event",
  filter: { source: "gmail", event: ["created"] },
  recall: { semantic: { query: "a build needs repair", threshold: 0.35 } },
  judge: { proposition: "The build needs repair.", output_schema: { matches: "bool" } },
};
function document(nodes: unknown[]) {
  return {
    watch: {
      name: "build-repair",
      firing_policy: "stays_active",
      ontology_fingerprint: ontology.fingerprint,
      nodes,
      sink: { input: "document" },
    },
  };
}

describe("explicit body evidence authoring", () => {
  it.each([undefined, "portable", "body"])(
    "accepts evidence mode %s without rewriting the default",
    async (evidence) => {
      const raw = document([
        { ...source, judge: { ...source.judge, ...(evidence ? { evidence } : {}) } },
      ]);
      const parsed = watchDslSchema.parse(raw).watch.nodes[0]!;
      expect(parsed.type).toBe("source.document_event");
      if (parsed.type === "source.document_event") expect(parsed.judge?.evidence).toBe(evidence);
      const model = new ScriptedModel([JSON.stringify({ decision: "compile", watch: raw.watch })]);
      const result = await compile("Tell me when the build needs repair", context, model, {
        skipBacktest: true,
        maxRepairs: 0,
      });
      expect(result.status).toBe("compiled");
    },
  );

  it("rejects an unknown body evidence contract", () => {
    expect(
      watchDslSchema.safeParse(
        document([{ ...source, judge: { ...source.judge, evidence: "all" } }]),
      ).success,
    ).toBe(false);
  });

  it.each(["source", "llm"])(
    "rejects reserved decision in new %s output while preserving stored plans",
    async (kind) => {
      const nodes =
        kind === "source"
          ? [{ ...source, judge: { ...source.judge, output_schema: { decision: "bool" } } }]
          : [
              { id: "tick", type: "source.time", one_off: "2026-03-04T09:00:00Z" },
              {
                id: "document",
                type: "llm",
                inputs: { tick: { role: "arm" } },
                mode: "judge",
                proposition: "The event occurred.",
                output_schema: { decision: "bool" },
                on_collision: "reset",
                deadline: "1 day",
              },
            ];
      const raw = document(nodes);
      expect(validateWatch(raw, ontology).valid).toBe(true);
      const model = new ScriptedModel([JSON.stringify({ decision: "compile", watch: raw.watch })]);
      const result = await compile("Tell me when it occurs", context, model, {
        skipBacktest: true,
        maxRepairs: 0,
      });
      expect(result.status).toBe("failed");
      expect(result.attempts[0]?.diagnostics).toContainEqual(
        expect.objectContaining({ code: "JUDGE_OUTPUT_RESERVED" }),
      );
    },
  );
  it("reaches every compiler-only diagnostic without invalidating stored definitions", async () => {
    const raw = document([
      { id: "tick", type: "source.time", one_off: "2026-03-04T09:00:00Z" },
      {
        id: "document",
        type: "llm",
        inputs: { tick: { role: "arm" } },
        mode: "investigation",
        proposition: "Read a document and find a build needing repair.",
        output_schema: { decision: "bool" },
        on_collision: "reset",
        deadline: "1 day",
        tools: ["document.read"],
        budget: { tool_calls: 1, tokens: 200 },
      },
    ]);
    expect(validateWatch(raw, ontology).valid).toBe(true);
    const model = new ScriptedModel([JSON.stringify({ decision: "compile", watch: raw.watch })]);
    const result = await compile("Tell me when the build needs repair", context, model, {
      skipBacktest: true,
      maxRepairs: 0,
    });
    expect(result.status).toBe("failed");
    expect(result.attempts[0]?.diagnostics.map((diagnostic) => diagnostic.code).sort()).toEqual(
      [...COMPILER_ONLY_DIAGNOSTIC_CODES].sort(),
    );
  });
});
