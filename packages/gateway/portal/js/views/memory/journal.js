// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Journal — a dated diary on the authored records. Each quick append is its
 * own entry for the day being viewed (kind "journal", its `occurredOn` that
 * day), so two appends never collide and each one can be edited, forgotten
 * or restored on its own from the entry's page. The day can be moved one at
 * a time, jumped to by date, or picked from the timeline of days that have
 * entries. Shown only where the gateway serves journal records.
 */

import { html } from "htm/preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";

import { Loading } from "../../components/loading.js";
import { PageState } from "../../components/page-state.js";
import { t } from "../../lib/i18n.js";
import { formatDate, formatNumber, formatTime } from "../../lib/locale-format.js";
import { plainNavigation } from "../../lib/navigation.js";
import { navigate } from "../../lib/router.js";
import { AuthoredError, commandAuthored, listAuthored } from "../authored/api.js";
import { failureText, useAnnouncer, useLeaveGuard } from "../authored/authored.js";
import { createRetryIntent } from "../authored/model.js";
import "./panels.js";
import { MEMORY_SLOTS, MemorySlot } from "./slots.js";
import {
  JOURNAL_KIND,
  adjacentDay,
  createCommand,
  dayDate,
  dayKey,
  groupByDay,
  isDay,
  journalTitle,
  kindOf,
  shiftDay,
} from "./model.js";
import { renderAuthoredMarkdown } from "../authored/markdown.js";

const MEMORY_HREF = "/portal/memory";
const dayHref = (day) => `/portal/journal/${day}`;
const entryHref = (id) => `${MEMORY_HREF}/${encodeURIComponent(id)}`;
const TIMELINE_LIMIT = 120;

/** A day's heading: Today, Yesterday or the date, with the full date beside it. */
function journalDayHeading(day, today = dayKey()) {
  const date = dayDate(day);
  const full = formatDate(date, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
  if (day === today) return { label: t("journal.today"), full };
  if (day === shiftDay(today, -1)) return { label: t("journal.yesterday"), full };
  if (day === shiftDay(today, 1)) return { label: t("journal.tomorrow"), full };
  return { label: formatDate(date, { weekday: "short", month: "short", day: "numeric" }), full };
}

export function JournalView({ day: requested = null, features }) {
  const today = dayKey();
  const day = isDay(requested) ? requested : today;
  const [pages, setPages] = useState(null);
  const [error, setError] = useState(null);
  const generation = useRef(0);
  const [announce, region] = useAnnouncer();

  const load = useCallback(() => {
    const mine = ++generation.current;
    setError(null);
    listAuthored({ kind: JOURNAL_KIND })
      .then((next) => { if (mine === generation.current) setPages(next.filter((page) => kindOf(page) === JOURNAL_KIND)); })
      .catch((err) => { if (mine === generation.current) setError(err); });
  }, []);
  useEffect(() => {
    if (features.journal) load();
    return () => { generation.current += 1; };
  }, [load, features.journal]);

  const groups = useMemo(() => groupByDay(pages ?? []), [pages]);
  const allGroups = useMemo(() => groupByDay(pages ?? [], { showForgotten: true }), [pages]);
  const entries = groups.find((group) => group.day === day)?.entries ?? [];
  const forgotten = (allGroups.find((group) => group.day === day)?.entries ?? []).filter((page) => page.archived);
  const earlier = adjacentDay(groups, day, -1);
  const later = adjacentDay(groups, day, 1);
  const heading = journalDayHeading(day, today);

  if (!features.journal) {
    return html`<div class="authored-view journal-view">
      <${PageState} title=${t("journal.unavailableTitle")} message=${t("journal.unavailableBody")}
        action=${html`<a class="btn-secondary" href=${MEMORY_HREF} onClick=${plainNavigation(MEMORY_HREF)}>${t("journal.openMemory")}</a>`} />
    </div>`;
  }

  const onAdded = (page) => {
    generation.current += 1;
    setPages((prev) => [...(prev ?? []).filter((other) => other.id !== page.id), page]);
    announce(t("journal.added"));
  };

  const go = (next) => { if (isDay(next)) navigate(dayHref(next)); };

  let body;
  if (!pages && !error) body = html`<${Loading} label=${t("journal.loading")} variant="detail" />`;
  else if (error && !pages) {
    body = html`<${PageState} title=${t("journal.failedTitle")} message=${failureText(error)} error=${error} onRetry=${load} />`;
  } else {
    body = html`
      ${entries.length
        ? html`<ol class="journal-entries" aria-label=${t("journal.entriesLabel", { day: heading.full })}>
            ${entries.map((page) => html`<li key=${page.id}><${JournalEntry} page=${page} /></li>`)}
          </ol>`
        : html`<p class="journal-empty">${day === today ? t("journal.emptyToday") : t("journal.emptyDay")}</p>`}
      ${forgotten.length ? html`<details class="journal-forgotten">
        <summary>${t("journal.forgottenCount", { count: formatNumber(forgotten.length) })}</summary>
        <ul>
          ${forgotten.map((page) => html`<li key=${page.id}>
            <a href=${entryHref(page.id)} onClick=${plainNavigation(entryHref(page.id))}>${page.title}</a>
          </li>`)}
        </ul>
      </details>` : null}
    `;
  }

  return html`<div class="authored-view journal-view">
    ${region}
    <header class="authored-header">
      <div>
        <h1>${t("journal.title")}</h1>
        <p class="authored-lede">${t("journal.lede")}</p>
      </div>
      <div class="authored-header-actions">
        <a class="btn-secondary" href=${MEMORY_HREF} onClick=${plainNavigation(MEMORY_HREF)}>${t("journal.openMemory")}</a>
      </div>
    </header>
    <div class="journal-layout">
      <section class="journal-day" aria-labelledby="journal-day-heading">
        <nav class="journal-daynav" aria-label=${t("journal.dayNavLabel")}>
          <button type="button" class="btn-secondary" onClick=${() => go(shiftDay(day, -1))}
            aria-label=${t("journal.previousDayLabel")}>${t("journal.previousDay")}</button>
          <button type="button" class="btn-secondary" disabled=${day === today} onClick=${() => go(today)}>${t("journal.goToday")}</button>
          <button type="button" class="btn-secondary" onClick=${() => go(shiftDay(day, 1))}
            aria-label=${t("journal.nextDayLabel")}>${t("journal.nextDay")}</button>
          <label class="journal-jump">
            <span class="sr-only">${t("journal.jumpLabel")}</span>
            <input type="date" value=${day} onChange=${(e) => go(e.currentTarget.value)} />
          </label>
        </nav>
        <div class="journal-day-heading">
          <h2 id="journal-day-heading">${heading.label}</h2>
          <time datetime=${day}>${heading.full}</time>
        </div>
        <${MemorySlot} name=${MEMORY_SLOTS.daily} day=${day} entries=${entries} features=${features} onChanged=${load}
          onOpen=${(id) => navigate(entryHref(id))} />
        <${JournalComposer} key=${day} day=${day} features=${features} onAdded=${onAdded} announce=${announce} />
        ${error && pages ? html`<div class="privacy-banner error" role="alert">${failureText(error)}</div>` : null}
        ${body}
        ${earlier || later ? html`<div class="journal-adjacent">
          ${earlier ? html`<a href=${dayHref(earlier)} onClick=${plainNavigation(dayHref(earlier))}>
            ${t("journal.earlierEntry", { day: journalDayHeading(earlier, today).label })}</a>` : html`<span></span>`}
          ${later ? html`<a href=${dayHref(later)} onClick=${plainNavigation(dayHref(later))}>
            ${t("journal.laterEntry", { day: journalDayHeading(later, today).label })}</a>` : null}
        </div>` : null}
      </section>
      <${JournalTimeline} groups=${groups} day=${day} today=${today} />
    </div>
  </div>`;
}

function JournalEntry({ page }) {
  const href = entryHref(page.id);
  return html`<article class="journal-entry" aria-label=${page.title}>
    <header class="journal-entry-head">
      <time datetime=${new Date(page.createdAt).toISOString()}>${formatTime(page.createdAt)}</time>
      <a href=${href} onClick=${plainNavigation(href)} aria-label=${t("journal.openEntryLabel", { title: page.title })}>${t("journal.openEntry")}</a>
    </header>
    <div class="doc-content journal-entry-body" dangerouslySetInnerHTML=${{ __html: renderAuthoredMarkdown(page.markdown) }}></div>
  </article>`;
}

/** Quick append: write, then Add (or Ctrl/Cmd+Enter); the entry is filed under the day shown. */
function JournalComposer({ day, features, onAdded, announce }) {
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [empty, setEmpty] = useState(false);
  const retry = useRef(createRetryIntent());
  const draft = useRef(null);
  const textRef = useRef(null);
  useLeaveGuard(Boolean(text.trim()) && !saving, "journal.leaveGuard");

  const submit = async (event) => {
    event?.preventDefault();
    if (saving) return;
    if (!text.trim()) {
      setEmpty(true);
      textRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const fields = {
        kind: JOURNAL_KIND,
        title: journalTitle(text) || t("journal.entryTitle", { day }),
        markdown: text,
        occurredOn: day,
      };
      const key = JSON.stringify(fields);
      if (draft.current?.key !== key) draft.current = { key, command: createCommand(fields, features) };
      const command = retry.current.prepare(draft.current.command);
      const { page } = await commandAuthored(command);
      retry.current.settle(false);
      draft.current = null;
      setText("");
      setEmpty(false);
      onAdded(page);
      textRef.current?.focus();
    } catch (err) {
      retry.current.settle(err instanceof AuthoredError && err.retryable);
      if (err instanceof AuthoredError && err.kind === "conflict") draft.current = null;
      setError(err);
      announce(failureText(err, { action: "save" }));
    } finally {
      setSaving(false);
    }
  };

  return html`<form class="journal-composer" onSubmit=${submit} noValidate>
    <label for="journal-text" class="sr-only">${t("journal.composerLabel")}</label>
    <textarea id="journal-text" ref=${textRef} rows="3" value=${text} placeholder=${t("journal.composerPlaceholder")}
      aria-invalid=${empty ? "true" : undefined} aria-describedby="journal-composer-hint"
      onInput=${(e) => { setText(e.currentTarget.value); if (empty) setEmpty(false); }}
      onKeyDown=${(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); submit(); } }}></textarea>
    ${error ? html`<div class="privacy-banner error" role="alert">${failureText(error, { action: "save" })}</div>` : null}
    <div class="authored-actions">
      <button type="submit" class="btn-primary" disabled=${saving}>${saving ? t("journal.adding") : t("journal.add")}</button>
      <span class="authored-hint" id="journal-composer-hint">${empty ? t("journal.emptyText") : t("journal.composerHint")}</span>
    </div>
  </form>`;
}

/** Days with entries, newest first, each with how many; the shown day is marked. */
function JournalTimeline({ groups, day, today }) {
  const shown = groups.slice(0, TIMELINE_LIMIT);
  return html`<aside class="journal-timeline" aria-labelledby="journal-timeline-heading">
    <h2 id="journal-timeline-heading">${t("journal.timeline")}</h2>
    ${shown.length
      ? html`<ol>
          ${shown.map((group) => {
            const href = dayHref(group.day);
            const current = group.day === day;
            return html`<li key=${group.day} class=${current ? "current" : ""}>
              <a href=${href} onClick=${plainNavigation(href)} aria-current=${current ? "date" : undefined}>
                <span class="journal-timeline-day">${journalDayHeading(group.day, today).label}</span>
                <span class="journal-timeline-count">${t("journal.entryCount", { count: group.entries.length })}</span>
              </a>
            </li>`;
          })}
        </ol>`
      : html`<p class="authored-hint">${t("journal.timelineEmpty")}</p>`}
    ${groups.length > TIMELINE_LIMIT ? html`<p class="authored-hint">${t("journal.timelineMore", { count: formatNumber(groups.length - TIMELINE_LIMIT) })}</p>` : null}
  </aside>`;
}
