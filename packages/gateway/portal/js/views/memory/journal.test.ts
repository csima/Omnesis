// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// The Journal page: a quick append files an entry under the day shown, days
// move one at a time or from the timeline, and the page says plainly when the
// gateway keeps no journal. All data is synthetic.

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
  return { AuthoredError, commandAuthored: vi.fn(), listAuthored: vi.fn() };
});
const router = vi.hoisted(() => ({ navigate: vi.fn(), setRouteLeaveGuard: vi.fn() }));
vi.mock("../authored/api.js", async (original) => ({ ...(await original<object>()), ...api }));
vi.mock("../../lib/router.js", () => router);
vi.mock("../../lib/markdown.js", () => ({ renderMarkdown: (value: string) => `<p>${value}</p>` }));

// @ts-expect-error — portal modules are plain JS.
import { JournalView } from "./journal.js";
// @ts-expect-error — portal modules are plain JS.
import { memoryFeatures } from "./model.js";

const TYPED = memoryFeatures({ version: 1, kinds: ["fact", "decision", "journal"], query: ["list"], command: ["create"] });
const NO_JOURNAL = memoryFeatures({ version: 1, kinds: ["fact", "decision"], query: ["list"], command: ["create"] });

function entry(id: string, day: string, markdown: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    namespace: "journal",
    slug: `${day}-${id}`,
    title: markdown.split("\n")[0],
    markdown,
    revision: 1,
    archived: false,
    createdAt: Date.parse(`${day}T09:30:00Z`),
    updatedAt: Date.parse(`${day}T09:30:00Z`),
    kind: "journal",
    visibility: "owner",
    occurredOn: day,
    ...overrides,
  };
}

let host: HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 5, 10, 12, 0, 0));
  const dom = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", dom.window);
  host = dom.document.querySelector("main") as unknown as HTMLElement;
});

afterEach(async () => {
  await act(async () => render(null, host));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
}

async function mount(props: Record<string, unknown>) {
  await act(async () => { render(h(JournalView, props), host); });
  await settle();
}

const entries = () => [...host.querySelectorAll(".journal-entry-body")].map((n) => n.textContent);

async function write(value: string) {
  const area = host.querySelector("#journal-text") as HTMLTextAreaElement;
  await act(async () => {
    area.value = value;
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

async function submit() {
  await act(async () => {
    host.querySelector("form.journal-composer")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

describe("the journal", () => {
  test("shows the requested day's entries and a timeline of days with entries", async () => {
    api.listAuthored.mockResolvedValue([
      entry("a", "2026-06-03", "Walked to the river."),
      entry("b", "2026-06-03", "Read two chapters."),
      entry("c", "2026-06-01", "Planted tomatoes."),
      entry("d", "2026-06-03", "A line I took back.", { archived: true }),
    ]);
    await mount({ day: "2026-06-03", features: TYPED });

    expect(api.listAuthored).toHaveBeenCalledWith({ kind: "journal" });
    expect(entries()).toEqual(["Walked to the river.", "Read two chapters."]);
    expect(host.querySelector(".journal-day-heading time")?.getAttribute("datetime")).toBe("2026-06-03");
    expect(host.querySelector(".journal-forgotten summary")?.textContent).toBe("Forgotten entries (1)");

    const timeline = [...host.querySelectorAll(".journal-timeline li")];
    expect(timeline.map((li) => li.querySelector("a")?.getAttribute("href"))).toEqual(["/portal/journal/2026-06-03", "/portal/journal/2026-06-01"]);
    expect(timeline[0].className).toBe("current");
    expect(timeline[0].querySelector(".journal-timeline-count")?.textContent).toBe("2 entries");
    expect(host.querySelector(".journal-adjacent a")?.getAttribute("href")).toBe("/portal/journal/2026-06-01");
  });

  test("an empty today says so and the day can be moved", async () => {
    api.listAuthored.mockResolvedValue([]);
    await mount({ features: TYPED });
    expect(host.querySelector(".journal-day-heading h2")?.textContent).toBe("Today");
    expect(host.textContent).toContain("Nothing written today yet.");

    const previous = host.querySelector("[aria-label='Previous day']") as HTMLButtonElement;
    await act(async () => previous.click());
    expect(router.navigate).toHaveBeenLastCalledWith("/portal/journal/2026-06-09");

    const jump = host.querySelector(".journal-jump input") as HTMLInputElement;
    await act(async () => {
      jump.value = "2025-12-24";
      jump.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(router.navigate).toHaveBeenLastCalledWith("/portal/journal/2025-12-24");
  });

  test("a quick append files a private journal entry under the day shown", async () => {
    api.listAuthored.mockResolvedValue([]);
    api.commandAuthored.mockImplementation(async (command: Record<string, unknown>) => ({
      page: entry("new", String(command.occurredOn), String(command.markdown)),
      replayed: false,
    }));
    await mount({ day: "2026-06-03", features: TYPED });

    await write("## Long walk\nSaw herons by the river.");
    await submit();

    const command = api.commandAuthored.mock.calls[0][0];
    expect(command).toMatchObject({
      op: "create",
      namespace: "journal",
      kind: "journal",
      visibility: "owner",
      occurredOn: "2026-06-03",
      title: "Long walk",
      markdown: "## Long walk\nSaw herons by the river.",
    });
    expect(command.slug).toMatch(/^2026-06-03-[0-9a-f]{8}$/);
    expect(entries()).toEqual(["## Long walk\nSaw herons by the river."]);
    expect((host.querySelector("#journal-text") as HTMLTextAreaElement).value).toBe("");
  });

  test("nothing is sent for an empty entry", async () => {
    api.listAuthored.mockResolvedValue([]);
    await mount({ features: TYPED });
    await write("   ");
    await submit();
    expect(api.commandAuthored).not.toHaveBeenCalled();
    expect(host.querySelector("#journal-text")?.getAttribute("aria-invalid")).toBe("true");
  });

  test("a gateway without journal records gets a plain notice and no request", async () => {
    await mount({ features: NO_JOURNAL });
    expect(host.textContent).toContain("Journal isn't available");
    expect(host.querySelector("form.journal-composer")).toBeNull();
    expect(api.listAuthored).not.toHaveBeenCalled();
  });
});
