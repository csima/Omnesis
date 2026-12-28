// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDatabase, openReadOnlyDatabase } from "../../db.js";
import { Scheduler } from "../../scheduler/scheduler.js";
import { WriterTaskRunner } from "../../scheduler/runners/writer.js";
import { writeGateFromScheduler } from "../../scheduler/write-ops.js";
import { AUTHORED_GRANTS_FILE } from "../access/grants.js";
import { isAuthoredAccessChanged } from "../access/errors.js";
import { AuthoredError } from "../domain/errors.js";
import { readAuthored } from "../store/repository.js";
import { create, EDITOR, OWNER, READER } from "./helpers.js";
import type { AuthoredWriteAuthority } from "../access/writer.js";
import type { WriteGate } from "../../write-gate.js";

const WORKER_URL = new URL("../../workers/writer-worker.ts", import.meta.url);
const LOADER_URL = new URL("../../workers/register-tsx.mjs", import.meta.url).href;

let dir: string;
let scheduler: Scheduler;
let gate: WriteGate;

async function boot(seed?: string): Promise<void> {
  const dbPath = join(dir, "gateway.db");
  const db = createDatabase(dbPath);
  if (seed) db.exec(seed);
  db.close();
  scheduler = new Scheduler({ enablePreemption: false });
  scheduler.registerRunner(
    new WriterTaskRunner({
      gatewayDbPath: dbPath,
      journalMode: "WAL",
      heartbeatIntervalMs: 1000,
      heartbeatWarnGapMs: 10000,
      workerUrl: WORKER_URL,
      workerExecArgv: ["--import", LOADER_URL],
    }),
  );
  await scheduler.start();
  gate = writeGateFromScheduler(scheduler);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omnesis-authored-worker-"));
});
afterEach(async () => {
  await scheduler?.dispose();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("authored commands through the real writer worker", () => {
  test("commit, replay, conflict and access errors keep their public codes", async () => {
    vi.stubEnv("OMNESIS_AUTHORED", "1");
    await boot();
    const command = create();
    const first = await gate.writeAuthored(EDITOR, command);
    expect(first).toMatchObject({ replayed: false, page: { revision: 1 } });
    const retry = await gate.writeAuthored(EDITOR, command);
    expect(retry).toEqual({ page: first.page, replayed: true });

    const edit = {
      op: "patch" as const,
      requestId: randomUUID(),
      id: first.page.id,
      expectedRevision: 1,
      markdown: "Edited.",
    };
    expect((await gate.writeAuthored(OWNER, edit)).page.revision).toBe(2);

    const stale = await gate
      .writeAuthored(OWNER, { ...edit, requestId: randomUUID(), markdown: "Stale." })
      .catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(AuthoredError);
    expect(stale).toMatchObject({ code: "AUTHORED_CONFLICT" });

    await expect(
      gate.writeAuthored(READER, { ...edit, requestId: randomUUID(), expectedRevision: 2 }),
    ).rejects.toMatchObject({ code: "AUTHORED_FORBIDDEN" });
    await expect(
      gate.writeAuthored(OWNER, { op: "create", requestId: "bad" }),
    ).rejects.toMatchObject({ code: "AUTHORED_INVALID" });
    await expect(
      gate.writeAuthored(OWNER, { ...edit, requestId: randomUUID(), id: "nope" }),
    ).rejects.toMatchObject({ code: "AUTHORED_NOT_FOUND" });

    const reader = openReadOnlyDatabase(join(dir, "gateway.db"));
    try {
      const { pages } = readAuthored(reader, READER, { op: "history", id: first.page.id }) as {
        pages: { revision: number; markdown: string }[];
      };
      expect(pages.map((p) => p.revision)).toEqual([2, 1]);
      expect(pages[0]!.markdown).toBe("Edited.");
    } finally {
      reader.close();
    }
  });

  test("two racing writers on one base: one winner, one conflict", async () => {
    vi.stubEnv("OMNESIS_AUTHORED", "1");
    await boot();
    const { page } = await gate.writeAuthored(OWNER, create());
    const attempt = (markdown: string) =>
      gate.writeAuthored(OWNER, {
        op: "patch",
        requestId: randomUUID(),
        id: page.id,
        expectedRevision: 1,
        markdown,
      });
    const results = await Promise.allSettled([attempt("A"), attempt("B")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ code: "AUTHORED_CONFLICT" });
  });

  test("stays off unless the process booted with OMNESIS_AUTHORED=1", async () => {
    vi.stubEnv("OMNESIS_AUTHORED", "");
    await boot();
    await expect(gate.writeAuthored(OWNER, create())).rejects.toMatchObject({
      code: "AUTHORED_FORBIDDEN",
    });
  });

  test("an agent's authority crosses to the writer, which refuses it once revoked", async () => {
    vi.stubEnv("OMNESIS_AUTHORED", "1");
    const now = Date.now();
    await boot(`
      INSERT INTO access_principals (id, name, kind, created_at, updated_at)
      VALUES ('principal-1', 'Fictional principal', 'interactive', ${now}, ${now});
      INSERT INTO access_grants (id, principal_id, name, created_at, updated_at)
      VALUES ('grant-1', 'principal-1', 'Fictional grant', ${now}, ${now});
      INSERT INTO access_grant_capabilities
        (grant_id, capability, source_mode, source_ids, release_mode, policy_family_id)
      VALUES ('grant-1', 'direct', 'all', '[]', NULL, NULL);
      INSERT INTO principal_credentials
        (id, grant_id, oauth_client_id, kind, status, label, created_at)
      VALUES ('credential-1', 'grant-1', 'client-1', 'interactive', 'active', 'Fictional client', ${now});
      INSERT INTO oauth_access_tokens
        (id, credential_id, token_hash, audience, scope, grant_revision, created_at, expires_at)
      VALUES ('access-1', 'credential-1', 'fictional-hash', 'https://gateway.example/mcp',
        'omnesis:access', 1, ${now}, ${now + 600_000});
    `);
    const grantsPath = join(dir, AUTHORED_GRANTS_FILE);
    const writeGrants = (revoked: boolean) => {
      writeFileSync(
        grantsPath,
        JSON.stringify({
          version: 1,
          grants: [
            {
              id: "g",
              principalId: "principal-1",
              namespaces: ["decisions"],
              operations: ["create", "patch"],
              revoked,
            },
          ],
        }),
      );
      chmodSync(grantsPath, 0o600);
    };
    writeGrants(false);
    const agent = { id: "mcp:principal-1", owner: false, namespaces: ["decisions"], write: true };
    const authority = (operation: "create" | "patch"): AuthoredWriteAuthority => ({
      configDir: dir,
      operation,
      caller: { kind: "connection", principalId: "principal-1" },
      connection: {
        accessTokenId: "access-1",
        principalId: "principal-1",
        grantId: "grant-1",
        grantRevision: 1,
        credentialId: "credential-1",
        oauthClientId: "client-1",
        capability: "direct",
      },
    });

    const { page } = await gate.writeAuthored(agent, create(), authority("create"));
    expect(page.revision).toBe(1);
    const patch = (title: string) => ({
      op: "patch" as const,
      requestId: randomUUID(),
      id: page.id,
      expectedRevision: 1,
      title,
    });

    writeGrants(true);
    const refusedByGrant = await gate
      .writeAuthored(agent, patch("After the grant"), authority("patch"))
      .catch((e: unknown) => e);
    expect(isAuthoredAccessChanged(refusedByGrant)).toBe(true);

    writeGrants(false);
    const ledger = new Database(join(dir, "gateway.db"));
    try {
      ledger.pragma("busy_timeout = 5000");
      ledger.exec(`UPDATE oauth_access_tokens SET revoked_at = ${Date.now()}`);
    } finally {
      ledger.close();
    }
    const refusedByToken = await gate
      .writeAuthored(agent, patch("After the token"), authority("patch"))
      .catch((e: unknown) => e);
    expect(isAuthoredAccessChanged(refusedByToken)).toBe(true);

    const reader = openReadOnlyDatabase(join(dir, "gateway.db"));
    try {
      const { pages } = readAuthored(reader, OWNER, { op: "history", id: page.id }) as {
        pages: unknown[];
      };
      expect(pages).toHaveLength(1);
    } finally {
      reader.close();
    }
  });
});
