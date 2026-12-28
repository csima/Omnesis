// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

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

describe("authored portal route", () => {
  test("list, new and one record are addressable", () => {
    expect(route("/portal/authored")).toEqual({ view: "authored", authoredId: null, authoredNew: false });
    expect(route("/portal/authored/")).toEqual({ view: "authored", authoredId: null, authoredNew: false });
    expect(route("/portal/authored/new")).toEqual({ view: "authored", authoredId: null, authoredNew: true });
    expect(route("/portal/authored/auth%2Ffictional%201")).toEqual({ view: "authored", authoredId: "auth/fictional 1", authoredNew: false });
  });

  test("deeper paths are not authored routes", () => {
    expect(route("/portal/authored/a/b").view).not.toBe("authored");
  });

  test("each page has its own label and history destination", () => {
    const list = { view: "authored", authoredId: null, authoredNew: false };
    const create = { view: "authored", authoredId: null, authoredNew: true };
    const record = { view: "authored", authoredId: "auth_fictional", authoredNew: false };
    expect(routeLabel(list)).toBe("Decisions");
    expect(routeLabel(create)).toBe("New decision · Decisions");
    expect(routeLabel(record)).toBe("Decision · Decisions");
    expect(new Set([list, create, record].map(routeDestination)).size).toBe(3);
  });
});
