// Synthetic, obviously fake manifest generator. No real data.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const D = (y, m, d) => Date.UTC(y, m - 1, d, 12);
export function syntheticManifest() {
  const recs = [];
  const mk = (i, over = {}) => {
    const key = `sample:synthetic-${String(i).padStart(3, "0")}`;
    return {
      key,
      namespace: "sample-ns",
      slug: `synthetic-${String(i).padStart(3, "0")}`,
      kind: "note",
      title: `Synthetic page ${i}`,
      markdown: `Body of synthetic page ${i}.`,
      metadata: { origin: "cbrain", sourceKey: key, n: i },
      createdAt: D(2026, 1, 1 + i),
      updatedAt: D(2026, 2, 1 + i),
      archived: false,
      versions: [],
      ...over,
    };
  };
  recs.push(mk(1)); // single state, no versions
  recs.push(
    mk(2, {
      kind: "person",
      versions: [
        { key: "v-2a", title: "Synthetic page 2 draft", markdown: "Draft one.", at: D(2026, 1, 5) },
        { key: "v-2b", title: "Synthetic page 2 draft", markdown: "Draft one.", at: D(2026, 1, 6) }, // duplicate content, same state
        { key: "v-2b", title: "Synthetic page 2 draft", markdown: "Draft two.", at: D(2026, 1, 7) }, // duplicate KEY, new content
        {
          key: "v-2c",
          title: "Synthetic page 2",
          markdown: "Body of synthetic page 2.",
          at: D(2026, 1, 8),
        }, // equals head -> no-op
      ],
    }),
  );
  recs.push(
    mk(3, {
      kind: "journal",
      occurredOn: "2026-01-04",
      versions: [
        { key: "v-3a", title: "Synthetic page 3", markdown: "Older.", at: D(2026, 1, 2) }, // older than createdAt: clamped
      ],
    }),
  );
  recs.push(
    mk(4, {
      kind: "company",
      versions: [
        { key: "v-4a", title: "Synthetic page 4 old", markdown: "A", at: D(2026, 1, 10) },
        { key: "v-4b", title: "Synthetic page 4", markdown: "B", at: D(2026, 1, 11) },
        { key: "v-4c", title: "Synthetic page 4 old", markdown: "A", at: D(2026, 1, 12) }, // A,B,A: not collapsed
      ],
    }),
  );
  recs.push(
    mk(5, {
      kind: "commitment",
      archived: true,
      versions: [{ key: "v-5a", title: "Synthetic page 5 v", markdown: "x", at: D(2026, 1, 20) }],
    }),
  );
  recs.push(mk(6, { archived: true }));
  recs.push(mk(7, { kind: "fact", markdown: "Unicode é中😀 text.\n\n- list\n" }));
  const edges = [
    {
      key: "e1",
      from: recs[0].key,
      to: recs[1].key,
      predicate: "mentions",
      label: "mentions",
      at: D(2026, 3, 1),
    },
    {
      key: "e2",
      from: recs[0].key,
      to: recs[2].key,
      predicate: "Works At",
      label: "Works At",
      validFrom: "2026-01-01",
      validTo: "2026-06-30",
      at: D(2026, 2, 2),
    },
    {
      key: "e3",
      from: recs[1].key,
      to: recs[3].key,
      predicate: "founded",
      label: "",
      at: D(2026, 2, 3),
    },
    {
      key: "e4",
      from: recs[3].key,
      to: recs[4].key,
      predicate: "mentions",
      label: "mentions",
      at: D(2026, 2, 3),
    }, // to archived record
    {
      key: "e5",
      from: recs[5].key,
      to: recs[0].key,
      predicate: "mentions",
      label: "mentions",
      at: D(2026, 2, 4),
    }, // from archived record
  ];
  return { recs, edges };
}
export const toNdjson = (xs) => xs.map((x) => JSON.stringify(x)).join("\n") + "\n";
export function writeManifest(dir, m = syntheticManifest()) {
  writeFileSync(join(dir, "records.ndjson"), toNdjson(m.recs));
  writeFileSync(join(dir, "edges.ndjson"), toNdjson(m.edges));
  return { records: join(dir, "records.ndjson"), edges: join(dir, "edges.ndjson") };
}
