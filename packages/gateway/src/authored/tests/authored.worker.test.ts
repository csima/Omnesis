// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createDatabase, openReadOnlyDatabase } from "../../db.js";
import { Scheduler } from "../../scheduler/scheduler.js";
import { WriterTaskRunner } from "../../scheduler/runners/writer.js";
import { writeGateFromScheduler } from "../../scheduler/write-ops.js";
import { AuthoredError } from "../domain/errors.js";
import { readAuthored } from "../store/repository.js";
import { create, EDITOR, OWNER, READER } from "./helpers.js";
import type { WriteGate } from "../../write-gate.js";

const WORKER_URL = new URL("../../workers/writer-worker.ts", import.meta.url);
const LOADER_URL = new URL("../../workers/register-tsx.mjs", import.meta.url).href;

let dir: string;
let scheduler: Scheduler;
let gate: WriteGate;

async function boot(): Promise<void> {
  const dbPath = join(dir, "gateway.db");
  createDatabase(dbPath).close();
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
});
