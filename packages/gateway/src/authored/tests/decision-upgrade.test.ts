// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabase, openReadOnlyDatabase } from "../../db.js";
import { KEYED_MIGRATIONS } from "../../data/keyed-migrations.js";
import { directWriteGate } from "../../write-gate.js";
import { readAuthored } from "../store/repository.js";
import { create, EDITOR, OUTSIDER, OWNER, READER } from "./helpers.js";
import type { Db } from "../../data/types.js";
import type { AuthoredCommand } from "../domain/types.js";

// Two keys the upstream merge added. Rolling them back on a closed database
// stands in for a pre-merge install, so reopening applies upstream migrations.
const UPSTREAM = [
  ["2026-12-27-knowledge-decision-batch", "knowledge_decision_batch"],
  ["2026-12-28-discovery-admission-counts", "knowledge_work_admission"],
] as const;
const ORIGINAL = "Run inference on owned hardware; no prompts leave the network.";
const EDITED = "Run inference on owned hardware; the cloud fallback costs more than the GPUs.";

let dir: string;
let path: string;
const open: Db[] = [];
beforeEach(() => {
  vi.stubEnv("OMNESIS_AUTHORED", "1");
  dir = mkdtempSync(join(tmpdir(), "omnesis-decision-upgrade-"));
  path = join(dir, "gateway.db");
});
afterEach(() => {
  for (const db of open.splice(0)) if (db.open) db.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function reopen(): Db {
  const db = createDatabase(path);
  open.push(db);
  return db;
}

/** Every authored row, in a stable order, so any change shows as a diff. */
function authoredRows(db: Db): Record<string, unknown[]> {
  const all = (sql: string) => db.prepare(sql).all();
  return {
    pages: all("SELECT * FROM authored_pages ORDER BY id"),
    revisions: all("SELECT * FROM authored_revisions ORDER BY page_id, revision"),
    receipts: all("SELECT * FROM authored_receipts ORDER BY actor_id, request_id"),
    events: all("SELECT * FROM authored_events ORDER BY seq"),
  };
}

function history(db: Db, id: string) {
  return db
    .prepare(
      "SELECT revision, op, actor_id AS actor, reason, markdown, reverted_from AS revertedFrom FROM authored_revisions WHERE page_id = ? ORDER BY revision",
    )
    .all(id);
}

const step = (op: AuthoredCommand["op"], id: string, extra: Partial<AuthoredCommand>) =>
  ({ op, requestId: randomUUID(), id, ...extra }) as AuthoredCommand;

/** The Brain's own wiki writer ops: generate, rebuild, invalidate, retire, wipe notes. */
async function brainMaintenance(db: Db, id: string): Promise<void> {
  const gate = directWriteGate(db);
  const doc = `${id}-source`;
  db.prepare(
    "INSERT INTO documents(id,provider_id,source_id,external_id,title,content,content_hash,metadata,source_created_at,source_updated_at,ingested_at,updated_at) VALUES(?,'synthetic','synthetic',?,'GPU budget','Inference runs on two GPUs.','h1','{}','2026-01-01','2026-01-01','2026-01-01','2026-01-01')",
  ).run(doc, doc);
  const page = (expectedRevision: number, markdown: string) => ({
    id,
    kind: "wiki" as const,
    title: "Inference overview",
    expectedRevision,
    markdown,
    inputVersions: { [`source:${doc}`]: "h1" },
  });
  await gate["knowledge.save"](
    page(0, `<claim id="gpu" refs="source:${doc}">Inference runs on GPUs.</claim>`),
    10,
  );
  await gate["knowledge.save"](
    page(1, `<claim id="gpu" refs="source:${doc}">Inference runs on two GPUs.</claim>`),
    20,
  );
  await gate["knowledge.sourceChanged"]({ documentId: doc, contentHash: "h2" }, 30);
  await gate["knowledge.advanceCascade"](100, 40);
  const head = db
    .prepare<[string], { revision: number }>("SELECT revision FROM knowledge_nodes WHERE id = ?")
    .get(id)!;
  await gate["knowledge.retire"](
    { id, expectedRevision: head.revision, reason: "Its source changed." },
    undefined,
    50,
  );
  await gate.wipeCognitionNotes(60);
  const retired = db
    .prepare<[string], { fields_json: string }>(
      "SELECT fields_json FROM knowledge_nodes WHERE id = ?",
    )
    .get(id)!;
  expect(JSON.parse(retired.fields_json)).toMatchObject({ withdrawn: true });
}

describe("an authored decision survives Brain maintenance and an upstream upgrade", () => {
  it("keeps the original, the edit, their authors and reasons; refuses stale writes; reverts", async () => {
    let db = reopen();
    let gate = directWriteGate(db);
    const { page } = await gate.writeAuthored(
      OWNER,
      create({ markdown: ORIGINAL, reason: "Owner recorded the decision." }),
    );
    await gate.writeAuthored(
      EDITOR,
      step("patch", page.id, {
        expectedRevision: 1,
        markdown: EDITED,
        reason: "Rationale updated after the cost review.",
      }),
    );
    const before = authoredRows(db);

    await brainMaintenance(db, "inference-overview");
    expect(authoredRows(db)).toEqual(before);

    for (const [key, index] of UPSTREAM) {
      db.prepare("DELETE FROM applied_migrations WHERE key = ?").run(key);
      db.exec(`DROP INDEX ${index}`);
    }
    db.close();

    db = reopen();
    gate = directWriteGate(db);
    const applied = new Set(
      db
        .prepare<[], { key: string }>("SELECT key FROM applied_migrations")
        .all()
        .map((r) => r.key),
    );
    for (const m of KEYED_MIGRATIONS) expect(applied).toContain(m.key);
    for (const [, index] of UPSTREAM)
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(index)).toBeTruthy();
    expect(authoredRows(db)).toEqual(before);
    expect(history(db, page.id)).toEqual([
      {
        revision: 1,
        op: "create",
        actor: "owner",
        reason: "Owner recorded the decision.",
        markdown: ORIGINAL,
        revertedFrom: null,
      },
      {
        revision: 2,
        op: "patch",
        actor: "editor",
        reason: "Rationale updated after the cost review.",
        markdown: EDITED,
        revertedFrom: null,
      },
    ]);

    // A second authorized agent reads through its own read-only connection.
    const peer = openReadOnlyDatabase(path);
    open.push(peer);
    const seen = readAuthored(peer, READER, { op: "history", id: page.id });
    expect("pages" in seen && seen.pages.map((p) => [p.revision, p.markdown])).toEqual([
      [2, EDITED],
      [1, ORIGINAL],
    ]);
    expect(() => readAuthored(peer, OUTSIDER, { op: "get", id: page.id })).toThrow(
      /AUTHORED_NOT_FOUND/,
    );
    await expect(
      gate.writeAuthored(READER, step("patch", page.id, { expectedRevision: 2, markdown: "x" })),
    ).rejects.toMatchObject({ code: "AUTHORED_FORBIDDEN" });

    // An edit based on the original is stale and changes nothing.
    await expect(
      gate.writeAuthored(EDITOR, step("patch", page.id, { expectedRevision: 1, markdown: "x" })),
    ).rejects.toMatchObject({ code: "AUTHORED_CONFLICT" });
    expect(authoredRows(db)).toEqual(before);

    const reverted = await gate.writeAuthored(
      OWNER,
      step("revert", page.id, {
        expectedRevision: 2,
        targetRevision: 1,
        reason: "Back to the original rationale.",
      }),
    );
    expect(reverted.page).toMatchObject({ revision: 3, markdown: ORIGINAL });
    expect(history(db, page.id).at(-1)).toEqual({
      revision: 3,
      op: "revert",
      actor: "owner",
      reason: "Back to the original rationale.",
      markdown: ORIGINAL,
      revertedFrom: 1,
    });
    expect(readAuthored(peer, READER, { op: "get", id: page.id })).toMatchObject({
      page: { revision: 3, markdown: ORIGINAL },
    });

    // Brain maintenance after the revert still leaves every authored row alone.
    const afterRevert = authoredRows(db);
    await brainMaintenance(db, "inference-overview-after-revert");
    expect(authoredRows(db)).toEqual(afterRevert);
  });
});
