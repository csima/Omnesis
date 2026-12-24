// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { mkdtemp, readdir, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  cancelSetupRequest,
  createSetupRequest,
  readSetupReceipt,
  runSetupRequest,
  type SetupPermissionProbe,
} from "./setup-permissions.js";

/** Lets a test stop a writer just before one of its atomic publications. */
const publication = vi.hoisted(() => ({
  before: undefined as undefined | ((temporary: string) => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (from: string, to: string) => {
      await publication.before?.(from);
      return fs.rename(from, to);
    },
  };
});

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "omnesis-setup-lifecycle-"));
});

afterEach(async () => {
  vi.useRealTimers();
  publication.before = undefined;
  await rm(stateDir, { recursive: true, force: true });
});

const TTL_MS = 60_000;

const arm = () => createSetupRequest({ stateDir, now: Date.now(), ttlMs: TTL_MS });

const expire = () => vi.setSystemTime(Date.now() + TTL_MS + 1);

function run(probes: SetupPermissionProbe[] | (() => Promise<SetupPermissionProbe[]>)) {
  const openSettings = vi.fn(async () => {});
  const result = runSetupRequest({
    stateDir,
    platform: "darwin",
    now: Date.now(),
    executable: "/fixture/node",
    probes,
    openSettings,
  });
  return { result, openSettings };
}

/** A refused probe that stays in flight until released. */
function heldProbe() {
  let release!: () => void;
  let enter!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const probe: SetupPermissionProbe = {
    scope: "fixture",
    probe: async () => {
      enter();
      await released;
      return { status: "denied" };
    },
  };
  return { probe, entered, release };
}

const readable: SetupPermissionProbe = {
  scope: "fixture",
  probe: async () => ({ status: "readable" }),
};

describe("a claimed attempt", () => {
  test("opens no Settings once it has expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await arm();
    const held = heldProbe();
    const attempt = run([held.probe]);
    await held.entered;
    expire();
    held.release();
    await attempt.result;
    expect(attempt.openSettings).not.toHaveBeenCalled();
  });

  test.each(["expired", "canceled", "superseded"] as const)(
    "starts no probe when it is %s while the providers load",
    async (how) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const request = await arm();
      const probe = vi.fn(async () => ({ status: "denied" as const }));
      let loaded!: () => void;
      let loading!: () => void;
      const entered = new Promise<void>((resolve) => (loading = resolve));
      const attempt = run(async () => {
        loading();
        await new Promise<void>((resolve) => (loaded = resolve));
        return [{ scope: "fixture", probe }];
      });
      await entered;
      if (how === "expired") expire();
      if (how === "canceled") cancelSetupRequest(stateDir, request.id);
      if (how === "superseded") await arm();
      loaded();
      await attempt.result;
      expect(probe).not.toHaveBeenCalled();
      expect(attempt.openSettings).not.toHaveBeenCalled();
    },
  );

  test("opens no Settings once it is canceled", async () => {
    const request = await arm();
    const held = heldProbe();
    const attempt = run([held.probe]);
    await held.entered;
    cancelSetupRequest(stateDir, request.id);
    held.release();
    await attempt.result;
    expect(attempt.openSettings).not.toHaveBeenCalled();
  });

  test("leaves a newer attempt's receipt in place when it finishes late", async () => {
    const first = await arm();
    const held = heldProbe();
    const old = run([held.probe]);
    await held.entered;
    const next = await arm();
    await run([readable]).result;
    held.release();
    await old.result;

    expect(old.openSettings).not.toHaveBeenCalled();
    expect((await readSetupReceipt(stateDir))?.requestId).toBe(next.id);
    expect((await readSetupReceipt(stateDir, next.id))?.sources[0]?.status).toBe("readable");
    expect((await readSetupReceipt(stateDir, first.id))?.sources[0]?.status).toBe("denied");
  });
});

/**
 * Hold the writer of `id` before its `nth` publication, if it makes that many.
 * `held` also settles when the writer finishes without ever getting there.
 */
async function writerHeldBefore(id: string, nth: number) {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => (enter = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let seen = 0;
  publication.before = async (temporary) => {
    const value = JSON.parse(await readFile(temporary, "utf8")) as { id?: string };
    if (value.id !== id || ++seen !== nth) return;
    enter();
    await released;
  };
  const done = createSetupRequest({ stateDir, now: Date.now(), ttlMs: TTL_MS, id });
  await Promise.race([entered, done]);
  return { done, release };
}

/** What one collector start does: the attempt it ran, and how often it probed. */
async function collectorStart() {
  const probe = vi.fn(async () => ({ status: "readable" as const }));
  const result = await run([{ scope: "fixture", probe }]).result;
  return { ran: result?.requestId ?? null, probes: probe.mock.calls.length };
}

describe("overlapping requests", () => {
  test.each([
    // Nothing of the older request is visible yet, so it is the last published.
    { nth: 1, runs: "older" },
    // A writer that has published once must not then displace a newer request.
    { nth: 2, runs: "newer" },
  ])(
    "exactly one runs when the older writer stalls before publication $nth",
    async ({ nth, runs }) => {
      const older = await writerHeldBefore("older", nth);
      await createSetupRequest({ stateDir, now: Date.now(), ttlMs: TTL_MS, id: "newer" });
      older.release();
      await older.done;
      expect(await collectorStart()).toEqual({ ran: runs, probes: 1 });
      expect(await collectorStart()).toEqual({ ran: null, probes: 0 });
    },
  );

  test("a request that has run does not run again when an earlier writer finishes late", async () => {
    const older = await writerHeldBefore("older", 2);
    await createSetupRequest({ stateDir, now: Date.now(), ttlMs: TTL_MS, id: "newer" });
    expect(await collectorStart()).toEqual({ ran: "newer", probes: 1 });
    older.release();
    await older.done;
    expect(await collectorStart()).toEqual({ ran: null, probes: 0 });
  });

  test("simultaneous writers on a real filesystem always leave one runnable request", async () => {
    const root = stateDir;
    for (let pair = 0; pair < 300; pair++) {
      stateDir = join(root, String(pair));
      await Promise.all(
        ["a", "b"].map((id) =>
          createSetupRequest({ stateDir, now: Date.now(), ttlMs: TTL_MS, id }),
        ),
      );
      const current = JSON.parse(await readFile(join(stateDir, "current.json"), "utf8")) as {
        id: string;
      };
      expect(await collectorStart()).toEqual({ ran: current.id, probes: 1 });
    }
    stateDir = root;
  }, 60_000);
});

describe("cleanup of an older attempt", () => {
  test("leaves a newer unclaimed request to run", async () => {
    const first = await arm();
    const next = await arm();
    cancelSetupRequest(stateDir, first.id);
    await expect(run([readable]).result).resolves.toMatchObject({ requestId: next.id });
  });

  test("withdraws its own unclaimed request", async () => {
    const request = await arm();
    cancelSetupRequest(stateDir, request.id);
    const probe = vi.fn(async () => ({ status: "denied" as const }));
    await expect(run([{ scope: "fixture", probe }]).result).resolves.toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  test("files of long-finished attempts are removed by a later request", async () => {
    const first = await arm();
    await run([readable]).result;
    cancelSetupRequest(stateDir, first.id);
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    for (const name of [
      `receipt-${first.id}.json`,
      `canceled-${first.id}`,
      `claimed-${first.id}`,
    ]) {
      await utimes(join(stateDir, name), old, old);
    }
    await arm();
    expect((await readdir(stateDir)).filter((name) => name.includes(first.id))).toEqual([]);
  });
});
