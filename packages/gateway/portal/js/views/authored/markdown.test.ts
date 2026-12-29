// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

// Imported records must not make the browser load anything. The sanitizer is
// a pass-through here, so these hold before DOMPurify even runs; the browser
// suite (e2e/memory-journal.spec.ts) checks the real one makes no request.

import { describe, expect, it, vi } from "vitest";
vi.mock("dompurify", () => ({ default: { sanitize: (html: string) => html } }));
// @ts-expect-error — portal modules are plain JS.
import { renderAuthoredMarkdown } from "./markdown.js";

const REMOTE = "https://tracker.example.invalid";

describe("authored Markdown", () => {
  it("names an image's address instead of loading it", () => {
    const out = renderAuthoredMarkdown(`![pixel](${REMOTE}/p.png) and ![](${REMOTE}/q.gif "t")`);
    expect(out).not.toMatch(/<img/i);
    expect(out).toContain(`[pixel] (${REMOTE}/p.png)`);
    expect(out).toContain(`[image] (${REMOTE}/q.gif)`);
  });

  it("shows raw HTML as written, so no tag can fetch or run anything", () => {
    const payloads = [
      `<img src="${REMOTE}/a.png">`,
      `<style>@import url(${REMOTE}/s.css)</style>`,
      `<link rel="stylesheet" href="${REMOTE}/l.css">`,
      `<video poster="${REMOTE}/v.png"></video>`,
      `<svg><image href="${REMOTE}/i.svg"/></svg>`,
      `<iframe src="${REMOTE}/f"></iframe>`,
      `<p style="background:url(${REMOTE}/b.png)">x</p>`,
      `<picture><source srcset="${REMOTE}/s.png"></picture>`,
    ];
    for (const payload of payloads) {
      const out = renderAuthoredMarkdown(`Before\n\n${payload}\n\nafter`);
      expect(out, payload).not.toMatch(/<(img|style|link|video|svg|image|iframe|source|picture)\b/i);
      expect(out, payload).not.toMatch(/<p style/i);
    }
  });

  it("keeps ordinary Markdown and shows where a link leads", () => {
    const out = renderAuthoredMarkdown(`# Plan\n\n- **one**\n\n[docs](${REMOTE}/d)`);
    expect(out).toContain("<h1>Plan</h1>");
    expect(out).toContain("<strong>one</strong>");
    expect(out).toContain(`href="${REMOTE}/d"`);
    expect(out).toContain(`(${REMOTE}/d)`);
    expect(renderAuthoredMarkdown("")).toBe("");
  });
});
