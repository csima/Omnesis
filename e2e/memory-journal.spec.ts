// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";

// Memory and Journal against an in-memory stand-in for the typed authored
// contract (kinds, occurredOn, visibility and the record graph). The test
// gateway boots without OMNESIS_AUTHORED, so every authored answer here comes
// from the fake. Every record is invented. Each test also saves a desktop and
// a mobile screenshot to its output folder for visual review.

type Record_ = {
  id: string;
  namespace: string;
  slug: string;
  title: string;
  markdown: string;
  revision: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  kind: string;
  visibility: "owner" | "shared";
  occurredOn?: string;
};

type Edge = {
  id: string;
  fromId: string;
  toId: string;
  predicate: string;
  label: string;
  validFrom?: string;
  validTo?: string;
  visibility: "owner";
  createdAt: number;
  updatedAt: number;
};

const KINDS = [
  "decision",
  "fact",
  "preference",
  "note",
  "person",
  "company",
  "commitment",
  "journal",
];

const CAPABILITIES = {
  version: 1,
  kinds: KINDS,
  query: ["get", "history", "list", "graph"],
  command: ["create", "patch", "archive", "restore", "revert", "link", "unlink"],
  historyAuthorship: true,
  limits: { title: 200, markdown: 65_536, reason: 500 },
};

const LIST_MAX = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Local noon, so "today" is the same day in every time zone the runner uses.
const NOW = new Date(2026, 5, 10, 12, 0, 0);

class FakeTyped {
  records = new Map<string, Record_[]>();
  edges: Edge[] = [];
  commands: Record<string, unknown>[] = [];
  queries: Record<string, unknown>[] = [];
  clock = NOW.getTime() - 30 * 86_400_000;
  // Seeded records are spread over the past month; records made during the
  // test are stamped a minute apart just before NOW.
  live = false;
  nextId = 1;

  goLive() {
    this.live = true;
    this.clock = NOW.getTime() - 30 * 60_000;
  }

  head(id: string) {
    const revisions = this.records.get(id);
    return revisions ? revisions[revisions.length - 1] : undefined;
  }

  seed(fields: Partial<Record_> & Pick<Record_, "title" | "kind">) {
    const id = `auth_fictional_${this.nextId++}`;
    // Diary entries are stamped on their own day, a little after the last one.
    const day =
      fields.kind === "journal" && fields.occurredOn
        ? new Date(`${fields.occurredOn}T08:00:00`).getTime()
        : 0;
    const earlier = [...this.records.values()].filter(
      ([first]) => first.kind === "journal" && first.occurredOn === fields.occurredOn,
    ).length;
    const at = day
      ? Math.min(day + earlier * 95 * 60_000, NOW.getTime())
      : (this.clock += this.live ? 60_000 : 3 * 86_400_000);
    const page: Record_ = {
      id,
      namespace: fields.kind === "journal" ? "journal" : "memory",
      slug: `${fields.kind}-${id}`,
      markdown: fields.title,
      revision: 1,
      archived: false,
      createdAt: at,
      updatedAt: at,
      visibility: "owner",
      ...fields,
    };
    this.records.set(id, [page]);
    return page;
  }

  append(id: string, change: Partial<Record_>) {
    const head = this.head(id)!;
    const next = {
      ...head,
      ...change,
      revision: head.revision + 1,
      updatedAt: (this.clock += 60_000),
    };
    this.records.get(id)!.push(next);
    return next;
  }

  link(from: Record_, to: Record_, predicate: string, extra: Partial<Edge> = {}) {
    const edge: Edge = {
      id: `edge_fictional_${this.edges.length + 1}`,
      fromId: from.id,
      toId: to.id,
      predicate,
      label: predicate,
      visibility: "owner",
      createdAt: this.clock,
      updatedAt: this.clock,
      ...extra,
    };
    this.edges.push(edge);
    return edge;
  }

  peer(id: string) {
    const p = this.head(id)!;
    return {
      id: p.id,
      namespace: p.namespace,
      slug: p.slug,
      title: p.title,
      kind: p.kind,
      visibility: p.visibility,
    };
  }

  async handle(route: Route) {
    const request = route.request();
    const body = request.postDataJSON() as Record<string, unknown>;
    const fail = (status: number, code: string) =>
      route.fulfill({ status, json: { error: `${code}: fictional`, code } });
    if (request.method() !== "POST") return fail(400, "AUTHORED_INVALID");

    if (request.url().endsWith("/api/authored/v1/query")) {
      this.queries.push(body);
      if (body.op === "capabilities")
        return route.fulfill({ json: { capabilities: CAPABILITIES } });
      if (body.op === "list") {
        let pages = [...this.records.values()].map((revisions) => revisions[revisions.length - 1]);
        if (body.kind) pages = pages.filter((p) => p.kind === body.kind);
        if (body.occurredOn) pages = pages.filter((p) => p.occurredOn === body.occurredOn);
        // As the gateway pages an owner's list: 1000 at a time by namespace and slug.
        const key = (p: Record_) => `${p.namespace}\u0000${p.slug}`;
        pages.sort((a, b) => (key(a) < key(b) ? -1 : 1));
        if (typeof body.after === "string") {
          const [ns, slug] = body.after.split("/");
          pages = pages.filter((p) => key(p) > `${ns}\u0000${slug}`);
        }
        if (pages.length <= LIST_MAX) return route.fulfill({ json: { pages } });
        const shown = pages.slice(0, LIST_MAX);
        const last = shown[LIST_MAX - 1];
        return route.fulfill({
          json: { pages: shown, nextCursor: `${last.namespace}/${last.slug}` },
        });
      }
      const revisions = this.records.get(String(body.id));
      if (!revisions) return fail(404, "AUTHORED_NOT_FOUND");
      if (body.op === "get")
        return route.fulfill({ json: { page: revisions[revisions.length - 1] } });
      if (body.op === "history") {
        return route.fulfill({
          json: { pages: [...revisions].reverse().map((p) => ({ ...p, actorId: "owner" })) },
        });
      }
      if (body.op === "graph") {
        const id = String(body.id);
        const edges = this.edges
          .filter((e) => e.fromId === id || e.toId === id)
          .map((e) => {
            const out = e.fromId === id;
            return {
              ...e,
              direction: out ? "out" : "in",
              peer: this.peer(out ? e.toId : e.fromId),
            };
          });
        return route.fulfill({ json: { edges } });
      }
      return fail(400, "AUTHORED_INVALID");
    }

    this.commands.push(body);
    if (!UUID.test(String(body.requestId ?? ""))) return fail(400, "AUTHORED_INVALID");
    if (body.op === "create") {
      if (body.kind === "journal" && !body.occurredOn) return fail(400, "AUTHORED_INVALID");
      const page = this.seed(body as unknown as Record_);
      return route.fulfill({ json: { page, replayed: false } });
    }
    const head = this.head(String(body.id));
    if (!head) return fail(404, "AUTHORED_NOT_FOUND");
    if (body.expectedRevision !== head.revision) return fail(409, "AUTHORED_CONFLICT");
    if (body.op === "patch") {
      const change: Partial<Record_> = {};
      if (typeof body.title === "string") change.title = body.title;
      if (typeof body.markdown === "string") change.markdown = body.markdown;
      return route.fulfill({ json: { page: this.append(head.id, change), replayed: false } });
    }
    if (body.op === "archive" || body.op === "restore") {
      return route.fulfill({
        json: { page: this.append(head.id, { archived: body.op === "archive" }), replayed: false },
      });
    }
    if (body.op === "link") {
      const target = this.head(String(body.toId));
      if (!target) return fail(404, "AUTHORED_NOT_FOUND");
      if (head.archived || target.archived) return fail(409, "AUTHORED_CONFLICT");
      if (
        this.edges.some(
          (e) => e.fromId === head.id && e.toId === target.id && e.predicate === body.predicate,
        )
      ) {
        return fail(409, "AUTHORED_CONFLICT");
      }
      const edge = this.link(head, target, String(body.predicate), {
        ...(body.label ? { label: String(body.label) } : {}),
        ...(body.validFrom ? { validFrom: String(body.validFrom) } : {}),
        ...(body.validTo ? { validTo: String(body.validTo) } : {}),
      });
      return route.fulfill({ json: { page: this.append(head.id, {}), replayed: false, edge } });
    }
    if (body.op === "unlink") {
      const index = this.edges.findIndex(
        (e) => e.fromId === head.id && e.toId === body.toId && e.predicate === body.predicate,
      );
      if (index < 0) return fail(404, "AUTHORED_NOT_FOUND");
      const [edge] = this.edges.splice(index, 1);
      return route.fulfill({ json: { page: this.append(head.id, {}), replayed: false, edge } });
    }
    return fail(400, "AUTHORED_INVALID");
  }
}

async function signIn(page: Page) {
  const configDir = process.env.OMNESIS_PORTAL_TEST_CONFIG_DIR;
  if (!configDir) throw new Error("An isolated portal test gateway is required.");
  const { readInstanceToken } = await import("../scripts/lib/instance-token.mjs");
  const token = readInstanceToken(configDir);
  expect((await page.request.post("/portal/api/login", { data: { token } })).ok()).toBe(true);
  await page.clock.setFixedTime(NOW);
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function withFake(page: Page) {
  const fake = new FakeTyped();
  await page.route("**/api/authored/v1/**", (route) => fake.handle(route));
  return fake;
}

/** A synthetic household: a few memories and a fortnight of diary. */
function seedHousehold(fake: FakeTyped) {
  const sam = fake.seed({
    kind: "person",
    title: "Sam Rivera",
    markdown: "Neighbour; waters the plants when we travel.",
  });
  const studio = fake.seed({
    kind: "company",
    title: "Example Robotics",
    markdown: "Sam's employer.",
  });
  const wifi = fake.seed({
    kind: "fact",
    title: "Office wifi is on the second floor",
    markdown: "Guest network, ask the front desk.",
  });
  fake.seed({ kind: "preference", title: "Morning meetings, before eleven" });
  fake.seed({
    kind: "commitment",
    title: "Send the budget draft by Friday",
    occurredOn: "2026-06-12",
  });
  fake.seed({
    kind: "decision",
    title: "One shared family calendar",
    visibility: "shared",
    markdown: "Everyone adds trips there.",
  });
  fake.seed({ kind: "note", title: "Spring offsite ideas", markdown: "- Lake cabin\n- Rail trip" });
  fake.seed({ kind: "fact", title: "Old locker code", archived: true });
  fake.link(sam, studio, "works_at", { validFrom: "2024-03-01" });
  fake.link(wifi, sam, "mentions");
  fake.seed({
    kind: "journal",
    title: "Long walk",
    markdown: "## Long walk\nSaw herons by the river.",
    occurredOn: "2026-06-10",
  });
  fake.seed({
    kind: "journal",
    title: "Read two chapters",
    markdown: "Read two chapters of the **garden book**.",
    occurredOn: "2026-06-10",
  });
  fake.seed({
    kind: "journal",
    title: "Planted tomatoes",
    markdown: "Planted tomatoes and basil.",
    occurredOn: "2026-06-08",
  });
  fake.seed({
    kind: "journal",
    title: "Quiet day",
    markdown: "Quiet day at home.",
    occurredOn: "2026-06-03",
  });
  fake.goLive();
  return { sam, studio, wifi };
}

async function shoot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: info.outputPath(`${name}-mobile.png`), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
}

const nav = (page: Page, name: string) =>
  page.getByRole("navigation").getByRole("link", { name, exact: true });

test("Memory replaces Decisions; quick add files a typed, private record", async ({
  page,
}, info) => {
  await signIn(page);
  const fake = await withFake(page);
  seedHousehold(fake);
  await page.goto("/portal/");
  await expect(nav(page, "Decisions")).toHaveCount(0);
  await nav(page, "Memory").first().click();
  await expect(page).toHaveURL(/\/portal\/memory$/);
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  await expect(nav(page, "Journal").first()).toBeVisible();

  // Journal entries and forgotten records stay out of the everyday list; slugs never show.
  await expect(page.locator(".memory-row")).toHaveCount(7);
  await expect(page.getByText("fact-auth_fictional_3")).toHaveCount(0);
  await page.getByRole("button", { name: "People (1)" }).click();
  await expect(page.locator(".memory-row")).toHaveCount(1);
  await page.getByRole("button", { name: /^All/ }).click();

  await page
    .getByRole("radiogroup", { name: "Kind of memory" })
    .getByText("Preference", { exact: true })
    .click();
  await page.getByLabel("What to remember").fill("Aisle seats on long flights");
  await page.getByRole("button", { name: "Remember Preference" }).click();
  await expect(
    page.locator(".privacy-banner", { hasText: "Remembered “Aisle seats on long flights”." }),
  ).toBeVisible();
  const create = fake.commands.at(-1)!;
  expect(create).toMatchObject({
    op: "create",
    namespace: "memory",
    kind: "preference",
    visibility: "owner",
    title: "Aisle seats on long flights",
  });
  expect(String(create.slug)).toMatch(/^aisle-seats-on-long-flights-[0-9a-f]{8}$/);
  await expect(page.locator(".memory-row.fresh")).toContainText("Aisle seats on long flights");

  await shoot(page, info, "memory-list");
});

test("a memory's related items can be added and removed; forgetting can be undone", async ({
  page,
}, info) => {
  await signIn(page);
  const fake = await withFake(page);
  const { sam, studio, wifi } = seedHousehold(fake);
  await page.goto(`/portal/memory/${sam.id}`);
  await expect(page.getByRole("heading", { name: "Sam Rivera" })).toBeVisible();

  const related = page.locator(".memory-related-list");
  await expect(related.locator(".memory-related-row")).toHaveCount(2);
  await expect(related).toContainText("Example Robotics");
  await expect(related).toContainText("Office wifi is on the second floor");

  await page.getByRole("button", { name: "Add related item" }).click();
  await page.getByLabel("Find an item").fill("calendar");
  await page.getByLabel("How it relates").selectOption("knows");
  await page.getByRole("button", { name: "Add link" }).click();
  await expect(
    page.locator(".privacy-banner", { hasText: "Linked to “One shared family calendar”." }),
  ).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({
    op: "link",
    id: sam.id,
    expectedRevision: 1,
    predicate: "knows",
  });
  await expect(related.locator(".memory-related-row")).toHaveCount(3);

  await shoot(page, info, "memory-record");

  await page.getByRole("button", { name: `Remove the link to ${studio.title}` }).click();
  await page.locator(".confirm-modal").getByRole("button", { name: "Remove" }).click();
  await expect(page.locator(".privacy-banner", { hasText: "Link removed." })).toBeVisible();
  expect(fake.commands.at(-1)).toMatchObject({
    op: "unlink",
    id: sam.id,
    toId: studio.id,
    predicate: "works_at",
  });
  await expect(related.locator(".memory-related-row")).toHaveCount(2);

  // An incoming link is removed from its source, at the source's revision.
  await page.getByRole("button", { name: `Remove the link to ${wifi.title}` }).click();
  await page.locator(".confirm-modal").getByRole("button", { name: "Remove" }).click();
  await expect.poll(() => fake.commands.at(-1)?.id).toBe(wifi.id);
  expect(fake.commands.at(-1)).toMatchObject({
    op: "unlink",
    id: wifi.id,
    toId: sam.id,
    expectedRevision: 1,
  });
  await expect(related.locator(".memory-related-row")).toHaveCount(1);
  await expect(related).toContainText("One shared family calendar");

  await page.getByRole("button", { name: "Forget" }).click();
  await page.locator(".confirm-modal").getByRole("button", { name: "Forget" }).click();
  await expect(
    page.locator(".privacy-banner", { hasText: "Forgotten. You can restore it at any time." }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(page.locator(".privacy-banner", { hasText: "Restored." })).toBeVisible();

  // History and the full editor stay one click away.
  await page.getByRole("button", { name: "History", exact: true }).click();
  const revisions = page.getByRole("list", { name: "Revisions, newest first" });
  await expect(revisions.getByRole("button", { pressed: true })).toContainText("Revision 5");
  await page.getByRole("button", { name: "Memory", exact: true }).click();
  await page.getByRole("link", { name: "Open in the full editor" }).click();
  await expect(page).toHaveURL(new RegExp(`/portal/authored/${sam.id}$`));
  await expect(nav(page, "Memory").first()).toHaveAttribute("aria-current", "page");
});

test("Journal: quick append, day navigation and the timeline", async ({ page }, info) => {
  await signIn(page);
  const fake = await withFake(page);
  seedHousehold(fake);
  await page.goto("/portal/journal");
  await expect(page.getByRole("heading", { name: "Journal", exact: true })).toBeVisible();
  await expect(page.locator("#journal-day-heading")).toHaveText("Today");
  await expect(page.locator(".journal-entry")).toHaveCount(2);

  await page
    .getByLabel("New journal entry")
    .fill("Fixed the gate latch.\nIt sticks less in the rain now.");
  await page.getByLabel("New journal entry").press("ControlOrMeta+Enter");
  await expect(page.locator(".journal-entry")).toHaveCount(3);
  expect(fake.commands.at(-1)).toMatchObject({
    op: "create",
    namespace: "journal",
    kind: "journal",
    occurredOn: "2026-06-10",
    visibility: "owner",
    title: "Fixed the gate latch.",
  });

  await shoot(page, info, "journal-today");

  await page.getByRole("button", { name: "Previous day" }).click();
  await expect(page).toHaveURL(/\/portal\/journal\/2026-06-09$/);
  await expect(page.getByText("No entries for this day.")).toBeVisible();
  await page.getByRole("link", { name: /Earlier entry/ }).click();
  await expect(page).toHaveURL(/\/portal\/journal\/2026-06-08$/);
  await expect(page.locator(".journal-entry")).toContainText("Planted tomatoes and basil.");

  const timeline = page.locator(".journal-timeline");
  await expect(timeline.locator("li")).toHaveCount(3);
  await timeline.getByRole("link", { name: /Jun 3/ }).click();
  await expect(page).toHaveURL(/\/portal\/journal\/2026-06-03$/);
  await expect(timeline.locator("li.current")).toContainText("1 entry");

  await page.getByRole("button", { name: "Today" }).click();
  await expect(page).toHaveURL(/\/portal\/journal\/2026-06-10$/);

  await page
    .locator(".journal-entry")
    .first()
    .getByRole("link", { name: /Open entry/ })
    .click();
  await expect(page.getByRole("link", { name: /← Journal/ })).toBeVisible();
  await shoot(page, info, "journal-entry");
});

test("an imported library of 2,500 records lists in full and loads nothing remote", async ({
  page,
}, info) => {
  await signIn(page);
  const fake = await withFake(page);
  const remote: string[] = [];
  page.on("request", (request) => {
    const host = new URL(request.url()).hostname;
    if (host !== "localhost" && host !== "127.0.0.1") remote.push(request.url());
  });
  const TRACKER = "https://tracker.example.invalid";
  const untrusted = [
    "Imported from an old notebook.",
    `![pixel](${TRACKER}/pixel.png)`,
    `<img src="${TRACKER}/raw.png"> <video poster="${TRACKER}/poster.png"></video>`,
    `<style>@import url(${TRACKER}/s.css);</style>`,
    `[source](${TRACKER}/page)`,
  ].join("\n\n");
  const kinds = ["fact", "note", "person", "preference", "decision"];
  // Seeds are three days apart; start far enough back that the newest is not in the future.
  fake.clock = NOW.getTime() - 7_600 * 86_400_000;
  for (let i = 0; i < 2_400; i++) {
    fake.seed({
      kind: kinds[i % kinds.length],
      title: `Imported note ${String(i).padStart(4, "0")}`,
    });
  }
  const tracked = fake.seed({
    kind: "note",
    title: "Imported with a tracker",
    markdown: untrusted,
  });
  for (let i = 0; i < 100; i++) {
    const day = `2026-0${1 + (i % 5)}-${String(1 + (i % 28)).padStart(2, "0")}`;
    fake.seed({ kind: "journal", title: `Day ${i}`, markdown: `Day ${i}`, occurredOn: day });
  }
  fake.seed({
    kind: "journal",
    title: "Tracked day",
    markdown: untrusted,
    occurredOn: "2026-06-10",
  });
  fake.goLive();

  await page.goto("/portal/memory");
  await expect(page.getByRole("button", { name: "All (2,401)" })).toBeVisible();
  const lists = fake.queries.filter((q) => q.op === "list" && !q.kind);
  expect(lists.map((q) => q.after ?? null)).toEqual([null, expect.any(String), expect.any(String)]);
  // A compact first window; scrolling to the end draws more.
  await expect(page.locator(".memory-row")).toHaveCount(200);
  await page.screenshot({ path: info.outputPath("memory-imported-top-desktop.png") });
  await page.locator(".memory-row").last().scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 20_000);
  await expect(page.locator(".memory-row")).toHaveCount(400);
  // Every record is reachable by search, not just the drawn rows.
  await page.getByRole("searchbox", { name: "Find" }).fill("tracker");
  await expect(page.locator(".memory-row")).toHaveCount(1);
  await page.evaluate(() => window.scrollTo(0, 0));
  await shoot(page, info, "memory-imported-list");

  await page.locator(".memory-row a").first().click();
  const article = page.locator("article.doc-content");
  await expect(article).toContainText("Imported from an old notebook.");
  await expect(article).toContainText(`[pixel] (${TRACKER}/pixel.png)`);
  await expect(article).toContainText(`<img src="${TRACKER}/raw.png">`);
  await expect(article.locator("img, video, style, link")).toHaveCount(0);
  await shoot(page, info, "memory-imported-record");

  // The editor's record, its history and the Markdown preview.
  await page.goto(`/portal/authored/${tracked.id}`);
  await expect(page.locator("article.doc-content").first()).toContainText("[pixel]");
  await page.getByRole("button", { name: "History", exact: true }).click();
  const revisions = page.getByRole("list", { name: "Revisions, newest first" });
  await expect(revisions).toBeVisible();
  await page.getByRole("button", { name: "Show formatted text" }).click();
  await expect(page.locator("article.doc-content").last()).toContainText("[pixel]");
  await expect(page.locator("article.doc-content img")).toHaveCount(0);
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Preview" }).click();
  await expect(page.locator(".authored-preview")).toContainText("[pixel]");
  await expect(page.locator(".authored-preview img")).toHaveCount(0);
  await shoot(page, info, "editor-imported-preview");

  await page.goto("/portal/journal");
  await expect(page.locator(".journal-entry")).toContainText("Imported from an old notebook.");
  await expect(page.locator(".journal-entry img")).toHaveCount(0);
  await shoot(page, info, "journal-imported");

  expect(remote).toEqual([]);
});

test("a gateway with only decisions keeps Memory but offers no Journal", async ({ page }) => {
  await signIn(page);
  await page.route("**/api/authored/v1/**", async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (body.op === "capabilities") {
      return route.fulfill({
        json: {
          capabilities: {
            version: 1,
            query: ["get", "history", "list"],
            command: ["create", "patch", "archive", "restore", "revert"],
          },
        },
      });
    }
    return route.fulfill({ json: { pages: [] } });
  });
  await page.goto("/portal/memory");
  await expect(page.getByRole("heading", { name: "Memory", exact: true })).toBeVisible();
  await expect(nav(page, "Journal")).toHaveCount(0);
  await expect(page.getByRole("radiogroup", { name: "Kind of memory" })).toHaveCount(0);
  await page.goto("/portal/journal");
  await expect(page.getByRole("heading", { name: "Journal isn't available" })).toBeVisible();
});
