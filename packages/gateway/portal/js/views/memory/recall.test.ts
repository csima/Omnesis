// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * The recall panels in a DOM: hidden where recall is not served, only the
 * newest answer reaches the screen, a selected result shows whether its
 * version still stands, a suggestion with moved evidence cannot be
 * accepted, a conflict reloads, the daily recap is opt-in and writes a
 * missing day once, a new day never shows the old day's recap, and record
 * text is always text. All data is fictional.
 */

import { h, render } from "preact";
import { act } from "preact/test-utils";
import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

const api = vi.hoisted(() => ({
  recallCapabilities: vi.fn(),
  searchRecall: vi.fn(),
  recallEvidence: vi.fn(),
  listProposals: vi.fn(),
  dailyStatus: vi.fn(),
  recallSettings: vi.fn(),
  saveRecallSettings: vi.fn(),
  proposeMemory: vi.fn(),
  acceptProposal: vi.fn(),
  rejectProposal: vi.fn(),
  runDigest: vi.fn(),
}));
vi.mock("./recall-api.js", () => api);
const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("../../lib/router.js", () => ({ navigate, onRouteChange: vi.fn(() => () => {}), parseRoute: vi.fn(), replaceUrl: vi.fn() }));

// @ts-expect-error — portal modules are plain JS without sibling declarations.
import { AuthoredError } from "../authored/api.js";
import {
  RECALL_PANELS,
  RecallDailyPanel,
  RecallRecordPanel,
  RecallSearchPanel,
  RecallSuggestionsPanel,
  announceRecallChange,
  installRecallPanels,
  resetRecallFeatures,
  // @ts-expect-error — portal modules are plain JS without sibling declarations.
} from "./recall.js";

const CAPABILITIES = {
  version: 1,
  query: ["capabilities", "search", "evidence", "proposals", "daily", "settings"],
  command: ["settings", "propose", "accept", "reject", "digest"],
  scopes: ["memory", "journal", "sources"],
  sourcesAvailable: true,
  kinds: ["fact", "preference", "note", "person", "company", "commitment"],
  limits: { text: 200, results: 50, evidence: 20 },
};

const REF_A = { source: "authored", pageId: "pg_fictional_a", revision: 4 };
const REF_B = { source: "document", documentId: "doc-fictional-b", contentHash: "sha256:b" };
const hit = (ref: Record<string, unknown>, title: string, over: Record<string, unknown> = {}) => ({
  ref,
  scope: ref.source === "document" ? "sources" : "memory",
  title,
  snippet: `${title} snippet`,
  score: 1,
  updatedAt: 1_767_000_000_000,
  ...over,
});
const proposal = (over: Record<string, unknown> = {}) => ({
  id: "prop_000000000000000000000001",
  status: "pending",
  origin: "owner",
  kind: "fact",
  title: "Maya Reeves prefers morning calls",
  markdown: "Maya Reeves prefers calls before 10:00.",
  evidence: [{ ...REF_A, status: "current", title: "Call notes" }],
  createdAt: 1_767_000_000_000,
  ...over,
});
const PAGE = {
  id: "pg_fictional_new",
  namespace: "memory",
  slug: "maya-reeves-mornings",
  title: "Maya Reeves prefers morning calls",
  markdown: "Maya Reeves prefers calls before 10:00.",
  revision: 1,
  archived: false,
  createdAt: 1_767_000_000_000,
  updatedAt: 1_767_000_000_000,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let host: HTMLElement;
let doc: Document;
let win: Window & typeof globalThis;
let originalDocument: typeof globalThis.document | undefined;
let originalWindow: typeof globalThis.window | undefined;

beforeAll(() => {
  originalDocument = globalThis.document;
  originalWindow = globalThis.window;
  const parsed = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, { document: parsed.document, window: parsed.window });
  doc = parsed.document as unknown as Document;
  win = parsed.window as unknown as Window & typeof globalThis;
  host = doc.querySelector("#app") as HTMLElement;
});

afterAll(() => {
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else globalThis.document = originalDocument;
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else globalThis.window = originalWindow;
});

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  navigate.mockReset();
  resetRecallFeatures();
  api.recallCapabilities.mockResolvedValue(CAPABILITIES);
  api.recallEvidence.mockImplementation(async (refs: Array<Record<string, unknown>>) =>
    refs.map((ref) => ({ ...ref, status: "current", title: "Call notes" })));
});

afterEach(async () => {
  await act(() => render(null, host));
  vi.useRealTimers();
});

async function mount(component: unknown, props: Record<string, unknown> = {}) {
  await act(async () => { render(h(component as never, props), host); });
  await flush();
}

async function flush() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
}

const text = () => host.textContent ?? "";
const buttons = () => [...host.querySelectorAll("button")] as HTMLButtonElement[];
const button = (label: string) => {
  const found = buttons().find((b) => b.textContent?.trim() === label);
  if (!found) throw new Error(`no button "${label}" in: ${buttons().map((b) => b.textContent?.trim()).join(" | ")}`);
  return found;
};

async function click(element: Element) {
  await act(async () => { element.dispatchEvent(new win.Event("click", { bubbles: true, cancelable: true })); });
  await flush();
}

async function typeInto(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new win.Event("input", { bubbles: true }));
  });
}

async function submit(form: Element) {
  await act(async () => { form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
}

describe("where recall is not served", () => {
  test.each([
    ["search", RecallSearchPanel, {}],
    ["suggestions", RecallSuggestionsPanel, {}],
    ["daily", RecallDailyPanel, { day: "2026-03-09" }],
  ])("the %s panel renders nothing and reads nothing", async (_label, panel, props) => {
    api.recallCapabilities.mockResolvedValue(null);
    await mount(panel, props);
    expect(host.innerHTML).toBe("");
    expect(api.searchRecall).not.toHaveBeenCalled();
    expect(api.listProposals).not.toHaveBeenCalled();
    expect(api.recallSettings).not.toHaveBeenCalled();
  });

  test("a failed capability read is not kept: the next panel asks again", async () => {
    api.recallCapabilities.mockResolvedValueOnce(null);
    await mount(RecallSearchPanel);
    expect(host.querySelector("form")).toBeNull();
    await act(() => render(null, host));
    await mount(RecallSearchPanel);
    expect(host.querySelector("form[role=search]")).not.toBeNull();
    expect(api.recallCapabilities).toHaveBeenCalledTimes(2);
  });
});

describe("memory.search", () => {
  test("only the newest search reaches the screen", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    api.searchRecall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    await mount(RecallSearchPanel);
    const input = host.querySelector("input[type=search]") as HTMLInputElement;
    const form = host.querySelector("form[role=search]")!;

    await typeInto(input, "maya");
    await submit(form);
    await typeInto(input, "maya reeves");
    await submit(form);
    expect(api.searchRecall).toHaveBeenCalledTimes(2);
    expect(api.searchRecall.mock.calls[0]![1].signal.aborted).toBe(true);

    await act(async () => { second.resolve({ hits: [hit(REF_A, "Newest answer")], sources: {} }); });
    await act(async () => { first.resolve({ hits: [hit(REF_B, "Stale answer")], sources: {} }); });
    await flush();
    expect(text()).toContain("Newest answer");
    expect(text()).not.toContain("Stale answer");
  });

  test("searches after a pause in typing, and clearing the box clears the results", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    api.searchRecall.mockResolvedValue({ hits: [hit(REF_A, "Call notes")], sources: {} });
    await mount(RecallSearchPanel);
    const input = host.querySelector("input[type=search]") as HTMLInputElement;
    await typeInto(input, "m");
    await typeInto(input, "ma");
    await typeInto(input, "maya");
    expect(api.searchRecall).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(300); });
    await flush();
    expect(api.searchRecall).toHaveBeenCalledTimes(1);
    expect(api.searchRecall.mock.calls[0]![0]).toEqual({ text: "maya", limit: 20 });
    expect(text()).toContain("Call notes");

    await typeInto(input, "");
    await flush();
    expect(host.querySelector(".recall-results")).toBeNull();
  });

  test("narrowing the scopes sends only those", async () => {
    api.searchRecall.mockResolvedValue({ hits: [], sources: {} });
    await mount(RecallSearchPanel);
    const sources = [...host.querySelectorAll(".recall-scope")].find((label) => label.textContent?.includes("Sources"))!;
    await act(async () => { sources.querySelector("input")!.dispatchEvent(new win.Event("change", { bubbles: true })); });
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    expect(api.searchRecall.mock.calls.at(-1)![0]).toEqual({ text: "maya", scopes: ["memory", "journal"], limit: 20 });
    expect(text()).toContain("Nothing found for “maya”.");
  });

  test("a failed search shows no earlier results and offers a retry", async () => {
    api.searchRecall
      .mockResolvedValueOnce({ hits: [hit(REF_A, "Earlier result")], sources: {} })
      .mockRejectedValueOnce(new AuthoredError("server"))
      .mockResolvedValueOnce({ hits: [hit(REF_A, "After retry")], sources: {} });
    await mount(RecallSearchPanel);
    const input = host.querySelector("input[type=search]") as HTMLInputElement;
    await typeInto(input, "maya");
    await submit(host.querySelector("form[role=search]")!);
    expect(text()).toContain("Earlier result");
    await typeInto(input, "maya r");
    await submit(host.querySelector("form[role=search]")!);
    expect(text()).not.toContain("Earlier result");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Something went wrong on the gateway");
    await click(button("Try again"));
    expect(text()).toContain("After retry");
  });

  test("says when sources could not be searched", async () => {
    api.searchRecall.mockResolvedValue({ hits: [hit(REF_A, "Call notes")], sources: { memory: "ok", journal: "ok", sources: "unavailable" } });
    await mount(RecallSearchPanel);
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    expect(text()).toContain("Sources couldn't be searched this time");
  });

  test("selecting a result checks its version and lets the owner suggest it", async () => {
    api.searchRecall.mockResolvedValue({ hits: [hit(REF_A, "Call notes", { citable: true })], sources: {} });
    api.proposeMemory.mockResolvedValue({ proposal: proposal(), replayed: false });
    await mount(RecallSearchPanel);
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    const select = host.querySelector(".recall-hit-select")!;
    await click(select);
    expect(select.getAttribute("aria-expanded")).toBe("true");
    expect(api.recallEvidence).toHaveBeenCalledWith([REF_A], expect.objectContaining({ signal: expect.anything() }));
    expect(text()).toContain("This is still how it reads.");
    expect(text()).toContain("Revision 4");
    const open = host.querySelector(".recall-detail a.recall-open") as HTMLAnchorElement;
    expect(open.getAttribute("href")).toBe("/portal/memory/pg_fictional_a");

    await click(button("Suggest as memory"));
    const title = host.querySelector(".recall-propose input[type=text]") as HTMLInputElement;
    expect(title.value).toBe("Call notes");
    await typeInto(title, "Maya Reeves prefers morning calls");
    await submit(host.querySelector(".recall-propose")!);
    expect(api.proposeMemory).toHaveBeenCalledTimes(1);
    const command = api.proposeMemory.mock.calls[0]![0];
    expect(command).toMatchObject({ kind: "fact", title: "Maya Reeves prefers morning calls", evidence: [REF_A] });
    expect(typeof command.requestId).toBe("string");
    expect(text()).toContain("Suggested. Review it under Suggestions.");
  });

  test("a result whose version changed, or that recall wrote, cannot back a suggestion", async () => {
    api.searchRecall.mockResolvedValue({
      hits: [hit(REF_A, "Moved on"), hit({ ...REF_A, pageId: "pg_recap" }, "Daily summary", { citable: false, scope: "journal", occurredOn: "2026-03-09" })],
      sources: {},
    });
    api.recallEvidence.mockImplementation(async (refs: Array<Record<string, unknown>>) =>
      refs.map((ref) => ({ ...ref, status: ref.pageId === "pg_fictional_a" ? "changed" : "current" })));
    await mount(RecallSearchPanel);
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    const [moved, recap] = [...host.querySelectorAll(".recall-hit-select")];
    await click(moved!);
    expect(text()).toContain("This has changed since this version.");
    expect(buttons().some((b) => b.textContent?.includes("Suggest as memory"))).toBe(false);
    await click(recap!);
    expect(text()).toContain("Recall wrote this itself");
    expect(buttons().some((b) => b.textContent?.includes("Suggest as memory"))).toBe(false);
    expect((host.querySelector(".recall-detail a.recall-open") as HTMLAnchorElement).getAttribute("href")).toBe("/portal/journal/2026-03-09");
  });

  test("an evidence answer for an earlier selection is never shown against a later one", async () => {
    const slow = deferred<unknown>();
    api.searchRecall.mockResolvedValue({ hits: [hit(REF_A, "First"), hit(REF_B, "Second")], sources: {} });
    api.recallEvidence
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce([{ ...REF_B, status: "current", title: "Second" }]);
    await mount(RecallSearchPanel);
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    const [first, second] = [...host.querySelectorAll(".recall-hit-select")];
    await click(first!);
    await click(second!);
    await act(async () => { slow.resolve([{ ...REF_A, status: "withdrawn" }]); });
    await flush();
    expect(text()).not.toContain("This is no longer available.");
    expect(text()).toContain("This is still how it reads.");
  });

  test("Memory results open through onOpen; documents navigate", async () => {
    const onOpen = vi.fn();
    api.searchRecall.mockResolvedValue({ hits: [hit(REF_A, "Record"), hit(REF_B, "Document")], sources: {} });
    await mount(RecallSearchPanel, { onOpen });
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    const [record, document] = [...host.querySelectorAll(".recall-hit-select")];
    await click(record!);
    await click(host.querySelector(".recall-detail a.recall-open")!);
    expect(onOpen).toHaveBeenCalledWith("pg_fictional_a");
    await click(document!);
    await click(host.querySelector(".recall-detail a.recall-open")!);
    expect(navigate).toHaveBeenCalledWith("/portal/doc/doc-fictional-b");
  });

  test("titles and snippets are text, never markup", async () => {
    api.searchRecall.mockResolvedValue({
      hits: [hit(REF_A, "<img src=x onerror=alert(1)>", { snippet: "<script>alert(2)</script>" })],
      sources: {},
    });
    await mount(RecallSearchPanel);
    await typeInto(host.querySelector("input[type=search]") as HTMLInputElement, "maya");
    await submit(host.querySelector("form[role=search]")!);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("script")).toBeNull();
    expect(text()).toContain("<img src=x onerror=alert(1)>");
  });
});

describe("memory.suggestions", () => {
  test("a suggestion whose evidence moved cannot be accepted, and says why", async () => {
    api.listProposals.mockResolvedValue({
      proposals: [
        proposal({ id: "blocked", evidence: [{ ...REF_A, status: "changed", title: "Call notes" }] }),
        proposal({ id: "stale", status: "stale", title: "Stale suggestion" }),
      ],
    });
    await mount(RecallSuggestionsPanel);
    const [blocked, stale] = [...host.querySelectorAll(".recall-proposal")];
    const accept = [...blocked!.querySelectorAll("button")].find((b) => b.textContent === "Accept…") as HTMLButtonElement;
    expect(accept.disabled).toBe(true);
    const note = blocked!.querySelector(`[id="${accept.getAttribute("aria-describedby") ?? "missing"}"]`);
    expect(note?.textContent).toContain("can't be accepted as it stands");
    expect(blocked!.querySelector(".recall-evidence-item.changed")?.textContent).toContain("Changed since");
    expect([...stale!.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Dismiss…"]);
    expect(stale!.textContent).toContain("Its evidence changed after it was suggested");
  });

  test("accepting writes the memory, tells the page, and links to it", async () => {
    const onChanged = vi.fn();
    api.listProposals.mockResolvedValue({ proposals: [proposal()] });
    api.acceptProposal.mockResolvedValue({ proposal: proposal({ status: "accepted", pageId: PAGE.id }), page: PAGE, replayed: false });
    await mount(RecallSuggestionsPanel, { onChanged });
    await click(button("Accept…"));
    const title = host.querySelector(".recall-accept input[type=text]") as HTMLInputElement;
    await typeInto(title, "Maya Reeves calls early");
    await submit(host.querySelector(".recall-accept")!);
    const command = api.acceptProposal.mock.calls[0]![0];
    expect(command).toMatchObject({ id: "prop_000000000000000000000001", title: "Maya Reeves calls early" });
    expect(command).not.toHaveProperty("markdown");
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(text()).toContain("Kept “Maya Reeves prefers morning calls” in Memory.");
    expect(host.querySelector(".recall-notice a")?.getAttribute("href")).toBe("/portal/memory/pg_fictional_new");
    expect(api.listProposals).toHaveBeenCalledTimes(2);
  });

  test("a conflict on accept reloads and warns instead of writing", async () => {
    const onChanged = vi.fn();
    api.listProposals
      .mockResolvedValueOnce({ proposals: [proposal()] })
      .mockResolvedValueOnce({ proposals: [proposal({ status: "stale" })] });
    api.acceptProposal.mockRejectedValue(new AuthoredError("conflict", { status: 409 }));
    await mount(RecallSuggestionsPanel, { onChanged });
    await click(button("Accept…"));
    await submit(host.querySelector(".recall-accept")!);
    expect(onChanged).not.toHaveBeenCalled();
    expect(api.listProposals).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Its evidence changed just now, so it wasn't accepted.");
    expect(buttons().some((b) => b.textContent === "Accept…")).toBe(false);
  });

  test("a failed accept keeps the form and retries with the same requestId", async () => {
    api.listProposals.mockResolvedValue({ proposals: [proposal()] });
    api.acceptProposal
      .mockRejectedValueOnce(new AuthoredError("network"))
      .mockResolvedValueOnce({ proposal: proposal({ status: "accepted", pageId: PAGE.id }), page: PAGE, replayed: true });
    await mount(RecallSuggestionsPanel);
    await click(button("Accept…"));
    await submit(host.querySelector(".recall-accept")!);
    expect(host.querySelector(".recall-accept [role=alert]")?.textContent).toContain("may not have been saved");
    await submit(host.querySelector(".recall-accept")!);
    const [firstTry, retry] = api.acceptProposal.mock.calls.map(([command]) => command.requestId);
    expect(retry).toBe(firstTry);
  });

  test("rejecting sends the optional reason", async () => {
    api.listProposals.mockResolvedValue({ proposals: [proposal()] });
    api.rejectProposal.mockResolvedValue({ proposal: proposal({ status: "rejected" }), replayed: false });
    await mount(RecallSuggestionsPanel);
    await click(button("Reject…"));
    await typeInto(host.querySelector(".recall-reject input") as HTMLInputElement, "  Not accurate  ");
    await submit(host.querySelector(".recall-reject")!);
    expect(api.rejectProposal.mock.calls[0]![0]).toMatchObject({ id: "prop_000000000000000000000001", reason: "Not accurate" });
    expect(text()).toContain("Rejected. Nothing was added to Memory.");
  });

  test("a failed reload clears the list rather than keep what may be stale", async () => {
    api.listProposals
      .mockResolvedValueOnce({ proposals: [proposal({ title: "Earlier list" })] })
      .mockRejectedValueOnce(new AuthoredError("server"));
    await mount(RecallSuggestionsPanel);
    expect(text()).toContain("Earlier list");
    // A recap or a suggestion elsewhere announces a change; the list reloads.
    await act(async () => { announceRecallChange(); });
    await flush();
    expect(text()).not.toContain("Earlier list");
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Something went wrong on the gateway");
  });

  test("suggestion text is text, never markup", async () => {
    api.listProposals.mockResolvedValue({ proposals: [proposal({ title: "<b>bold</b>", markdown: "<img src=x onerror=alert(1)>\nsecond line" })] });
    await mount(RecallSuggestionsPanel);
    expect(host.querySelector(".recall-proposal img, .recall-proposal-title b")).toBeNull();
    expect(host.querySelector(".recall-proposal-text")?.textContent).toBe("<img src=x onerror=alert(1)>\nsecond line");
  });

  test("a suggestion whose text only repeats its title shows the title once", async () => {
    api.listProposals.mockResolvedValue({ proposals: [proposal({ title: "I prefer tea over coffee", markdown: "I prefer tea over coffee" })] });
    await mount(RecallSuggestionsPanel);
    expect(host.querySelector(".recall-proposal-title")?.textContent).toContain("I prefer tea over coffee");
    expect(host.querySelector(".recall-proposal-text")).toBeNull();
  });

  test("Decided lists accepted ones with a link to the memory", async () => {
    api.listProposals.mockResolvedValue({ proposals: [proposal({ status: "accepted", pageId: "pg_kept", decidedAt: 1 })] });
    await mount(RecallSuggestionsPanel);
    expect(text()).toContain("Nothing to review.");
    await click(button("Decided"));
    expect(button("Decided").getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".recall-proposal .recall-actions a")?.getAttribute("href")).toBe("/portal/memory/pg_kept");
  });
});

describe("memory.record", () => {
  test("shows where an accepted memory came from, checked again", async () => {
    const page = { ...PAGE, metadata: { origin: "recall-proposal", proposalId: "prop_1", evidence: [REF_A, REF_B] } };
    api.recallEvidence.mockResolvedValue([
      { ...REF_A, status: "current", title: "Call notes" },
      { ...REF_B, status: "withdrawn" },
    ]);
    await mount(RecallRecordPanel, { page });
    expect(api.recallEvidence).toHaveBeenCalledWith([REF_A, REF_B], expect.anything());
    const items = [...host.querySelectorAll(".recall-evidence-item")];
    expect(items.map((item) => item.className)).toEqual(["recall-evidence-item current", "recall-evidence-item withdrawn"]);
    expect(items[1]!.querySelector("a")).toBeNull();
  });

  test("reads the refs off the accepted proposal when the page names only its proposal", async () => {
    const page = { ...PAGE, id: "pg_kept", metadata: { origin: "recall-proposal", proposalId: "prop_1", evidenceCount: 1 } };
    api.listProposals.mockResolvedValue({
      proposals: [{ id: "prop_1", status: "accepted", pageId: "pg_kept", evidence: [{ ...REF_A, status: "current" }] }],
    });
    api.recallEvidence.mockResolvedValue([{ ...REF_A, status: "current", title: "Call notes" }]);
    await mount(RecallRecordPanel, { page });
    expect(api.listProposals).toHaveBeenCalledWith({ status: "accepted", id: "prop_1", pageId: "pg_kept", limit: 1 }, expect.anything());
    expect(api.recallEvidence).toHaveBeenCalledWith([REF_A], expect.anything());
    expect([...host.querySelectorAll(".recall-evidence-item")].map((item) => item.className)).toEqual(["recall-evidence-item current"]);
  });

  test("says how much evidence there was when the proposal can't be found", async () => {
    const page = { ...PAGE, metadata: { origin: "recall-proposal", proposalId: "prop_gone", evidenceCount: 2 } };
    api.listProposals.mockResolvedValue({ proposals: [] });
    await mount(RecallRecordPanel, { page });
    expect(api.recallEvidence).not.toHaveBeenCalled();
    expect(host.textContent).toContain("2 pieces of evidence, not checked on this gateway.");
  });

  test("renders nothing for a record recall did not write", async () => {
    await mount(RecallRecordPanel, { page: { ...PAGE, metadata: { origin: "owner" } } });
    expect(host.innerHTML).toBe("");
    expect(api.recallEvidence).not.toHaveBeenCalled();
  });
});

describe("journal.daily", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-10T12:00:00Z"));
  });

  test("is off until the owner turns it on, in the browser's time zone", async () => {
    api.recallSettings.mockResolvedValue({ daily: false, timeZone: "UTC" });
    api.saveRecallSettings.mockImplementation(async (command: { timeZone: string }) => ({ daily: true, timeZone: command.timeZone }));
    api.dailyStatus.mockResolvedValue({ date: "2026-03-09", status: "empty", proposalIds: [], itemCount: 0 });
    await mount(RecallDailyPanel, { day: "2026-03-09" });
    expect(text()).toContain("Daily recap is off");
    expect(api.dailyStatus).not.toHaveBeenCalled();
    await click(button("Turn on"));
    const command = api.saveRecallSettings.mock.calls[0]![0];
    expect(command).toMatchObject({ daily: true, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    expect(typeof command.requestId).toBe("string");
    expect(api.dailyStatus).toHaveBeenCalledWith("2026-03-09", expect.anything());
    expect(text()).toContain("Nothing happened that day to recap.");
  });

  test("opening a finished day without a recap writes it, once", async () => {
    const onChanged = vi.fn();
    api.recallSettings.mockResolvedValue({ daily: true, timeZone: "UTC" });
    api.dailyStatus.mockResolvedValue({ date: "2026-03-09", status: "missing", proposalIds: [], itemCount: 0 });
    api.runDigest.mockResolvedValue({ date: "2026-03-09", status: "written", proposalIds: ["p1", "p2"], itemCount: 7, generatedAt: Date.UTC(2026, 2, 10, 8) });
    await mount(RecallDailyPanel, { day: "2026-03-09", onChanged });
    expect(api.runDigest).toHaveBeenCalledTimes(1);
    expect(api.runDigest.mock.calls[0]![0]).toMatchObject({ date: "2026-03-09" });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(text()).toContain("from 7 items");
    expect(host.querySelector(".recall-daily a")?.textContent).toBe("2 suggested memories to review");

    // A parent re-render with a new callback does not ask again.
    await mount(RecallDailyPanel, { day: "2026-03-09", onChanged: vi.fn() });
    expect(api.dailyStatus).toHaveBeenCalledTimes(1);
    expect(api.runDigest).toHaveBeenCalledTimes(1);
  });

  test("a recap the gateway wrote while answering is shown once, never in a loop", async () => {
    const onChanged = vi.fn();
    api.recallSettings.mockResolvedValue({ daily: true, timeZone: "UTC" });
    api.dailyStatus.mockResolvedValue({ date: "2026-03-09", status: "written", proposalIds: ["p1"], itemCount: 1, journalPageId: "pg_recap" });
    await mount(RecallDailyPanel, { day: "2026-03-09", entries: [{ id: "pg_entry" }], onChanged });
    expect(api.runDigest).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
    onChanged.mockClear();
    await mount(RecallDailyPanel, { day: "2026-03-09", entries: [{ id: "pg_entry" }, { id: "pg_recap" }], onChanged });
    expect(onChanged).not.toHaveBeenCalled();
  });

  test("a failed write is not repeated on its own, only when the owner asks", async () => {
    api.recallSettings.mockResolvedValue({ daily: true, timeZone: "UTC" });
    api.dailyStatus.mockResolvedValue({ date: "2026-03-09", status: "missing", proposalIds: [], itemCount: 0 });
    api.runDigest
      .mockRejectedValueOnce(new AuthoredError("server"))
      .mockResolvedValueOnce({ date: "2026-03-09", status: "written", proposalIds: [], itemCount: 1 });
    await mount(RecallDailyPanel, { day: "2026-03-09" });
    expect(api.runDigest).toHaveBeenCalledTimes(1);
    expect(host.querySelector("[role=alert]")).not.toBeNull();
    await click(button("Try again"));
    expect(api.runDigest).toHaveBeenCalledTimes(2);
    expect(text()).toContain("Written from 1 item.");
  });

  test("today and days out of reach are explained, not requested", async () => {
    api.recallSettings.mockResolvedValue({ daily: true, timeZone: "UTC" });
    await mount(RecallDailyPanel, { day: "2026-03-10" });
    expect(text()).toContain("once this day has ended (UTC)");
    await mount(RecallDailyPanel, { day: "2026-01-01" });
    expect(text()).toContain("last 31 days only");
    expect(api.dailyStatus).not.toHaveBeenCalled();
  });

  test("a new day never shows the previous day's recap, even when that answer arrives late", async () => {
    const dayA = deferred<unknown>();
    const dayB = deferred<unknown>();
    api.recallSettings.mockResolvedValue({ daily: true, timeZone: "UTC" });
    api.dailyStatus.mockImplementation((day: string) => (day === "2026-03-08" ? dayA.promise : dayB.promise));
    await mount(RecallDailyPanel, { day: "2026-03-08" });
    await mount(RecallDailyPanel, { day: "2026-03-09" });
    expect(text()).toContain("Checking this day's recap…");
    await act(async () => { dayA.resolve({ date: "2026-03-08", status: "written", proposalIds: [], itemCount: 99 }); });
    await flush();
    expect(text()).not.toContain("99");
    expect(text()).toContain("Checking this day's recap…");
    await act(async () => { dayB.resolve({ date: "2026-03-09", status: "skipped", proposalIds: [], itemCount: 0 }); });
    await flush();
    expect(text()).toContain("This day was skipped.");
  });
});

describe("installRecallPanels", () => {
  test("registers one panel per slot and removes them all", () => {
    const removers: Array<ReturnType<typeof vi.fn>> = [];
    const register = vi.fn((_name: string, _panel: unknown) => {
      const remove = vi.fn();
      removers.push(remove);
      return remove;
    });
    const uninstall = installRecallPanels(register);
    expect(register.mock.calls.map(([name]) => name)).toEqual(["memory.search", "memory.suggestions", "memory.record", "journal.daily"]);
    expect(Object.keys(RECALL_PANELS)).toEqual(["memory.search", "memory.suggestions", "memory.record", "journal.daily"]);
    uninstall();
    for (const remove of removers) expect(remove).toHaveBeenCalledTimes(1);
  });
});
