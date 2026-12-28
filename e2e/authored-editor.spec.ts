// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { test, expect, type Page, type Route } from "@playwright/test";

// The Decisions editor against an in-memory stand-in for the authored HTTP
// contract (POST /api/authored/v1/query and /command). The test gateway boots
// without OMNESIS_AUTHORED, so its own routes are absent; the first test
// checks that the editor then stays hidden. Every record here is invented.

type AuthoredPage = {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
};

/** The owner routes' static capability answer, as `http.ts` gives it. */
const CAPABILITIES = {
  version: 1,
  query: ["get", "history", "list"],
  command: ["create", "patch", "archive", "restore", "revert"],
  historyAuthorship: true,
  limits: { title: 200, markdown: 65_536, reason: 500 },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The authored module, faked: revisions kept per record, newest last. */
class FakeAuthored {
  records = new Map<string, AuthoredPage[]>();
  commands: Record<string, unknown>[] = [];
  queries: Record<string, unknown>[] = [];
  csrfHeaders: (string | undefined)[] = [];
  replies = new Map<string, AuthoredPage>();
  /** Who saved each revision and why, keyed `id:revision`; only history reports it. */
  authorship = new Map<string, { actorId: string; reason?: string }>();
  clock = Date.UTC(2026, 11, 20, 9, 0);
  nextId = 1;
  failNextCommand: "network" | null = null;

  head(id: string) {
    const revisions = this.records.get(id);
    return revisions ? revisions[revisions.length - 1] : undefined;
  }

  seed(
    fields: Pick<AuthoredPage, "namespace" | "slug" | "title" | "markdown"> & {
      archived?: boolean;
    },
  ) {
    const id = `auth_fictional_${this.nextId++}`;
    const at = (this.clock += 60_000);
    const { reason, ...rest } = fields as typeof fields & { reason?: unknown };
    const page = { id, archived: false, ...rest, revision: 1, createdAt: at, updatedAt: at };
    this.records.set(id, [page]);
    this.author(page, "owner", reason);
    return page;
  }

  /** A save made somewhere else, as another tab or agent would. */
  externalEdit(id: string, change: Partial<AuthoredPage>, actorId = "owner", reason?: string) {
    return this.append(id, change, actorId, reason);
  }

  author(page: AuthoredPage, actorId: string, reason: unknown) {
    this.authorship.set(`${page.id}:${page.revision}`, {
      actorId,
      ...(typeof reason === "string" && reason ? { reason } : {}),
    });
  }

  append(id: string, change: Partial<AuthoredPage>, actorId = "owner", reason?: unknown) {
    const head = this.head(id)!;
    const next = {
      ...head,
      ...change,
      revision: head.revision + 1,
      updatedAt: (this.clock += 60_000),
    };
    this.records.get(id)!.push(next);
    this.author(next, actorId, reason);
    return next;
  }

  async handle(route: Route) {
    const request = route.request();
    const body = request.postDataJSON() as Record<string, unknown>;
    this.csrfHeaders.push(request.headers()["x-omnesis-csrf"]);
    const fail = (status: number, code: string) =>
      route.fulfill({ status, json: { error: `${code}: fictional`, code } });
    if (request.method() !== "POST") return fail(400, "AUTHORED_INVALID");

    if (request.url().endsWith("/api/authored/v1/query")) {
      this.queries.push(body);
      if (body.op === "capabilities")
        return route.fulfill({ json: { capabilities: CAPABILITIES } });
      if (body.op === "list") {
        const pages = [...this.records.values()].map(
          (revisions) => revisions[revisions.length - 1],
        );
        return route.fulfill({
          json: {
            pages: body.namespace ? pages.filter((p) => p.namespace === body.namespace) : pages,
          },
        });
      }
      const revisions = this.records.get(String(body.id));
      if (!revisions) return fail(404, "AUTHORED_NOT_FOUND");
      if (body.op === "get")
        return route.fulfill({ json: { page: revisions[revisions.length - 1] } });
      if (body.op === "history")
        return route.fulfill({
          json: {
            pages: [...revisions]
              .reverse()
              .map((p) => ({ ...p, ...this.authorship.get(`${p.id}:${p.revision}`) })),
          },
        });
      return fail(400, "AUTHORED_INVALID");
    }

    this.commands.push(body);
    if (this.failNextCommand === "network") {
      this.failNextCommand = null;
      return route.abort("connectionreset");
    }
    const requestId = String(body.requestId ?? "");
    if (!UUID.test(requestId)) return fail(400, "AUTHORED_INVALID");
    const replay = this.replies.get(requestId);
    if (replay) return route.fulfill({ json: { page: replay, replayed: true } });
    const done = (page: AuthoredPage) => {
      this.replies.set(requestId, page);
      return route.fulfill({ json: { page, replayed: false } });
    };

    if (body.op === "create") {
      const taken = [...this.records.values()].some(
        ([first]) => first.namespace === body.namespace && first.slug === body.slug,
      );
      if (taken) return fail(409, "AUTHORED_CONFLICT");
      return done(
        this.seed(body as Pick<AuthoredPage, "namespace" | "slug" | "title" | "markdown">),
      );
    }
    const head = this.head(String(body.id));
    if (!head) return fail(404, "AUTHORED_NOT_FOUND");
    if (body.expectedRevision !== head.revision) return fail(409, "AUTHORED_CONFLICT");
    if (body.op === "patch") {
      if (head.archived) return fail(409, "AUTHORED_CONFLICT");
      const change: Partial<AuthoredPage> = {};
      if (typeof body.title === "string") change.title = body.title;
      if (typeof body.markdown === "string") change.markdown = body.markdown;
      return done(this.append(head.id, change, "owner", body.reason));
    }
    if (body.op === "archive")
      return done(this.append(head.id, { archived: true }, "owner", body.reason));
    if (body.op === "restore")
      return done(this.append(head.id, { archived: false }, "owner", body.reason));
    if (body.op === "revert") {
      const target = this.records.get(head.id)!.find((p) => p.revision === body.targetRevision);
      if (!target) return fail(404, "AUTHORED_NOT_FOUND");
      return done(
        this.append(
          head.id,
          {
            title: target.title,
            markdown: target.markdown,
            archived: target.archived,
          },
          "owner",
          body.reason,
        ),
      );
    }
    return fail(400, "AUTHORED_INVALID");
  }
}

async function signIn(page: Page) {
  // The test runner creates this isolated directory; never fall back to an installed gateway.
  const configDir = process.env.OMNESIS_PORTAL_TEST_CONFIG_DIR;
  if (!configDir) throw new Error("An isolated portal test gateway is required.");
  // The gateway may keep its token encrypted (the Mac keychain backend), so
  // read it through the instance's own secret store rather than as raw text.
  // Imported on demand: Playwright loads this spec as CommonJS, and the
  // reader is an ES module.
  const { readInstanceToken } = await import("../scripts/lib/instance-token.mjs");
  const token = readInstanceToken(configDir);
  expect((await page.request.post("/portal/api/login", { data: { token } })).ok()).toBe(true);
  await page.setViewportSize({ width: 1280, height: 960 });
}

async function withFake(page: Page) {
  const fake = new FakeAuthored();
  await page.route("**/api/authored/v1/**", (route) => fake.handle(route));
  return fake;
}

// The editor is reached from Memory, which replaced its own nav item.
const nav = (page: Page) =>
  page.getByRole("navigation").getByRole("link", { name: "Memory", exact: true });

// Results show in a visible banner; the same words also go to a polite live region.
const banner = (page: Page, text: string) => page.locator(".privacy-banner", { hasText: text });

test("a gateway without the authored module shows no Decisions page", async ({ page }) => {
  await signIn(page);
  const probe = page.waitForResponse((res) => res.url().endsWith("/api/authored/v1/query"));
  await page.goto("/portal/");
  expect((await probe).ok()).toBe(false);
  await expect(page.getByRole("navigation").first()).toBeVisible();
  await expect(nav(page)).toHaveCount(0);
  await page.goto("/portal/authored");
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toHaveCount(0);
});

test("create, edit, and a stale save that keeps the draft", async ({ page }) => {
  await signIn(page);
  const fake = await withFake(page);
  fake.seed({
    namespace: "household",
    slug: "quiet-hours",
    title: "Quiet hours",
    markdown: "No calls after nine.",
  });
  await page.goto("/portal/");
  await nav(page).first().click();
  await page.getByRole("link", { name: "All records (advanced)" }).click();
  await expect(page).toHaveURL(/\/portal\/authored$/);
  await expect(page.getByRole("heading", { name: "Decisions", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Quiet hours/ })).toBeVisible();

  // Create — keyboard only, Mod+S saves.
  await page.getByRole("link", { name: "New decision" }).click();
  const title = page.getByLabel("Title", { exact: true });
  await expect(title).toBeFocused();
  await page.keyboard.press("ControlOrMeta+s");
  await expect(title).toBeFocused();
  await expect(title).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.type("Garden watering");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Household");
  await expect(page.getByLabel("Namespace", { exact: true })).toHaveValue("household");
  await expect(page.getByLabel("Slug", { exact: true })).toHaveValue("garden-watering");
  await page
    .getByLabel("Text (Markdown)")
    .fill("Water the beds **before** eight.\nSkip on rain days.");
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.locator(".authored-preview strong")).toHaveText("before");
  await page.getByRole("button", { name: "Write" }).click();
  await page.getByLabel("Text (Markdown)").press("ControlOrMeta+s");

  await expect(page).toHaveURL(/\/portal\/authored\/auth_fictional_2$/);
  await expect(page.getByRole("heading", { name: "Garden watering" })).toBeVisible();
  const create = fake.commands.at(-1)!;
  expect(create).toMatchObject({
    op: "create",
    namespace: "household",
    slug: "garden-watering",
    title: "Garden watering",
  });
  expect(create).not.toHaveProperty("id");
  expect(String(create.requestId)).toMatch(UUID);
  expect(fake.csrfHeaders.every(Boolean)).toBe(true);

  // Edit sends only what changed, against the revision it started from.
  await page.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByLabel("Namespace", { exact: true })).toHaveAttribute("readonly", "");
  await page
    .getByLabel("Text (Markdown)")
    .fill("Water the beds before eight.\nSkip on rain days.\nMulch in May.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(banner(page, "Saved as revision 2.")).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({
    op: "patch",
    id: "auth_fictional_2",
    expectedRevision: 1,
  });
  expect(fake.commands.at(-1)).not.toHaveProperty("title");

  // A network failure, then a retry: the same requestId, applied once.
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByLabel("Title", { exact: true }).fill("Garden watering plan");
  fake.failNextCommand = "network";
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("can't apply it twice");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(banner(page, "Saved as revision 3.")).toBeVisible();
  const [lost, retried] = fake.commands.slice(-2);
  expect(retried.requestId).toBe(lost.requestId);

  // Someone else saves revision 4 while this draft is open.
  await page.getByRole("button", { name: "Edit" }).click();
  await page
    .getByLabel("Text (Markdown)")
    .fill("Water the beds before seven.\nSkip on rain days.\nMulch in May.");
  fake.externalEdit("auth_fictional_2", {
    markdown: "Water the beds before eight.\nSkip on rain and frost days.\nMulch in May.",
  });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const conflict = page.locator(".authored-conflict");
  await expect(conflict).toBeVisible();
  await expect(conflict).toBeFocused();
  await expect(conflict.getByRole("heading")).toHaveText(
    "Revision 4 was saved while you were editing",
  );
  await expect(page.getByLabel("Text (Markdown)")).toHaveValue(/before seven/);
  await conflict.getByRole("button", { name: "Compare with my draft" }).click();
  await expect(conflict.locator(".authored-diff-line.removed")).toContainText(["frost"]);
  await expect(conflict.locator(".authored-diff-line.added").first()).toContainText("before seven");
  await conflict.getByRole("button", { name: "Save my draft over revision 4" }).click();
  await expect(banner(page, "Saved as revision 5.")).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({ op: "patch", expectedRevision: 4 });
  expect(fake.head("auth_fictional_2")!.markdown).toContain("before seven");

  // A duplicate slug is refused with a pointer to the slug.
  await page.getByRole("link", { name: "All decisions" }).click();
  await page.getByRole("link", { name: "New decision" }).click();
  await page.getByLabel("Title", { exact: true }).fill("Quiet hours");
  await page.getByLabel("Namespace", { exact: true }).fill("household");
  await page.getByLabel("Text (Markdown)").fill("Duplicate.");
  await page.getByRole("button", { name: "Create decision" }).click();
  await expect(page.getByRole("alert")).toContainText("already has a decision with that slug");
});

test("Edit from the History tab focuses the title, and Escape cancels", async ({ page }) => {
  await signIn(page);
  const fake = await withFake(page);
  const record = fake.seed({
    namespace: "kitchen",
    slug: "dish-rota",
    title: "Dish rota",
    markdown: "Whoever cooks does not wash.",
  });
  await page.goto(`/portal/authored/${record.id}`);
  await expect(page.getByRole("heading", { name: "Dish rota" })).toBeVisible();
  await page.getByRole("button", { name: "History", exact: true }).click();
  await expect(page.getByRole("list", { name: "Revisions, newest first" })).toBeVisible();

  await page.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByLabel("Title", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("Title", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Dish rota" })).toBeFocused();
  expect(fake.commands).toHaveLength(0);
});

test("history compares revisions, reverts, and archive and restore round-trip", async ({
  page,
}) => {
  await signIn(page);
  const fake = await withFake(page);
  const record = fake.seed({
    namespace: "travel",
    slug: "window-seat",
    title: "Window seat",
    markdown: "Aisle on short flights.\nWindow on long ones.",
  });
  fake.append(record.id, {
    markdown: "Aisle on short flights.\nWindow on long ones.\nNever the last row.",
  });
  fake.append(
    record.id,
    { title: "Seat choice", markdown: "Window always." },
    "mcp:fictional-connection",
    "Simplified by the writing agent",
  );
  await page.goto(`/portal/authored/${record.id}`);
  await expect(page.getByRole("heading", { name: "Seat choice" })).toBeVisible();

  await page.getByRole("button", { name: "History", exact: true }).click();
  const revisions = page.getByRole("list", { name: "Revisions, newest first" });
  const current = revisions.getByRole("button", { pressed: true });
  await expect(current).toContainText("Revision 3");
  // The owner's history says who saved the revision and why, as plain text.
  await expect(page.locator(".authored-revision-actor")).toHaveText("mcp:fictional-connection");
  await expect(page.locator(".authored-revision-reason")).toHaveText(
    "Simplified by the writing agent",
  );
  expect(fake.queries[0]).toEqual({ op: "capabilities" });
  await expect(page.locator(".authored-title-change")).toContainText("Window seat");
  await expect(page.locator(".authored-compare-summary")).toContainText(
    "Lines added: 1 · Lines removed: 3",
  );

  // Arrow keys walk the revisions; End reaches the first.
  await current.focus();
  await page.keyboard.press("ArrowDown");
  await expect(revisions.getByRole("button", { pressed: true })).toContainText("Revision 2");
  await expect(revisions.getByRole("button", { pressed: true })).toBeFocused();
  await expect(page.locator(".authored-diff-line.added")).toContainText(["Never the last row."]);
  await page.keyboard.press("End");
  await expect(revisions.getByRole("button", { pressed: true })).toContainText("Revision 1");
  await expect(page.getByText("Choose a revision to compare with.")).toBeVisible();
  await page.getByLabel("Compare with").selectOption("3");
  await expect(page.locator(".authored-compare-summary")).toContainText("Lines removed: 2");

  // Bring revision 1 back as revision 4.
  await page.getByRole("button", { name: "Bring back this version" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("saved as new revision 4");
  await dialog.getByLabel("Reason for this change (optional)").fill("Short flights again");
  await dialog.getByRole("button", { name: "Bring it back" }).click();
  await expect(banner(page, "Brought back as revision 4.")).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({
    op: "revert",
    targetRevision: 1,
    expectedRevision: 3,
    reason: "Short flights again",
  });
  await expect(page.getByRole("heading", { name: "Window seat" })).toBeVisible();

  // Archive behind a confirmation, then restore; both name the revision they saw.
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Archive" }).click();
  await expect(banner(page, "Archived as revision 5.")).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({ op: "archive", expectedRevision: 4 });
  await expect(page.getByRole("button", { name: "Edit" })).toHaveCount(0);

  await page.getByRole("link", { name: "All decisions" }).click();
  await expect(page.getByRole("link", { name: /Window seat/ })).toHaveCount(0);
  await page.getByLabel(/Show archived/).check();
  await page.getByRole("link", { name: /Window seat/ }).click();
  await expect(page.getByRole("button", { name: "Restore from archive" })).toBeVisible();
  fake.externalEdit(record.id, { title: "Window seat (archived)" });
  await page.getByRole("button", { name: "Restore from archive" }).click();
  await expect(banner(page, "changed elsewhere, so nothing was changed")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Window seat (archived)" })).toBeVisible();
  await page.getByRole("button", { name: "Restore from archive" }).click();
  await expect(banner(page, "Restored as revision 7.")).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({ op: "restore", expectedRevision: 6 });
});
