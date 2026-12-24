import { expect, test, vi } from "vitest";

type Result = {
  requestId: string;
  executable: string;
  sources: { scope: string; status: "readable" | "denied" | "unavailable" }[];
};
type Contract = {
  summarizeSetupPermissions: (options: {
    requestId: string;
    result: Result | null;
    state: "complete" | "timeout" | "unsupported" | "unavailable";
  }) => string;
  waitForSetupPermissions: (options: {
    requestId: string;
    read: () => Promise<Result | null>;
    timeoutMs: number;
    signal: AbortSignal;
  }) => Promise<{ state: string; result: Result | null }>;
};
const modulePath = "./setup-permissions.js";
async function contract(): Promise<Contract> {
  return (await import(modulePath)) as Contract;
}

test("summary binds scoped access to the current request and names the collector executable and restart", async () => {
  const api = await contract();
  const output = api.summarizeSetupPermissions({
    requestId: "current",
    state: "complete",
    result: {
      requestId: "current",
      executable: "/fixture/runtime/node",
      sources: [
        { scope: "fixture readable", status: "readable" },
        { scope: "fixture refused", status: "denied" },
        { scope: "fixture missing", status: "unavailable" },
      ],
    },
  });
  expect(output).toContain("fixture readable");
  expect(output).toContain("fixture refused");
  expect(output).toContain("fixture missing");
  expect(output).toMatch(/readable|access confirmed/i);
  expect(output).toMatch(/still needed|denied/i);
  expect(output).toMatch(/unverified|unable to verify/i);
  expect(output).toContain("/fixture/runtime/node");
  expect(output).toMatch(/restart.*collector/i);
  expect(output).toMatch(/full\s+disk\s+access/i);
  expect(output).not.toMatch(/full\s+disk\s+access (?:is )?granted/i);
});

test.each(["timeout", "unsupported", "unavailable"] as const)(
  "%s and stale receipts are not reported as granted",
  async (state) => {
    const api = await contract();
    const output = api.summarizeSetupPermissions({
      requestId: "new",
      state,
      result: {
        requestId: "old",
        executable: "/stale/node",
        sources: [{ scope: "stale scope", status: "readable" }],
      },
    });
    expect(output).not.toContain("stale scope");
    expect(output).not.toContain("/stale/node");
    expect(output).toMatch(/not checked|unable to verify|unverified|unsupported/i);
    expect(output).not.toMatch(/(?:access confirmed|granted)/i);
    expect(output).toMatch(/retry|install/i);
  },
);

test("a service that never answers reaches a bounded result without stdin", async () => {
  vi.useFakeTimers();
  try {
    const api = await contract();
    const pending = api.waitForSetupPermissions({
      requestId: "current",
      read: async () => null,
      timeoutMs: 5_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toEqual({ state: "timeout", result: null });
  } finally {
    vi.useRealTimers();
  }
});
