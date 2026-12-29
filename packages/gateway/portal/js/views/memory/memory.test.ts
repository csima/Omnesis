// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// The Memory page: quick add files a typed record (or a decision where the
// gateway has no typed records), the list filters by kind, and one record can
// be forgotten, restored and related to others. All data is synthetic.

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const api = vi.hoisted(() => {
  class AuthoredError extends Error {
    kind: string;
    constructor(kind: string) { super(kind); this.kind = kind; }
    get retryable() { return this.kind === "network" || this.kind === "server"; }
  }
  return {
    AuthoredError,
    commandAuthored: vi.fn(),
    getAuthored: vi.fn(),
    graphAuthored: vi.fn(),
    historyAuthored: vi.fn(),
    listAuthored: vi.fn(),
    relateAuthored: vi.fn(),
    revisionAuthored: vi.fn(),
  };
});
const router = vi.hoisted(() => ({ navigate: vi.fn(), setRouteLeaveGuard: vi.fn() }));
vi.mock("../authored/api.js", async (original) => ({ ...(await original<object>()), ...api }));
vi.mock("../../lib/router.js", () => router);
vi.mock("../../lib/markdown.js", () => ({ renderMarkdown: (value: string) => `<p>${value}</p>` }));

// @ts-expect-error — portal modules are plain JS.
import { MemoryView } from "./memory.js";
// @ts-expect-error — portal modules are plain JS.
import { memoryFeatures } from "./model.js";

const TYPED = memoryFeatures({
  version: 1,
  kinds: ["fact", "preference", "note", "person", "company", "commitment", "decision", "journal"],
  query: ["list", "get", "history", "graph"],
  command: ["create", "update", "archive", "restore", "link", "unlink"],
});
const LEGACY = memoryFeatures({ version: 1, kinds: ["decision"], query: ["list"], command: ["create"] });

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: "auth_fictional_1",
    namespace: "memory",
    slug: "office-wifi-0a1b2c3d",
    title: "Office wifi",
    markdown: "Second floor, guest network.",
    revision: 1,
    archived: false,
    createdAt: 1_780_000_000_000,
    updatedAt: 1_780_000_000_000,
    kind: "fact",
    visibility: "owner",
    ...overrides,
  };
}

let host: HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  const dom = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", dom.window);
  host = dom.document.querySelector("main") as unknown as HTMLElement;
  api.graphAuthored.mockResolvedValue([]);
});

afterEach(async () => {
  await act(async () => render(null, host));
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
}

async function mount(props: Record<string, unknown>) {
  await act(async () => { render(h(MemoryView, props), host); });
  await settle();
}

const buttons = () => [...host.querySelectorAll("button")] as HTMLButtonElement[];
const button = (label: string) => buttons().find((b) => b.textContent?.trim() === label);

async function click(target: Element | undefined) {
  expect(target).toBeDefined();
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}

async function type(selector: string, value: string) {
  const input = host.querySelector(selector) as HTMLInputElement;
  expect(input).not.toBeNull();
  await act(async () => {
    input.value = value;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submit(selector: string) {
  await act(async () => {
    host.querySelector(selector)!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe("the memory list", () => {
  test("draws a long list a window at a time and starts again on a new filter", async () => {
    api.listAuthored.mockResolvedValue(
      Array.from({ length: 2500 }, (_, i) =>
        record({ id: `auth_fictional_${i}`, title: `Note ${i}`, kind: i % 2 ? "note" : "fact", updatedAt: 1_780_000_000_000 - i }),
      ),
    );
    await mount({ features: TYPED });
    const count = () => host.querySelectorAll(".memory-list .memory-row").length;
    expect(count()).toBe(200);
    expect(host.textContent).toContain("All (2,500)");
    await click(button("Show more"));
    expect(count()).toBe(400);
    await click(button("Notes (1,250)"));
    expect(count()).toBe(200);
    await type(".memory-find input", "note 2499");
    await settle();
    expect(count()).toBe(1);
    expect(button("Show more")).toBeUndefined();
  });

  test("shows each record with its kind and filters by kind", async () => {
    api.listAuthored.mockResolvedValue([
      record(),
      record({ id: "auth_fictional_2", title: "Morning meetings", kind: "preference", markdown: "Morning meetings" }),
      record({ id: "auth_fictional_3", title: "An old entry", kind: "journal", occurredOn: "2026-06-03", namespace: "journal" }),
      record({ id: "auth_fictional_4", title: "Retired rule", kind: "decision", archived: true }),
    ]);
    await mount({ features: TYPED });

    const rows = () => [...host.querySelectorAll(".memory-list .memory-row-title")].map((n) => n.textContent);
    // Journal entries live on the Journal page; forgotten ones are behind their chip.
    expect(rows()).toEqual(["Office wifi", "Morning meetings"]);
    expect(host.querySelector(".memory-row .memory-kind-fact")?.textContent).toBe("Fact");
    expect(host.textContent).not.toContain("office-wifi-0a1b2c3d");

    await click(button("Preferences (1)"));
    expect(rows()).toEqual(["Morning meetings"]);

    await click(button("Forgotten (1)"));
    expect(rows()).toEqual(["Retired rule"]);
  });

  test("a failed load offers a retry", async () => {
    api.listAuthored.mockRejectedValueOnce(new api.AuthoredError("network")).mockResolvedValueOnce([]);
    await mount({ features: TYPED });
    expect(host.textContent).toContain("Memories couldn't be loaded");
    await click(buttons().find((b) => /retry|try again/i.test(b.textContent ?? "")));
    expect(api.listAuthored).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Nothing remembered yet");
  });
});

describe("quick add", () => {
  test("files a private typed record under the chosen kind", async () => {
    api.listAuthored.mockResolvedValue([]);
    api.commandAuthored.mockImplementation(async (command: Record<string, unknown>) => ({
      page: record({ id: "auth_new", title: command.title, kind: command.kind, markdown: command.markdown }),
      replayed: false,
    }));
    await mount({ features: TYPED });

    const preference = [...host.querySelectorAll(".memory-kind-picker input")].find((n) => (n as HTMLInputElement).value === "preference");
    await act(async () => { preference!.dispatchEvent(new window.Event("change", { bubbles: true })); });
    await type("#memory-add-title", "I prefer morning meetings");
    await submit("form.memory-add");

    expect(api.commandAuthored).toHaveBeenCalledTimes(1);
    const command = api.commandAuthored.mock.calls[0][0];
    expect(command).toMatchObject({
      op: "create",
      namespace: "memory",
      title: "I prefer morning meetings",
      markdown: "I prefer morning meetings",
      kind: "preference",
      visibility: "owner",
    });
    expect(command.slug).toMatch(/^i-prefer-morning-meetings-[0-9a-f]{8}$/);
    expect(typeof command.requestId).toBe("string");
    expect(host.querySelector(".memory-row.fresh .memory-row-title")?.textContent).toBe("I prefer morning meetings");
    expect((host.querySelector("#memory-add-title") as HTMLInputElement).value).toBe("");
  });

  test("without typed records every new memory is a decision with exactly the legacy fields", async () => {
    api.listAuthored.mockResolvedValue([]);
    api.commandAuthored.mockResolvedValue({ page: record({ kind: undefined, visibility: undefined, title: "One calendar" }), replayed: false });
    await mount({ features: LEGACY });

    expect(host.querySelector(".memory-kind-picker")).toBeNull();
    expect(host.querySelector(".memory-more")).toBeNull();
    await type("#memory-add-title", "One calendar");
    await submit("form.memory-add");

    const command = api.commandAuthored.mock.calls[0][0];
    expect(Object.keys(command).sort()).toEqual(["markdown", "namespace", "op", "requestId", "slug", "title"]);
  });

  test("an empty title is refused before anything is sent", async () => {
    api.listAuthored.mockResolvedValue([]);
    await mount({ features: TYPED });
    await submit("form.memory-add");
    expect(api.commandAuthored).not.toHaveBeenCalled();
    expect(host.querySelector("#memory-add-title")?.getAttribute("aria-invalid")).toBe("true");
  });

  test("a network failure is retried with the same request", async () => {
    api.listAuthored.mockResolvedValue([]);
    api.commandAuthored
      .mockRejectedValueOnce(new api.AuthoredError("network"))
      .mockResolvedValueOnce({ page: record(), replayed: true });
    await mount({ features: TYPED });
    await type("#memory-add-title", "Office wifi");
    await submit("form.memory-add");
    expect(host.querySelector(".memory-add [role='alert']")).not.toBeNull();
    await submit("form.memory-add");
    const [first, second] = api.commandAuthored.mock.calls.map((call) => call[0]);
    expect(second).toEqual(first);
  });
});

describe("one memory", () => {
  test("forgetting asks first, then archives at the shown revision", async () => {
    api.getAuthored.mockResolvedValue(record({ revision: 3 }));
    api.listAuthored.mockResolvedValue([]);
    api.commandAuthored.mockResolvedValue({ page: record({ revision: 4, archived: true }), replayed: false });
    await mount({ memoryId: "auth_fictional_1", features: TYPED });

    expect(host.querySelector("h1")?.textContent).toBe("Office wifi");
    expect(host.textContent).not.toContain("office-wifi-0a1b2c3d");
    await click(button("Forget"));
    expect(host.querySelector("[role='dialog']")).not.toBeNull();
    await click(host.querySelector(".confirm-modal .btn-primary") ?? undefined);

    expect(api.commandAuthored.mock.calls[0][0]).toMatchObject({ op: "archive", id: "auth_fictional_1", expectedRevision: 3 });
    expect(host.textContent).toContain("Forgotten. You can restore it at any time.");
    expect(button("Restore")).toBeDefined();
  });

  test("related items list both directions and add a link", async () => {
    api.getAuthored.mockResolvedValue(record({ revision: 2 }));
    api.listAuthored.mockResolvedValue([record(), record({ id: "auth_person", title: "Sam", kind: "person" })]);
    api.graphAuthored.mockResolvedValue([{
      id: "edge_1",
      fromId: "auth_other",
      toId: "auth_fictional_1",
      predicate: "mentions",
      label: "mentions",
      visibility: "owner",
      direction: "in",
      peer: { id: "auth_other", namespace: "memory", slug: "x", title: "Team handbook", kind: "note", visibility: "owner" },
      createdAt: 1,
      updatedAt: 1,
    }]);
    api.relateAuthored.mockResolvedValue({ page: record({ revision: 3 }), replayed: false });
    await mount({ memoryId: "auth_fictional_1", features: TYPED });

    expect(host.querySelector(".memory-related-row .memory-related-title")?.textContent).toBe("Team handbook");
    expect(host.querySelector(".memory-related-direction.in")).not.toBeNull();

    await click(button("Add related item"));
    await submit("form.memory-relate");
    expect(api.relateAuthored.mock.calls[0][0]).toMatchObject({
      op: "link",
      id: "auth_fictional_1",
      expectedRevision: 2,
      toId: "auth_person",
      predicate: "related_to",
    });
    expect(host.textContent).toContain("Linked to “Sam”.");
  });

  test("related items are hidden where the gateway serves no graph", async () => {
    api.getAuthored.mockResolvedValue(record());
    await mount({ memoryId: "auth_fictional_1", features: LEGACY });
    expect(host.querySelector(".memory-related")).toBeNull();
    expect(api.graphAuthored).not.toHaveBeenCalled();
  });
});
