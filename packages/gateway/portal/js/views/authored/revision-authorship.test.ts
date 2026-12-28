// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// @ts-expect-error — portal modules are authored JavaScript.
import { RevisionAuthorship } from "./authored.js";
// @ts-expect-error — portal modules are authored JavaScript.
import { REASON_MAX, revisionAuthorship } from "./model.js";

const REVISION = {
  id: "page-1",
  namespace: "research",
  slug: "field-notes",
  title: "Fictional field notes",
  markdown: "Synthetic body.",
  revision: 3,
  archived: false,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_100_000,
};

describe("revisionAuthorship", () => {
  test("keeps non-empty strings and reports nothing otherwise", () => {
    expect(revisionAuthorship({ ...REVISION, actorId: "owner", reason: "Synthetic" })).toEqual({
      actorId: "owner",
      reason: "Synthetic",
    });
    expect(revisionAuthorship({ ...REVISION, actorId: "owner" })).toEqual({
      actorId: "owner",
      reason: null,
    });
    expect(revisionAuthorship(REVISION)).toBeNull();
    expect(revisionAuthorship({ ...REVISION, actorId: "", reason: "   " })).toBeNull();
    expect(revisionAuthorship({ ...REVISION, actorId: 4, reason: { text: "x" } })).toBeNull();
  });

  test("bounds a reason as the store does", () => {
    expect(REASON_MAX).toBe(500);
  });
});

describe("RevisionAuthorship", () => {
  let host: HTMLElement;
  beforeEach(() => {
    const parsed = parseHTML("<html><body><div id='root'></div></body></html>");
    vi.stubGlobal("document", parsed.document);
    vi.stubGlobal("window", parsed.window);
    host = document.querySelector("#root") as HTMLElement;
  });
  afterEach(async () => {
    await act(() => render(null, host));
    vi.unstubAllGlobals();
  });

  test("shows who saved the revision and why, as text", async () => {
    const reason = 'Synthetic <img src="x" onerror="alert(1)"> reason';
    const actorId = "mcp:fictional<script>alert(1)</script>";
    await act(async () =>
      render(h(RevisionAuthorship, { revision: { ...REVISION, actorId, reason } }), host),
    );
    expect(host.querySelector(".authored-revision-actor")?.textContent).toBe(actorId);
    expect(host.querySelector(".authored-revision-reason")?.textContent).toBe(reason);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("script")).toBeNull();
    // Each value has a label, whatever the interface language says.
    expect(host.querySelectorAll("dt")).toHaveLength(2);
  });

  test("shows only what the revision carries", async () => {
    await act(async () =>
      render(h(RevisionAuthorship, { revision: { ...REVISION, actorId: "owner" } }), host),
    );
    expect(host.querySelector(".authored-revision-actor")?.textContent).toBe("owner");
    expect(host.querySelector(".authored-revision-reason")).toBeNull();
  });

  test("shows nothing for a revision without authorship", async () => {
    await act(async () => render(h(RevisionAuthorship, { revision: REVISION }), host));
    expect(host.querySelector(".authored-revision-meta")).toBeNull();
    expect(host.innerHTML).toBe("");
  });
});
