// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { access, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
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

let stateDir: string;

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "omnesis-setup-lifecycle-"));
});

afterEach(async () => {
  vi.useRealTimers();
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

describe("cleanup of an older attempt", () => {
  test("leaves a newer unclaimed request to run", async () => {
    const first = await arm();
    const next = await arm();
    // Awaited so that an asynchronous cleanup has finished before we look.
    await Promise.resolve(cancelSetupRequest(stateDir, first.id));
    await expect(access(join(stateDir, "request.json"))).resolves.toBeUndefined();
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
    for (const name of [`receipt-${first.id}.json`, `canceled-${first.id}`]) {
      await utimes(join(stateDir, name), old, old);
    }
    await arm();
    expect((await readdir(stateDir)).filter((name) => name.includes(first.id))).toEqual([]);
  });
});
