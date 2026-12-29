// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error — portal modules are plain JavaScript.
import { MEMORY_SLOTS, MemorySlot, memorySlotComponents, registerMemorySlot } from "./slots.js";

let host: HTMLElement;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  const dom = parseHTML("<html><body><main></main></body></html>");
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("window", dom.window);
  host = dom.document.querySelector("main") as unknown as HTMLElement;
});

afterEach(() => {
  render(null, host);
  while (cleanups.length) cleanups.pop()!();
  vi.unstubAllGlobals();
});

const register = (name: string, component: unknown) => {
  const remove = registerMemorySlot(name, component);
  cleanups.push(remove);
  return remove;
};

describe("memory slots", () => {
  test("names the four PR06 mount points", () => {
    expect(MEMORY_SLOTS).toEqual({
      search: "memory.search",
      suggestions: "memory.suggestions",
      record: "memory.record",
      daily: "journal.daily",
    });
  });

  test("refuses unknown names and non-components", () => {
    expect(() => registerMemorySlot("memory.unknown", () => null)).toThrow(TypeError);
    expect(() => registerMemorySlot(MEMORY_SLOTS.search, "not a component")).toThrow(TypeError);
  });

  test("renders nothing until a panel registers, then passes the slot's props", async () => {
    await act(async () => render(h(MemorySlot, { name: MEMORY_SLOTS.daily, day: "2026-06-03" }), host));
    expect(host.innerHTML).toBe("");

    const Daily = ({ day }: { day: string }) => h("p", { class: "daily" }, `Daily for ${day}`);
    let remove: () => void = () => {};
    await act(async () => { remove = register(MEMORY_SLOTS.daily, Daily); });
    expect(host.querySelector("[data-slot='journal.daily'] .daily")?.textContent).toBe("Daily for 2026-06-03");

    await act(async () => remove());
    expect(host.innerHTML).toBe("");
    expect(memorySlotComponents(MEMORY_SLOTS.daily)).toEqual([]);
  });

  test("a panel that throws is dropped without taking down its neighbours", async () => {
    const Broken = () => { throw new Error("synthetic failure"); };
    const Fine = () => h("p", { class: "fine" }, "Still here");
    register(MEMORY_SLOTS.search, Broken);
    register(MEMORY_SLOTS.search, Fine);
    await act(async () => render(h(MemorySlot, { name: MEMORY_SLOTS.search }), host));
    await act(async () => {});
    expect(host.querySelector(".fine")?.textContent).toBe("Still here");
  });

  test("registering the same component twice mounts it once", () => {
    const Panel = () => null;
    register(MEMORY_SLOTS.record, Panel);
    register(MEMORY_SLOTS.record, Panel);
    expect(memorySlotComponents(MEMORY_SLOTS.record)).toEqual([Panel]);
  });
});
