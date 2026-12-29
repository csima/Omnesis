// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Memory — what the owner wants Omnesis to remember: facts, preferences,
 * notes, people, companies, commitments and decisions. It is the everyday
 * face of the authored records (opt-in, OMNESIS_AUTHORED=1): the portal
 * chooses where each record is filed and what it is called, so the owner
 * only picks a kind and writes. Forgetting archives a record, which keeps
 * every revision and can be undone; History compares revisions and brings
 * an older one back. The full editor at /portal/authored still shows every
 * record with its namespace and slug.
 *
 * What is offered follows the gateway's capability description
 * (`memoryFeatures`): without typed records every new memory is a decision,
 * and related items appear only where the graph is served.
 */

import { html } from "htm/preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import { ConfirmModal } from "../../components/confirm-modal.js";
import { Loading } from "../../components/loading.js";
import { PageState } from "../../components/page-state.js";
import { TabBar } from "../../components/tab-bar.js";
import { t } from "../../lib/i18n.js";
import { formatDate, formatNumber } from "../../lib/locale-format.js";
import { plainNavigation } from "../../lib/navigation.js";
import { navigate } from "../../lib/router.js";
import { AuthoredError, commandAuthored, getAuthored, listAuthored } from "../authored/api.js";
import { renderAuthoredMarkdown } from "../authored/markdown.js";
import {
  AuthoredEditor,
  AuthoredHistory,
  failureText,
  useAnnouncer,
  useLeaveGuard,
  when,
} from "../authored/authored.js";
import { TITLE_MAX, createRetryIntent, titleProblem } from "../authored/model.js";
import { useRowWindow } from "../authored/row-window.js";
import { RelatedPanel } from "./related.js";
import "./panels.js";
import { MEMORY_SLOTS, MemorySlot } from "./slots.js";
import {
  JOURNAL_KIND,
  createCommand,
  dayDate,
  dayOf,
  excerpt,
  filterMemory,
  isDay,
  isMemory,
  kindCounts,
  kindOf,
  visibilityOf,
} from "./model.js";

export const MEMORY_HREF = "/portal/memory";
const JOURNAL_HREF = "/portal/journal";
const ADVANCED_HREF = "/portal/authored";
const memoryHref = (id) => `${MEMORY_HREF}/${encodeURIComponent(id)}`;
const journalDayHref = (day) => `${JOURNAL_HREF}/${day}`;

const HISTORY_WORDING = {
  emptyBody: "memory.history.emptyBody",
  revertBody: "memory.history.revertBody",
  revertConflict: "memory.history.revertConflict",
};
const EDITOR_WORDING = {
  heading: "memory.edit.heading",
  discardConfirm: "memory.edit.discardConfirm",
  leaveGuard: "memory.leaveGuard",
};

/** A kind's name as a badge; the visible word is the kind, not a colour alone. */
function KindBadge({ page, kind = kindOf(page) }) {
  return html`<span class=${`memory-kind memory-kind-${kind}`}>${t(`memory.kind.${kind}`)}</span>`;
}

/** Who can read a record, in words. */
function VisibilityNote({ page }) {
  const visibility = visibilityOf(page);
  return html`<span class=${`memory-visibility ${visibility}`}>${t(`memory.visibility.${visibility}`)}</span>`;
}

function formatDay(day, options = { year: "numeric", month: "short", day: "numeric" }) {
  return formatDate(dayDate(day), options);
}

export function MemoryView({ memoryId = null, features }) {
  if (memoryId) return html`<${MemoryRecord} key=${memoryId} id=${memoryId} features=${features} />`;
  return html`<${MemoryList} features=${features} />`;
}

// ── the list and quick add ───────────────────────────────────────────

function MemoryList({ features }) {
  const [pages, setPages] = useState(null);
  const [error, setError] = useState(null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState("");
  const [forgotten, setForgotten] = useState(false);
  const [added, setAdded] = useState(null);
  const generation = useRef(0);
  const [announce, region] = useAnnouncer();

  const load = useCallback(() => {
    const mine = ++generation.current;
    setError(null);
    listAuthored()
      .then((next) => { if (mine === generation.current) setPages(next.filter(isMemory)); })
      .catch((err) => { if (mine === generation.current) setError(err); });
  }, []);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const counts = useMemo(() => kindCounts(pages ?? []), [pages]);
  const forgottenCount = (pages ?? []).filter((page) => page.archived).length;
  const shown = useMemo(() => filterMemory(pages ?? [], { kind, text, forgotten }), [pages, kind, text, forgotten]);
  const total = (pages ?? []).length - forgottenCount;
  const rows = useRowWindow(shown, `${kind}\n${text}\n${forgotten}`);

  const onAdded = (page) => {
    generation.current += 1;
    setPages((prev) => [page, ...(prev ?? []).filter((other) => other.id !== page.id)]);
    setForgotten(false);
    setAdded(page);
    announce(t("memory.add.added", { title: page.title }));
  };

  let body;
  if (!pages && !error) body = html`<${Loading} label=${t("memory.list.loading")} />`;
  else if (error && !pages) {
    body = html`<${PageState} title=${t("memory.list.failedTitle")} message=${failureText(error)} error=${error} onRetry=${load} />`;
  } else if (!pages.length) {
    body = html`<${PageState} title=${t("memory.list.emptyTitle")} message=${t("memory.list.emptyBody")} />`;
  } else {
    const kinds = features.kinds.filter((value) => counts[value]);
    body = html`
      <div class="memory-filters" role="search" aria-label=${t("memory.list.filtersLabel")}>
        <label class="authored-field memory-find">
          <span>${t("memory.list.find")}</span>
          <input type="search" value=${text} placeholder=${t("memory.list.findPlaceholder")}
            onInput=${(e) => setText(e.currentTarget.value)} />
        </label>
        <div class="memory-chips" role="group" aria-label=${t("memory.list.kindsLabel")}>
          <button type="button" class=${`memory-chip${!kind && !forgotten ? " active" : ""}`} aria-pressed=${!kind && !forgotten}
            onClick=${() => { setKind(""); setForgotten(false); }}>
            ${t("memory.list.all", { count: formatNumber(total) })}
          </button>
          ${kinds.length > 1 ? kinds.map((value) => html`<button type="button" key=${value}
              class=${`memory-chip${kind === value && !forgotten ? " active" : ""}`} aria-pressed=${kind === value && !forgotten}
              onClick=${() => { setKind(value); setForgotten(false); }}>
              ${t("memory.list.kindCount", { kind: t(`memory.kindPlural.${value}`), count: formatNumber(counts[value]) })}
            </button>`) : null}
          ${forgottenCount ? html`<button type="button" class=${`memory-chip forgotten${forgotten ? " active" : ""}`} aria-pressed=${forgotten}
              onClick=${() => { setForgotten((value) => !value); setKind(""); }}>
              ${t("memory.list.forgotten", { count: formatNumber(forgottenCount) })}
            </button>` : null}
        </div>
      </div>
      <p class="sr-only" role="status" aria-live="polite">${t("memory.list.shownCount", { count: shown.length })}</p>
      ${forgotten ? html`<p class="authored-hint">${t("memory.list.forgottenHint")}</p>` : null}
      ${shown.length
        ? html`<ul class="memory-list" aria-label=${forgotten ? t("memory.list.forgottenLabel") : t("memory.list.label")}>
            ${rows.visible.map((page) => html`<${MemoryRow} key=${page.id} page=${page} fresh=${added?.id === page.id} />`)}
          </ul>
          ${rows.more}`
        : html`<${PageState} title=${t("memory.list.noMatchesTitle")} message=${t("memory.list.noMatchesBody")} />`}
    `;
  }

  return html`<div class="authored-view memory-view">
    ${region}
    <header class="authored-header">
      <div>
        <h1>${t("memory.title")}</h1>
        <p class="authored-lede">${features.typed ? t("memory.lede") : t("memory.ledeLegacy")}</p>
      </div>
      <div class="authored-header-actions">
        ${features.journal ? html`<a class="btn-secondary" href=${JOURNAL_HREF} onClick=${plainNavigation(JOURNAL_HREF)}>${t("memory.openJournal")}</a>` : null}
        <a class="memory-advanced" href=${ADVANCED_HREF} onClick=${plainNavigation(ADVANCED_HREF)}>${t("memory.advanced")}</a>
      </div>
    </header>
    <${MemorySlot} name=${MEMORY_SLOTS.search} features=${features} onOpen=${(id) => navigate(memoryHref(id))} />
    <${QuickAdd} features=${features} onAdded=${onAdded} announce=${announce} />
    ${added ? html`<div class="privacy-banner success memory-added">
      <span>${t("memory.add.added", { title: added.title })}</span>
      <a href=${memoryHref(added.id)} onClick=${plainNavigation(memoryHref(added.id))}>${t("memory.add.open")}</a>
    </div>` : null}
    ${error && pages ? html`<div class="privacy-banner error" role="alert">${failureText(error)}</div>` : null}
    <${MemorySlot} name=${MEMORY_SLOTS.suggestions} features=${features} onChanged=${load} onOpen=${(id) => navigate(memoryHref(id))} />
    ${body}
  </div>`;
}

function MemoryRow({ page, fresh = false }) {
  const href = memoryHref(page.id);
  const day = page.occurredOn && isDay(page.occurredOn) ? page.occurredOn : null;
  return html`<li class=${`memory-row${page.archived ? " archived" : ""}${fresh ? " fresh" : ""}`}>
    <a href=${href} onClick=${plainNavigation(href)}>
      <span class="memory-row-head">
        <${KindBadge} page=${page} />
        <span class="memory-row-title">${page.title}</span>
      </span>
      ${page.markdown.trim() !== page.title.trim() ? html`<span class="memory-row-excerpt">${excerpt(page.markdown)}</span>` : null}
      <span class="memory-row-meta">
        ${day ? html`<span>${t("memory.onDay", { day: formatDay(day) })}</span>` : null}
        <span>${t("authored.updated", { when: when(page.updatedAt) })}</span>
        <${VisibilityNote} page=${page} />
        ${page.archived ? html`<span class="authored-badge">${t("memory.forgottenBadge")}</span>` : null}
      </span>
    </a>
  </li>`;
}

/**
 * The quick-add composer: a kind, a title and optional details. The portal
 * names and files the record itself; More options holds the day it is about
 * and whether connected agents may read it (off by default).
 */
function QuickAdd({ features, onAdded, announce }) {
  const [kind, setKind] = useState(features.kinds.includes("fact") ? "fact" : features.kinds[0]);
  const [title, setTitle] = useState("");
  const [details, setDetails] = useState("");
  const [occurredOn, setOccurredOn] = useState("");
  const [shared, setShared] = useState(false);
  const [showProblem, setShowProblem] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const retry = useRef(createRetryIntent());
  // The slug is chosen once per draft, so a retry of the same draft sends the same command.
  const slugSeed = useRef(null);
  const titleRef = useRef(null);

  const started = Boolean(title.trim() || details.trim());
  useLeaveGuard(started && !saving, "memory.leaveGuard");
  const problem = titleProblem(title);
  const dayProblem = occurredOn && !isDay(occurredOn) ? "memory.validation.day" : null;

  const submit = async (event) => {
    event?.preventDefault();
    if (saving) return;
    if (problem || dayProblem) {
      setShowProblem(true);
      announce(t("authored.validation.fixFields"));
      titleRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    let command;
    try {
      const fields = { kind, title: title.trim(), markdown: details, occurredOn: occurredOn || null, shared };
      const key = JSON.stringify(fields);
      if (slugSeed.current?.key !== key) slugSeed.current = { key, command: createCommand(fields, features) };
      command = retry.current.prepare(slugSeed.current.command);
      const { page } = await commandAuthored(command);
      retry.current.settle(false);
      slugSeed.current = null;
      setTitle("");
      setDetails("");
      setOccurredOn("");
      setShared(false);
      setShowProblem(false);
      onAdded(page);
      titleRef.current?.focus();
    } catch (err) {
      const retryable = err instanceof AuthoredError && err.retryable;
      retry.current.settle(retryable);
      // A taken name is the portal's to fix: the next attempt picks another.
      if (err instanceof AuthoredError && err.kind === "conflict") slugSeed.current = null;
      setError(err);
      announce(addFailureText(err));
    } finally {
      setSaving(false);
    }
  };

  const typed = features.typed;
  return html`<form class="memory-add" onSubmit=${submit} noValidate aria-labelledby="memory-add-heading">
    <h2 id="memory-add-heading" class="memory-add-heading">${t("memory.add.heading")}</h2>
    ${typed && features.kinds.length > 1 ? html`<div class="memory-chips memory-kind-picker" role="radiogroup" aria-label=${t("memory.add.kindLabel")}>
      ${features.kinds.map((value) => html`<label key=${value} class=${`memory-chip${kind === value ? " active" : ""}`}>
        <input type="radio" class="sr-only" name="memory-kind" value=${value} checked=${kind === value}
          onChange=${() => setKind(value)} />
        <span>${t(`memory.kind.${value}`)}</span>
      </label>`)}
    </div>` : null}
    <div class="authored-field">
      <label for="memory-add-title">${t("memory.add.titleLabel")}</label>
      <input id="memory-add-title" ref=${titleRef} value=${title} maxLength=${TITLE_MAX} autocomplete="off"
        placeholder=${t(`memory.add.placeholder.${kind}`)}
        aria-invalid=${showProblem && problem ? "true" : undefined}
        aria-describedby=${showProblem && problem ? "memory-add-title-error" : undefined}
        onInput=${(e) => setTitle(e.currentTarget.value)} />
      ${showProblem && problem ? html`<span class="authored-field-error" id="memory-add-title-error">${t(problem, { max: TITLE_MAX })}</span>` : null}
    </div>
    <div class="authored-field">
      <label for="memory-add-details">${t("memory.add.detailsLabel")}</label>
      <textarea id="memory-add-details" rows="3" value=${details} placeholder=${t("memory.add.detailsPlaceholder")}
        onInput=${(e) => setDetails(e.currentTarget.value)}
        onKeyDown=${(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submit(); } }}></textarea>
    </div>
    ${typed ? html`<details class="memory-more">
      <summary>${t("memory.add.more")}</summary>
      <div class="memory-more-body">
        <div class="authored-field">
          <label for="memory-add-day">${t("memory.add.dayLabel")}</label>
          <input id="memory-add-day" type="date" value=${occurredOn} onInput=${(e) => setOccurredOn(e.currentTarget.value)}
            aria-invalid=${showProblem && dayProblem ? "true" : undefined} />
          ${showProblem && dayProblem ? html`<span class="authored-field-error">${t(dayProblem)}</span>` : null}
        </div>
        <label class="authored-check">
          <input type="checkbox" checked=${shared} onChange=${(e) => setShared(e.currentTarget.checked)} />
          <span>${t("memory.add.share")}</span>
        </label>
        <span class="authored-hint">${t("memory.add.shareHint")}</span>
      </div>
    </details>` : null}
    ${error ? html`<div class="privacy-banner error" role="alert">${addFailureText(error)}</div>` : null}
    <div class="authored-actions">
      <button type="submit" class="btn-primary" disabled=${saving}>
        ${saving ? t("memory.add.saving") : t("memory.add.save", { kind: t(`memory.kind.${kind}`) })}
      </button>
      <span class="authored-hint">${typed && !shared ? t("memory.add.privateHint") : ""}</span>
    </div>
  </form>`;
}

function addFailureText(error) {
  if (error instanceof AuthoredError && error.kind === "conflict") return t("memory.add.conflict");
  return failureText(error, { action: "save" });
}

// ── one memory ───────────────────────────────────────────────────────

function MemoryRecord({ id, features }) {
  const [page, setPage] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [tab, setTab] = useState("memory");
  const [editing, setEditing] = useState(false);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirmForget, setConfirmForget] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);
  const generation = useRef(0);
  const statusRetry = useRef(createRetryIntent());
  const headingRef = useRef(null);
  const [announce, region] = useAnnouncer();

  const load = useCallback(() => {
    const mine = ++generation.current;
    setLoadError(null);
    return getAuthored(id)
      .then((next) => { if (mine === generation.current) setPage(next); return next; })
      .catch((err) => { if (mine === generation.current) setLoadError(err); return null; });
  }, [id]);
  useEffect(() => { load(); return () => { generation.current += 1; }; }, [load]);

  const applySaved = (next, message) => {
    generation.current += 1;
    setPage(next);
    setHistoryKey((key) => key + 1);
    if (message) {
      setNotice({ tone: "success", text: message });
      announce(message);
    }
  };

  const changeForgotten = async (forget) => {
    if (busy || !page) return;
    setBusy(true);
    setNotice(null);
    const command = statusRetry.current.prepare({ op: forget ? "archive" : "restore", id: page.id, expectedRevision: page.revision });
    try {
      const { page: next } = await commandAuthored(command);
      statusRetry.current.settle(false);
      applySaved(next, forget ? t("memory.record.forgotten") : t("memory.record.restored"));
    } catch (err) {
      statusRetry.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") {
        await load();
        setHistoryKey((key) => key + 1);
        setNotice({ tone: "warning", text: t("memory.record.statusConflict") });
        announce(t("memory.record.statusConflict"));
      } else {
        setNotice({ tone: "error", text: failureText(err, { action: "save" }) });
        announce(failureText(err, { action: "save" }));
      }
    } finally {
      setBusy(false);
      setConfirmForget(false);
    }
  };

  const journal = page && kindOf(page) === JOURNAL_KIND;
  const day = page ? dayOf(page) : null;
  const backHref = journal && day ? journalDayHref(day) : MEMORY_HREF;
  const backLabel = journal && day ? t("memory.backToDay", { day: formatDay(day) }) : t("memory.back");
  const back = html`<a class="btn-back" href=${backHref} onClick=${plainNavigation(backHref)}>${backLabel}</a>`;

  if (!page) {
    const missing = loadError instanceof AuthoredError && loadError.kind === "notFound";
    return html`<div class="authored-view memory-view">
      <a class="btn-back" href=${MEMORY_HREF} onClick=${plainNavigation(MEMORY_HREF)}>${t("memory.back")}</a>
      ${loadError
        ? html`<${PageState}
            title=${missing ? t("memory.record.missingTitle") : t("memory.record.failedTitle")}
            message=${failureText(loadError)}
            error=${missing ? null : loadError}
            onRetry=${missing ? null : load} />`
        : html`<${Loading} label=${t("memory.record.loading")} />`}
    </div>`;
  }

  const tabs = [
    { key: "memory", label: journal ? t("memory.tab.entry") : t("memory.tab.memory") },
    { key: "history", label: t("authored.tab.history") },
  ];
  const advancedHref = `${ADVANCED_HREF}/${encodeURIComponent(page.id)}`;

  return html`<div class="authored-view memory-view">
    ${region}
    <header class="authored-header">
      <div>
        ${back}
        <p class="memory-record-kind"><${KindBadge} page=${page} /></p>
        <h1 ref=${headingRef} tabindex="-1">${page.title}</h1>
        <p class="memory-row-meta">
          ${page.occurredOn && isDay(page.occurredOn) ? html`<span>${t("memory.onDay", { day: formatDay(page.occurredOn) })}</span>` : null}
          <span>${t("authored.updated", { when: when(page.updatedAt) })}</span>
          <${VisibilityNote} page=${page} />
          ${page.archived ? html`<span class="authored-badge">${t("memory.forgottenBadge")}</span>` : null}
        </p>
      </div>
      ${editing ? null : html`<div class="authored-header-actions">
        ${page.archived
          ? html`<button type="button" class="btn-primary" disabled=${busy} onClick=${() => changeForgotten(false)}>${t("memory.record.restore")}</button>`
          : html`
            <button type="button" class="btn-primary" disabled=${busy} onClick=${() => { setTab("memory"); setNotice(null); setEditing(true); }}>${t("authored.record.edit")}</button>
            <button type="button" class="btn-secondary" disabled=${busy} onClick=${() => setConfirmForget(true)}>${t("memory.record.forget")}</button>`}
      </div>`}
    </header>
    ${notice ? html`<div class=${`privacy-banner ${notice.tone}`} role=${notice.tone === "error" ? "alert" : undefined}>${notice.text}</div>` : null}
    ${page.archived && !editing ? html`<div class="privacy-banner warning">${t("memory.record.forgottenNote")}</div>` : null}
    ${editing
      ? html`<${AuthoredEditor}
          page=${page}
          announce=${announce}
          showNames=${false}
          wording=${EDITOR_WORDING}
          onSaved=${(next, { keepEditing, message }) => {
            applySaved(next, message);
            if (!keepEditing) {
              setEditing(false);
              headingRef.current?.focus();
            }
          }}
          onHeadChanged=${(next) => { setPage(next); setHistoryKey((key) => key + 1); }}
          onClose=${() => { setEditing(false); headingRef.current?.focus(); }} />`
      : html`
        <${TabBar} tabs=${tabs} active=${tab} onSelect=${setTab} label=${t("memory.tab.label")} />
        ${tab === "memory"
          ? html`<article class="authored-body doc-content" aria-label=${t("memory.record.bodyLabel")}
                dangerouslySetInnerHTML=${{ __html: renderAuthoredMarkdown(page.markdown) }}></article>
              <${MemorySlot} name=${MEMORY_SLOTS.record} page=${page} features=${features} onChanged=${load}
                onOpen=${(other) => navigate(memoryHref(other))} />
              ${features.graph ? html`<${RelatedPanel} page=${page} announce=${announce}
                  onSourceChanged=${(next) => applySaved(next, null)} onStale=${load} />` : null}`
          : html`<${AuthoredHistory} key=${historyKey} page=${page} announce=${announce} wording=${HISTORY_WORDING}
              onReverted=${(next) => { applySaved(next, t("authored.history.reverted", { revision: next.revision })); setTab("memory"); }}
              onStale=${() => { load(); setHistoryKey((key) => key + 1); }} />`}
        <p class="memory-advanced-link">
          <a href=${advancedHref} onClick=${plainNavigation(advancedHref)}>${t("memory.record.openAdvanced")}</a>
        </p>`}
    <${ConfirmModal}
      open=${confirmForget}
      title=${t("memory.forget.title")}
      body=${t("memory.forget.body", { title: page.title })}
      confirmLabel=${busy ? t("memory.forget.working") : t("memory.forget.confirm")}
      cancelLabel=${t("authored.cancel")}
      confirmDisabled=${busy}
      cancelDisabled=${busy}
      onConfirm=${() => changeForgotten(true)}
      onCancel=${() => setConfirmForget(false)} />
  </div>`;
}
