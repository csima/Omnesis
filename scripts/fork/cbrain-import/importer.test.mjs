// Run from the repository root: node --import tsx --test scripts/fork/cbrain-import/importer.test.mjs
// Synthetic data only; every database is a throwaway file in a temporary directory.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import {
  applyAuthoredCommand,
  readAuthored,
  AUTHORED_KINDS,
} from "../../../packages/gateway/src/authored/index.ts";
import { validateCommand } from "../../../packages/gateway/src/authored/domain/validate.ts";
import { runSchemaSetup } from "../../../packages/gateway/src/data/schema.ts";
import {
  buildPlan,
  executePlan,
  rebuildMap,
  verifyAll,
  exportFromDb,
  roundtrip,
  fingerprint,
  loadNdjson,
  IMPORT_ACTOR,
  IMPORT_SALT,
  requestIdFor,
} from "./importer.mjs";
import { syntheticManifest, writeManifest } from "./fixtures.mjs";

const deps = { applyAuthoredCommand, readAuthored, validateCommand, kinds: [...AUTHORED_KINDS] };
let tmp;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "import07-writer-"));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

const plan = (m = syntheticManifest(), o = {}) => buildPlan(m.recs, m.edges, deps, o);
async function freshDb(name) {
  const p = join(tmp, `${name}.db`);
  const db = new Database(p);
  db.pragma("journal_mode = WAL");
  runSchemaSetup(db);
  return { db, p };
}
// pre-existing unrelated rows (an authored page with history + edge, and another table)
function seedUnrelated(db) {
  const owner = { id: "owner", owner: true, namespaces: [], write: true };
  const a = deps.applyAuthoredCommand(
    db,
    owner,
    {
      op: "create",
      requestId: "11111111-1111-4111-8111-111111111111",
      namespace: "other",
      slug: "keep-a",
      title: "Keep A",
      markdown: "a",
    },
    true,
  );
  const b = deps.applyAuthoredCommand(
    db,
    owner,
    {
      op: "create",
      requestId: "22222222-2222-4222-8222-222222222222",
      namespace: "other",
      slug: "keep-b",
      title: "Keep B",
      markdown: "b",
    },
    true,
  );
  deps.applyAuthoredCommand(
    db,
    owner,
    {
      op: "link",
      requestId: "33333333-3333-4333-8333-333333333333",
      id: a.page.id,
      expectedRevision: 1,
      toId: b.page.id,
      predicate: "mentions",
    },
    true,
  );
  return [a.page.id, b.page.id];
}
const run = (db, p, o = {}) => executePlan({ db, deps, plan: p, ...o });
const count = (db, t) => db.prepare(`SELECT count(*) c FROM ${t}`).get().c;

test("rehearsal rolls back; commit writes; replay is a no-op; map is rebuildable", async () => {
  const { db } = await freshDb("happy");
  seedUnrelated(db);
  const p = plan();
  const before = fingerprint(db);
  const dry = run(db, p);
  assert.equal(dry.committed, false);
  assert.deepEqual(fingerprint(db), before, "dry run leaves no trace");
  assert.equal(count(db, "authored_pages"), 2);

  const res = run(db, p, { commit: true });
  assert.equal(res.committed, true);
  assert.equal(res.stats.recordsCreated, 7);
  assert.equal(res.stats.links, 5);
  assert.equal(res.stats.archives, 2);
  assert.ok(res.stats.versionsCollapsedNoop >= 2 && res.stats.timestampsClamped >= 1);
  assert.equal(res.verification.ok, true);
  assert.equal(res.map.records.length, 7);
  assert.equal(res.map.edges.length, 5);
  // archived last; sources of edges bumped revision
  const m2 = res.map.records.find((r) => r.key.endsWith("002"));
  assert.deepEqual(
    m2.versions.map((v) => v.revision),
    [1, 1, 2, 3],
    "no-op duplicates map to the equal state; head-equal version maps to head state",
  );
  assert.equal(m2.revision, 4, "3 states + 1 link"); // e3 from record 2
  assert.equal(m2.archived, false);
  const m5 = res.map.records.find((r) => r.key.endsWith("005"));
  assert.equal(m5.archived, true);

  // only through the writer: unrelated rows untouched, receipts for every step
  assert.equal(
    count(db, "authored_receipts") - 3,
    res.stats.recordsCreated + res.stats.patches + res.stats.links + res.stats.archives,
  );
  assert.equal(
    db
      .prepare(
        "SELECT count(*) c FROM authored_pages WHERE visibility <> 'owner' AND namespace = 'sample-ns'",
      )
      .get().c,
    0,
  );

  // replay: identical state, everything replayed
  const snap = fingerprint(db, { mode: "full" });
  const again = run(db, p, { commit: true });
  assert.equal(
    again.stats.recordsCreated + again.stats.patches + again.stats.links + again.stats.archives,
    0,
  );
  assert.equal(again.stats.recordsReplayed, 7);
  assert.deepEqual(again.map, res.map);
  assert.equal(count(db, "authored_receipts"), count(db, "authored_receipts"));
  assert.deepEqual(fingerprint(db), snap);

  // map comes from receipts only, roundtrip through export
  assert.deepEqual(rebuildMap(db, p), res.map);
  const rt = roundtrip(exportFromDb(db, p, res.map), p);
  assert.deepEqual(rt, { ok: true, records: 7, edges: 5 });
  // dates: created_at preserved; link did not distort updated_at
  const row = db
    .prepare("SELECT created_at, updated_at FROM authored_pages WHERE slug = 'synthetic-001'")
    .get();
  assert.equal(row.created_at, p.records.find((r) => r.slug === "synthetic-001").createdAt);
  db.close();
});

test("determinism: same manifest, same request ids, byte-identical map shape", async () => {
  const a = plan(),
    b = plan();
  assert.deepEqual(
    a.records.map((r) => r.createCmd.requestId),
    b.records.map((r) => r.createCmd.requestId),
  );
  assert.deepEqual(
    a.edges.map((e) => e.cmd.requestId),
    b.edges.map((e) => e.cmd.requestId),
  );
  const c = plan(syntheticManifest(), { importId: "other" });
  assert.notEqual(a.records[0].createCmd.requestId, c.records[0].createCmd.requestId);
  assert.match(
    a.records[0].createCmd.requestId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("failure mid-import rolls back everything; a rerun then succeeds", async () => {
  const { db } = await freshDb("fail");
  seedUnrelated(db);
  const p = plan();
  const snap = fingerprint(db);
  for (const n of [1, 6, 12, 18, 21]) {
    assert.throws(
      () =>
        run(db, p, {
          commit: true,
          onStep: (i) => {
            if (i === n) throw new Error("boom");
          },
        }),
      /boom/,
    );
    assert.deepEqual(fingerprint(db), snap, `rolled back at step ${n}`);
    assert.equal(count(db, "authored_pages"), 2);
    assert.equal(count(db, "authored_receipts"), 3);
  }
  assert.equal(run(db, p, { commit: true }).committed, true);
  db.close();
});

test("collision with an unrelated page fails safe; skip mode leaves it alone", async () => {
  const { db } = await freshDb("collide");
  const owner = { id: "owner", owner: true, namespaces: [], write: true };
  deps.applyAuthoredCommand(
    db,
    owner,
    {
      op: "create",
      requestId: "44444444-4444-4444-8444-444444444444",
      namespace: "sample-ns",
      slug: "synthetic-004",
      title: "Mine",
      markdown: "keep",
    },
    true,
  );
  const p = plan();
  const snap = fingerprint(db);
  assert.throws(() => run(db, p, { commit: true }), /COLLISION/);
  assert.deepEqual(fingerprint(db), snap);
  const r = run(db, p, { commit: true, onExisting: "skip" });
  assert.equal(r.stats.skippedExisting, 1);
  const kept = db
    .prepare("SELECT title, revision FROM authored_pages WHERE slug = 'synthetic-004'")
    .get();
  assert.deepEqual({ ...kept }, { title: "Mine", revision: 1 });
  db.close();
});

test("an imported page edited afterwards is never overwritten; replay still succeeds", async () => {
  const { db } = await freshDb("edited");
  const p = plan();
  const first = run(db, p, { commit: true });
  const target = first.map.records.find((r) => r.key.endsWith("007"));
  const owner = { id: "owner", owner: true, namespaces: [], write: true };
  deps.applyAuthoredCommand(
    db,
    owner,
    {
      op: "patch",
      requestId: "55555555-5555-4555-8555-555555555555",
      id: target.id,
      expectedRevision: target.revision,
      title: "Edited by hand",
    },
    true,
  );
  const again = run(db, p, { commit: true });
  assert.equal(again.verification.counts.editedSince, 1);
  assert.equal(
    db.prepare("SELECT title FROM authored_pages WHERE id = ?").get(target.id).title,
    "Edited by hand",
  );
  assert.deepEqual(again.map, first.map);
  db.close();
});

test("changed manifest content for an already-imported step is refused (digest conflict)", async () => {
  const { db } = await freshDb("changed");
  run(db, plan(), { commit: true });
  const m = syntheticManifest();
  m.recs[0].markdown = "different body";
  const snap = fingerprint(db);
  assert.throws(
    () => run(db, plan(m), { commit: true }),
    /requestId was already used|VERIFY|CONFLICT/,
  );
  assert.deepEqual(fingerprint(db), snap);
  db.close();
});

test("manifest validation rejects bad input with line numbers only", () => {
  const bad = (mut, re) => {
    const m = syntheticManifest();
    mut(m);
    assert.throws(() => plan(m), re);
  };
  bad((m) => (m.recs[1].slug = m.recs[0].slug), /duplicate namespace\+slug/);
  bad((m) => (m.recs[1].key = m.recs[0].key), /duplicate record key/);
  bad((m) => (m.recs[0].markdown = ""), /store validation/);
  bad((m) => (m.recs[0].markdown = "x".repeat(65537)), /store validation/);
  bad((m) => (m.recs[0].title = "t".repeat(201)), /store validation/);
  bad((m) => (m.recs[0].slug = "Bad_Slug"), /store validation/);
  bad(
    (m) =>
      (m.recs[0].metadata = { origin: "cbrain", sourceKey: m.recs[0].key, big: "x".repeat(9000) }),
    /store validation/,
  );
  bad((m) => (m.recs[0].metadata.sourceKey = "other"), /sourceKey/);
  bad((m) => (m.recs[0].kind = "weird"), /unknown kind/);
  bad((m) => m.edges.push({ ...m.edges[0], key: "e-dup" }), /duplicate active edge/);
  bad((m) => (m.edges[0].to = "missing"), /does not reference/);
  bad((m) => (m.edges[0].to = m.edges[0].from), /self edge/);
  bad((m) => (m.edges[1].validTo = "2025-01-01"), /store validation/);
  bad((m) => (m.recs[2].occurredOn = undefined), /store validation/); // journal needs a day
  try {
    plan(
      (() => {
        const m = syntheticManifest();
        m.recs[0].markdown = "SECRET-CONTENT-XYZ".repeat(5000);
        return m;
      })(),
    );
  } catch (e) {
    assert.ok(!String(e.message).includes("SECRET-CONTENT"), "errors must not echo content");
  }
});

test("non-owner namespace grants cannot read imported pages; owner can", async () => {
  const { db } = await freshDb("vis");
  const r = run(db, plan(), { commit: true });
  const id = r.map.records[0].id;
  assert.throws(
    () =>
      deps.readAuthored(
        db,
        { id: "g", owner: false, namespaces: ["sample-ns"], write: true },
        { op: "get", id },
        true,
      ),
    /NOT_FOUND/,
  );
  const list = deps.readAuthored(
    db,
    { id: "g", owner: false, namespaces: ["sample-ns"], write: true },
    { op: "list", namespace: "sample-ns" },
    true,
  );
  assert.equal(list.pages.length, 0);
  assert.equal(
    deps.readAuthored(db, IMPORT_ACTOR, { op: "get", id }, true).page.visibility,
    "owner",
  );
  db.close();
});

test("tampering is caught by verification", async () => {
  const { db } = await freshDb("tamper");
  const p = plan();
  const r = run(db, p, { commit: true });
  db.prepare("UPDATE authored_edges SET label = 'zzz' WHERE request_id = ?").run(
    p.edges[0].cmd.requestId,
  );
  assert.throws(() => verifyAll(db, deps, p, r.map), /edge_mismatch/);
  db.close();
});

test("manifest files load with a digest and reject malformed input", () => {
  const dir = join(tmp, "manifest");
  mkdirSync(dir);
  const m = writeManifest(dir);
  const recs = loadNdjson(m.records);
  assert.equal(recs.rows.length, 7);
  assert.match(recs.digest, /^[0-9a-f]{64}$/);
  const p = buildPlan(recs.rows, loadNdjson(m.edges).rows, deps);
  assert.equal(p.records.length, 7);
  writeFileSync(join(dir, "bad.ndjson"), '{"a":1}\n\n');
  assert.throws(() => loadNdjson(join(dir, "bad.ndjson")), /MANIFEST_SYNTAX/);
  writeFileSync(join(dir, "bom.ndjson"), "\ufeff{}\n");
  assert.throws(() => loadNdjson(join(dir, "bom.ndjson")), /MANIFEST_ENCODING/);
});

test("the importer source has no network, process or database-selection capability", () => {
  const src = readFileSync(new URL("./importer.mjs", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((x) => x[1]).sort();
  assert.deepEqual(imports, ["node:crypto", "node:fs"]);
  assert.doesNotMatch(src, /fetch\(|child_process|node:net|node:http|process\.env|writeFileSync/);
});

test("defaults keep command identity: actor, salt, reason and request ids are stable", () => {
  assert.equal(IMPORT_ACTOR.id, "owner:cbrain-import");
  assert.equal(IMPORT_SALT, "cbrain-import/v1");
  // Pinned values: a change here breaks replay against receipts written by earlier runs.
  assert.equal(requestIdFor("cbrain", "rec", "k1", "0"), "695bbc91-5ff5-5c65-a5c1-03c629149117");
  assert.equal(requestIdFor("cbrain", "rec", "k1", "1"), "e707b19e-3136-5190-aaa1-46e7d094d702");
  assert.equal(requestIdFor("cbrain", "arc", "k1"), "9d01350c-d59d-5205-b6e0-74b1283cb2a6");
  assert.equal(requestIdFor("cbrain", "edge", "e1"), "582a2326-7d23-5cfb-aa1f-ca4004e2c4a6");
  const p = plan();
  assert.equal(p.actor.id, IMPORT_ACTOR.id);
  assert.equal(
    p.records[0].createCmd.requestId,
    requestIdFor("cbrain", "rec", p.records[0].key, "0"),
  );
  assert.equal(p.records[0].createCmd.reason, "cbrain import: create");
});

test("actor, salt, reason and origin options select the command identity end to end", async () => {
  const { db } = await freshDb("identity");
  const m = syntheticManifest();
  for (const r of m.recs) r.metadata.origin = "other";
  const opts = {
    actorId: "owner:custom-import",
    salt: "custom/v9",
    reasonPrefix: "custom import",
    importId: "custom",
    origin: "other",
  };
  const p = plan(m, opts);
  const def = plan();
  assert.equal(p.actor.id, "owner:custom-import");
  assert.equal(p.records[0].createCmd.reason, "custom import: create");
  assert.notEqual(p.records[0].createCmd.requestId, def.records[0].createCmd.requestId);
  const done = run(db, p, { commit: true });
  assert.equal(count(db, "authored_receipts") > 0, true);
  assert.equal(
    db
      .prepare("SELECT count(*) c FROM authored_receipts WHERE actor_id <> ?")
      .get("owner:custom-import").c,
    0,
  );
  const again = run(db, p, { commit: true });
  assert.equal(again.stats.recordsCreated, 0);
  assert.deepEqual(again.map, done.map);
  assert.deepEqual(rebuildMap(db, p), done.map);
  verifyAll(db, deps, p, done.map);
});
