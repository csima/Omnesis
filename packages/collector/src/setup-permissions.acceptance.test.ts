import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

type Status = "readable" | "denied" | "unavailable";
type Request = { id: string; expiresAt: number };
type Result = {
  requestId: string;
  executable: string;
  sources: { scope: string; status: Status }[];
};
type Probe = { scope: string; probe: () => Promise<{ status: Status; content?: string }> };
type Contract = {
  createSetupRequest: (options: {
    stateDir: string;
    now: number;
    ttlMs: number;
  }) => Promise<Request>;
  runSetupRequest: (options: {
    stateDir: string;
    platform: "darwin" | "linux";
    now: number;
    executable: string;
    probes: Probe[];
    openSettings: () => Promise<void>;
  }) => Promise<Result | null>;
};

const modulePath = "./setup-permissions.js";
let api: Contract;
let stateDir: string;
const now = 1_800_000_000_000;
const executable = "/fixture/collector node";

beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "omnesis-setup-permissions-"));
  api = (await import(modulePath)) as Contract;
});
afterEach(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

function options(probes: Probe[], openSettings = vi.fn(async () => {})) {
  return { stateDir, platform: "darwin" as const, now, executable, probes, openSettings };
}

describe("explicit collector setup requests", () => {
  test("ordinary starts and old installs have no probe or Settings activity", async () => {
    const probe = vi.fn(async () => ({ status: "readable" as const }));
    const openSettings = vi.fn(async () => {});
    expect(
      await api.runSetupRequest(options([{ scope: "fixture", probe }], openSettings)),
    ).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(openSettings).not.toHaveBeenCalled();
  });

  test("install and reinstall create distinct expiring private requests", async () => {
    const first = await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const second = await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    expect(first.id).not.toBe(second.id);
    expect(first.expiresAt).toBe(now + 30_000);
    expect(second.expiresAt).toBe(now + 30_000);
    for (const name of await readdir(stateDir)) {
      expect((await stat(join(stateDir, name))).mode & 0o077).toBe(0);
    }
  });

  test("concurrent collectors claim once; a denied request is not retried on restart", async () => {
    const request = await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const probe = vi.fn(async () => ({ status: "denied" as const }));
    const openSettings = vi.fn(async () => {});
    const args = options([{ scope: "fixture store", probe }], openSettings);
    const results = await Promise.all([api.runSetupRequest(args), api.runSetupRequest(args)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.find(Boolean)?.requestId).toBe(request.id);
    expect(probe).toHaveBeenCalledOnce();
    expect(openSettings).toHaveBeenCalledOnce();
    expect(await api.runSetupRequest(args)).toBeNull();
    expect(probe).toHaveBeenCalledOnce();
  });

  test("a failed probe cannot cause a later restart to repeat it; explicit retry rearms", async () => {
    await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const probe = vi.fn(async (): Promise<{ status: Status }> => {
      throw new Error("fixture failure");
    });
    const args = options([{ scope: "fixture", probe }]);
    await api.runSetupRequest(args).catch(() => null);
    expect(await api.runSetupRequest(args)).toBeNull();
    expect(probe).toHaveBeenCalledOnce();
    await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    await api.runSetupRequest(args).catch(() => null);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  test("claim precedes a probe that never returns, so another start cannot repeat it", async () => {
    await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    let finish!: (result: { status: Status }) => void;
    const probe = vi.fn(() => {
      started();
      return new Promise<{ status: Status }>((resolve) => {
        finish = resolve;
      });
    });
    const args = options([{ scope: "fixture", probe }]);
    const running = api.runSetupRequest(args);
    await entered;
    try {
      expect(await api.runSetupRequest(args)).toBeNull();
      expect(probe).toHaveBeenCalledOnce();
    } finally {
      finish({ status: "unavailable" });
      await running;
    }
  });

  test("failed Settings opening does not fail a completed access check", async () => {
    await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const openSettings = vi.fn(async () => {
      throw new Error("unavailable");
    });
    const result = await api.runSetupRequest(
      options([{ scope: "fixture", probe: async () => ({ status: "denied" }) }], openSettings),
    );
    expect(result?.sources).toEqual([{ scope: "fixture", status: "denied" }]);
    expect(openSettings).toHaveBeenCalledOnce();
  });

  test("expired requests never produce delayed reads or Settings", async () => {
    await api.createSetupRequest({ stateDir, now, ttlMs: 100 });
    const probe = vi.fn(async () => ({ status: "denied" as const }));
    const openSettings = vi.fn(async () => {});
    expect(
      await api.runSetupRequest({
        ...options([{ scope: "fixture", probe }], openSettings),
        now: now + 100,
      }),
    ).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(openSettings).not.toHaveBeenCalled();
  });

  test("Linux remains inert even if a request exists", async () => {
    await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const probe = vi.fn(async () => ({ status: "denied" as const }));
    const openSettings = vi.fn(async () => {});
    expect(
      await api.runSetupRequest({
        ...options([{ scope: "fixture", probe }], openSettings),
        platform: "linux",
      }),
    ).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    expect(openSettings).not.toHaveBeenCalled();
  });

  test("provider scopes stay distinct, contents are discarded, and Settings opens only for denied access", async () => {
    const request = await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
    const privateContent = "fixture-private-content-must-never-persist";
    const openSettings = vi.fn(async () => {});
    const result = await api.runSetupRequest(
      options(
        [
          {
            scope: "invented readable",
            probe: async () => ({ status: "readable", content: privateContent }),
          },
          { scope: "invented denied", probe: async () => ({ status: "denied" }) },
          { scope: "invented missing", probe: async () => ({ status: "unavailable" }) },
        ],
        openSettings,
      ),
    );
    expect(result).toEqual({
      requestId: request.id,
      executable,
      sources: [
        { scope: "invented readable", status: "readable" },
        { scope: "invented denied", status: "denied" },
        { scope: "invented missing", status: "unavailable" },
      ],
    });
    expect(openSettings).toHaveBeenCalledOnce();
    expect(JSON.stringify(result)).not.toContain(privateContent);
    for (const name of await readdir(stateDir)) {
      const file = join(stateDir, name);
      if ((await stat(file)).isFile())
        expect(await readFile(file, "utf8")).not.toContain(privateContent);
    }
  });

  test.each(["readable", "unavailable"] as const)(
    "%s alone does not open Settings or assert global FDA",
    async (status) => {
      await api.createSetupRequest({ stateDir, now, ttlMs: 30_000 });
      const openSettings = vi.fn(async () => {});
      const result = await api.runSetupRequest(
        options([{ scope: "fixture", probe: async () => ({ status }) }], openSettings),
      );
      expect(result?.sources).toEqual([{ scope: "fixture", status }]);
      expect(openSettings).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toMatch(/"(?:fdaGranted|granted)":true/);
    },
  );
});
