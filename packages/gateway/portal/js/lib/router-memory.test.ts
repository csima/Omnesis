// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Memory and Journal have their own addresses beside the legacy
// /portal/authored editor, so a record or a diary day can be linked.

import { afterEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error — portal is plain JS without sibling declarations.
import { parseRoute } from "./router.js";
// @ts-expect-error — portal is plain JS without sibling declarations.
import { routeDestination, routeLabel } from "./navigation.js";

function route(pathname: string, search = "") {
  vi.stubGlobal("location", { pathname, search });
  return parseRoute();
}

afterEach(() => vi.unstubAllGlobals());

describe("memory route", () => {
  test("the list and one record are addressable", () => {
    expect(route("/portal/memory")).toEqual({ view: "memory", memoryId: null });
    expect(route("/portal/memory/")).toEqual({ view: "memory", memoryId: null });
    expect(route("/portal/memory/auth%2Ffictional%201")).toEqual({ view: "memory", memoryId: "auth/fictional 1" });
  });

  test("deeper paths are not memory routes", () => {
    expect(route("/portal/memory/a/b").view).not.toBe("memory");
  });

  test("the legacy authored editor keeps its own route", () => {
    expect(route("/portal/authored/auth_fictional").view).toBe("authored");
  });
});

describe("journal route", () => {
  test("today and a given day are addressable", () => {
    expect(route("/portal/journal")).toEqual({ view: "journal", journalDay: null });
    expect(route("/portal/journal/2026-06-03")).toEqual({ view: "journal", journalDay: "2026-06-03" });
    expect(route("/portal/journal/2026-06-03/")).toEqual({ view: "journal", journalDay: "2026-06-03" });
  });

  test("anything but a YYYY-MM-DD day is not a journal route", () => {
    for (const path of ["/portal/journal/June", "/portal/journal/2026-6-3", "/portal/journal/2026-06-03/x"]) {
      expect(route(path).view).not.toBe("journal");
    }
  });
});

describe("labels and history destinations", () => {
  test("titles name the page without the record's identifier", () => {
    expect(routeLabel({ view: "memory", memoryId: null })).toBe("Memory");
    expect(routeLabel({ view: "memory", memoryId: "auth_fictional" })).toBe("Memory item · Memory");
    expect(routeLabel({ view: "journal", journalDay: null })).toBe("Journal");
    expect(routeLabel({ view: "journal", journalDay: "2026-06-03" })).toBe("2026-06-03 · Journal");
  });

  test("each record and day is its own destination", () => {
    const pages = [
      { view: "memory", memoryId: null },
      { view: "memory", memoryId: "auth_fictional_1" },
      { view: "memory", memoryId: "auth_fictional_2" },
      { view: "journal", journalDay: null },
      { view: "journal", journalDay: "2026-06-03" },
      { view: "journal", journalDay: "2026-06-04" },
    ];
    expect(new Set(pages.map(routeDestination)).size).toBe(pages.length);
  });
});
