// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/** Mounted admin route with real stores; all fixture data is invented. */
import Database from "better-sqlite3";
import { Hono } from "hono";
import { afterEach, beforeEach, expect, test } from "vitest";
import { Scope, TokenId } from "@omnesis/types";
import { WatchStateStore } from "@omnesis/watch";
import { runSchemaSetup } from "../../data/schema.js";
import { WatchDefinitionStore, watchDefinitionSha256 } from "../../watch/definitions.js";
import { buildOntologySnapshot } from "../../watch/ontology.js";
import { WriteLease } from "../../watch/write-lease.js";
import { HttpError, errorResponse } from "../errors.js";
import { mountWatchMatchingRoutes } from "./watch-matching.js";
import type { Db } from "../../data/types.js";
import type { EncryptedSqliteDatabase } from "../../sqlite-encryption.js";
import type { AppEnv } from "./types.js";

let db: Db;
let watchDb: EncryptedSqliteDatabase;
let definitions: WatchDefinitionStore;
let app: Hono<AppEnv>;
let lease: WriteLease;
let leaseTurns: number;
let beforeLease: (() => void) | undefined;
let original: { watch: any };

beforeEach(async () => {
  db = new Database(":memory:") as unknown as Db;
  runSchemaSetup(db);
  db.prepare(
    `INSERT INTO source_document_profiles (source_type, profile_json, published_at)
    VALUES ('gmail', ?, 0)`,
  ).run(JSON.stringify({ documentTypes: ["email"], personRoles: [], metadataFields: [] }));
  watchDb = new Database(":memory:") as unknown as EncryptedSqliteDatabase;
  definitions = new WatchDefinitionStore(watchDb);
  WatchStateStore.on(watchDb, ":memory:");
  watchDb
    .prepare("INSERT INTO consumer_cursor (watch_id, last_seq) VALUES ('watch-test', 123)")
    .run();
  watchDb
    .prepare("INSERT INTO wake_counts (watch_id, day, sent) VALUES ('watch-test', '2026-01-01', 9)")
    .run();
  watchDb
    .prepare(
      "INSERT INTO timers (watch_id,node_id,key_hash,instance,kind,key_json,due_at_ms) VALUES ('watch-test','prior-node','key',0,'deadline','[]',123456)",
    )
    .run();
  const ontology = { db, analyticsDb: null, semanticallyIndexed: () => true };
  original = {
    watch: {
      name: "fictional-watch",
      delivery: {
        kind: "agent-wake",
        integration: "fictional-agent",
        instruction: "Handle the fictional arrival.",
        bindings: { watch: "watch-test" },
      },
      firing_policy: "stays_active",
      ontology_fingerprint: (await buildOntologySnapshot(ontology)).fingerprint,
      nodes: [
        {
          id: "mail",
          type: "source.document_event",
          filter: { source: "gmail", documentType: "email", event: ["created"] },
          output_map: { doc_id: "$e.docId" },
        },
      ],
      sink: { input: "mail", output_map: { doc_id: "$n.mail.doc_id" } },
    },
  };
  definitions.put({
    id: "watch-test",
    name: "fictional-watch",
    status: "paused",
    dsl: original,
    addedAt: "2026-01-01T00:00:00Z",
    fromSeq: 42,
    note: "operator hold",
    compileRunId: "compile-test",
    requestKey: "request-test",
    referenceDigest: null,
  });
  definitions.put({
    id: "watch-other",
    name: "other",
    status: "active",
    dsl: original,
    addedAt: "2026-01-01T00:00:00Z",
    fromSeq: 0,
    note: null,
    compileRunId: null,
    requestKey: null,
    referenceDigest: null,
  });
  leaseTurns = 0;
  beforeLease = undefined;
  lease = new WriteLease();
  const run = lease.run.bind(lease);
  lease.run = <T>(work: () => Promise<T>) => {
    leaseTurns++;
    beforeLease?.();
    return run(work);
  };
  app = new Hono<AppEnv>();
  app.onError((error, c) =>
    error instanceof HttpError ? errorResponse(c, error) : c.json({ error: String(error) }, 500),
  );
  app.use("*", async (c, next) => {
    if (c.req.header("authorization"))
      c.set("auth", {
        authMethod: "bearer",
        deviceId: null,
        tokenId: TokenId("00000000-0000-4000-8000-000000000001"),
        scopes: [Scope(c.req.header("authorization") === "admin" ? "admin" : "read")],
      });
    await next();
  });
  mountWatchMatchingRoutes(app, { definitions, ontology, writes: lease });
});
afterEach(() => {
  watchDb.close();
  db.close();
});

function nodes() {
  const result = structuredClone(original.watch.nodes);
  result[0].filter.event = ["created", "updated"];
  return result;
}
function body() {
  return { expectedDefinitionSha256: watchDefinitionSha256(original), nodes: nodes() };
}
function request(payload: unknown = body(), auth: string | null = "admin") {
  return app.request("/admin/watch/watches/watch-test/matching", {
    method: "PUT",
    headers: { "content-type": "application/json", ...(auth ? { authorization: auth } : {}) },
    body: JSON.stringify(payload),
  });
}
function runtimeRows() {
  return [
    "consumer_cursor",
    "timers",
    "wake_counts",
    "watch_state",
    "node_cells",
    "pending_nominations",
    "pending_index",
    "watch_firings",
    "watch_deliveries",
  ].map((table) => watchDb.prepare(`SELECT * FROM ${table}`).all());
}

test("changes matching and its ontology proof atomically, preserving identity, state and other watches", async () => {
  const before = definitions.get("watch-test")!;
  const other = definitions.get("watch-other");
  const runtime = runtimeRows();
  const main = db.serialize();
  const res = await request();
  expect(res.status, await res.clone().text()).toBe(200);
  const after = definitions.get("watch-test")!;
  expect(after).toEqual({
    ...before,
    dsl: { watch: { ...original.watch, nodes: nodes() } },
    referenceDigest: expect.any(String),
    referenceEntries: expect.any(Array),
  });
  expect(runtimeRows()).toEqual(runtime);
  expect(db.serialize()).toEqual(main);
  expect(definitions.get("watch-other")).toEqual(other);
  expect(leaseTurns).toBe(1);
  expect(
    watchDb
      .prepare(
        "SELECT before_sha256,after_sha256,reference_digest,actor_token_id FROM watch_matching_updates",
      )
      .all(),
  ).toEqual([
    {
      before_sha256: watchDefinitionSha256(original),
      after_sha256: watchDefinitionSha256(after.dsl),
      reference_digest: after.referenceDigest,
      actor_token_id: "00000000-0000-4000-8000-000000000001",
    },
  ]);
});
test("requires admin authority", async () => {
  expect((await request(body(), null)).status).toBe(401);
  expect((await request(body(), "read")).status).toBe(403);
  expect(definitions.get("watch-test")?.dsl).toEqual(original);
  expect(leaseTurns).toBe(0);
});
test("rejects a stale hash before validation and inside the lease", async () => {
  expect((await request({ ...body(), expectedDefinitionSha256: "0".repeat(64) })).status).toBe(409);
  beforeLease = () => definitions.setDelivery("watch-test", { kind: "omnesis-notify" });
  expect((await request()).status).toBe(409);
  expect((definitions.get("watch-test")?.dsl as typeof original).watch.nodes).toEqual(
    original.watch.nodes,
  );
  expect(watchDb.prepare("SELECT * FROM watch_matching_updates").all()).toEqual([]);
});
test("does not resurrect a watch removed while waiting for its write turn", async () => {
  beforeLease = () => {
    definitions.remove("watch-test");
  };
  expect((await request()).status).toBe(404);
  expect(definitions.get("watch-test")).toBeNull();
});
test("rejects changes to fields outside matching nodes", async () => {
  expect((await request({ ...body(), delivery: { kind: "omnesis-notify" } })).status).toBe(400);
  expect((await request({ ...body(), status: "active" })).status).toBe(400);
});
test("rejects stateful replacement and existing stateful graphs", async () => {
  const stateful = {
    id: "mail",
    type: "stateful.wait",
    inputs: { mail: { role: "arm" } },
    duration: "5m",
    on_collision: "reset",
  };
  expect((await request({ ...body(), nodes: [stateful] })).status).toBe(400);
  original.watch.nodes = [stateful];
  definitions.put({ ...definitions.get("watch-test")!, dsl: original });
  expect(
    (
      await request({
        expectedDefinitionSha256: watchDefinitionSha256(original),
        nodes: [stateful],
      })
    ).status,
  ).toBe(400);
  expect(leaseTurns).toBe(0);
});
test("rejects node identity changes and asynchronous recall", async () => {
  const replacement = nodes();
  replacement[0].id = "different";
  expect((await request({ ...body(), nodes: replacement })).status).toBe(400);
  const recalled = nodes();
  recalled[0].recall = { lexical: { terms: ["fictional"], match: "token", exact: true } };
  expect((await request({ ...body(), nodes: recalled })).status).toBe(400);
});
test("rejects ontology-invalid matching without modifying the definition", async () => {
  const replacement = nodes();
  replacement[0].filter.documentType = "unknown";
  expect((await request({ ...body(), nodes: replacement })).status).toBe(400);
  expect(definitions.get("watch-test")?.dsl).toEqual(original);
});
test("audit failure rolls back both definition and ontology proof", async () => {
  const before = definitions.get("watch-test");
  watchDb.exec(
    "CREATE TRIGGER reject_audit BEFORE INSERT ON watch_matching_updates BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
  );
  expect((await request()).status).toBe(500);
  expect(definitions.get("watch-test")).toEqual(before);
  expect(watchDb.prepare("SELECT * FROM watch_matching_updates").all()).toEqual([]);
});
test("refuses an outer transaction instead of acknowledging an uncommitted edit", async () => {
  watchDb.exec("BEGIN");
  try {
    expect((await request()).status).toBe(500);
  } finally {
    watchDb.exec("ROLLBACK");
  }
  expect(definitions.get("watch-test")?.dsl).toEqual(original);
});

test("preserves a status transition made while validation was in flight", async () => {
  beforeLease = () => definitions.setStatus("watch-test", "retired", "finished meanwhile");
  expect((await request()).status).toBe(200);
  expect(definitions.get("watch-test")).toMatchObject({
    status: "retired",
    note: "finished meanwhile",
  });
});
