// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

/**
 * Daily digest and memory extraction for authored recall.
 *
 * Pure and deterministic: no I/O, no clock, no randomness. The caller has
 * already chosen the day (in the owner's timezone), authorized every item and
 * bounded the set; it owns HTTP, storage and the proposals it writes. This
 * module only turns those items into a chronological daily log and a short
 * list of explicit facts, preferences and commitments for the owner to review.
 *
 * It is conservative by design: a statement is suggested only when the owner
 * said it plainly, in the first person or as an open task, in an item kind
 * that the owner writes (journal and note by default). Questions, hedges,
 * quotes, finished tasks, secret-like text and sensitive topics are never
 * suggested, and items from sensitive sources are left out entirely.
 */

import { createHash } from "node:crypto";
import { AuthoredError } from "../domain/errors.js";

/** One already-authorized source item for the requested day. */
export interface RecallItem {
  /** Stable scoped reference; returned verbatim as entry id and evidence. */
  id: string;
  title: string;
  /** Plain text or Markdown. */
  text: string;
  /** Epoch milliseconds. */
  timestamp: number;
  /** Opaque source label, e.g. `authored`. */
  source: string;
  /** Page kind when known, e.g. `journal`, `note`, `fact`. */
  kind?: string;
}

interface DigestEntry {
  id: string;
  title: string;
  summary: string;
  timestamp: number;
  source: string;
}

type SuggestionKind = "fact" | "preference" | "commitment";

export interface DigestSuggestion {
  /** `digest:<kind>:<hash>`; the same statement keeps the same id across days. */
  id: string;
  title: string;
  markdown: string;
  kind: SuggestionKind;
  /** Original item ids the statement came from, chronological. */
  evidence: string[];
}

export interface DayDigest {
  day: string;
  entries: DigestEntry[];
  suggestions: DigestSuggestion[];
}

export interface DigestOptions {
  /** Item kinds statements may be extracted from. Default: journal and note. */
  extractKinds?: readonly string[];
}

/** Source label the caller gives generated digest content; never re-read. */
export const DIGEST_SOURCE = "digest";
/** Marker the caller embeds in generated daily-journal Markdown; never re-read. */
export const DIGEST_MARKER = "<!-- omnesis:digest -->";

export const DIGEST_LIMITS = Object.freeze({
  items: 1000,
  idMax: 512,
  textScan: 20_000,
  titleMax: 120,
  sourceMax: 64,
  summaryMax: 280,
  entries: 200,
  suggestions: 20,
  suggestionsPerItem: 5,
  statementMin: 8,
  statementMax: 280,
  evidence: 5,
});

const DEFAULT_EXTRACT_KINDS: readonly string[] = ["journal", "note"];
/** Kinds a person writes by hand; kept first when entries exceed the cap. */
const MANUAL_KINDS = new Set([
  "journal",
  "note",
  "fact",
  "preference",
  "commitment",
  "decision",
  "person",
  "company",
]);
/** Existing typed memory; a matching statement is not suggested again. */
const MEMORY_KINDS = new Set<string>(["fact", "preference", "commitment"]);

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

const SENSITIVE_SOURCE_TOKENS = new Set([
  "health",
  "healthkit",
  "medical",
  "medicine",
  "finance",
  "financial",
  "bank",
  "banking",
  "payment",
  "payments",
  "wallet",
  "password",
  "passwords",
  "vault",
  "credential",
  "credentials",
  "secret",
  "secrets",
  "keychain",
  "onepassword",
  "1password",
  "bitwarden",
  "lastpass",
  "legal",
  "tax",
  "taxes",
  "therapy",
  "ssn",
  "sensitive",
]);

const SENSITIVE_TITLE =
  /\b(?:verification|security|login|sign[- ]?in|one[- ]time|2fa|otp|access)\s+code\b|\bpassword reset\b|\breset your password\b|\bbank statement\b|\bstatement is (?:ready|available)\b/i;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:password|passcode|passwd|passphrase|pin|api[\s_-]?key|secret|token|private key|seed phrase|recovery (?:code|phrase|key)|otp|2fa code|verification code|security code|access code|gate code|door code)\b\s*(?:is|was|=|:)/i,
  /-----BEGIN [A-Z ]+-----/,
  /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}\b/,
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA)[-_A-Za-z0-9]{10,}/,
  /\b(?:\d[ -]?){13,19}\b/,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /\bcode\b[^.\n]{0,20}\b\d{4,}\b/i,
];

const SENSITIVE_TOPIC =
  /\b(?:health|medical|medic(?:ine|ines|ation|ations)|doctor|dr\.|diagnos\w*|symptoms?|therap\w*|prescri\w*|pregnan\w*|allerg\w*|surgery|hospital|clinic|blood|illness|disease|cancer|mental|anxiety|depress\w*|salary|income|bank|account number|routing number|debt|loan|mortgage|credit card|tax(?:es)?|lawsuit|attorney|lawyer|court|divorce|religio\w*|sexual\w*|password|passcode|ssn|social security)\b/i;

const HEDGE =
  /\b(?:maybe|might|perhaps|probably|possibly|unsure|not sure|i think|i guess|i wonder|wondering|considering|thinking about|hopefully|hope to|would like|wish|if|unless|whether|could|should i|supposed to)\b/i;

/** Transient states that make "my X is Y" a mood, not a durable fact. */
const TRANSIENT =
  /\b(?:today|tonight|right now|currently|now|this (?:morning|afternoon|evening|week|weekend)|annoyed|angry|upset|sick|tired|busy|happy|sad|away|out|late|home|here|there|coming|going|mad|asleep|awake)\b/i;

const PAST_AFTER_ADVERB =
  /^(?:\w{2,}ed|got|went|did|was|were|had|heard|saw|made|knew|thought|found|said|told|came|left|took|gave|met|ran|sent|forgot)$/;
const PRESENT_ENDING_ED =
  /^(?:need|feed|speed|proceed|succeed|exceed|bleed|breed|heed|seed|weed|shred)$/;

const MARKER =
  /^(remember(?:\s+that\s*|\s*[:,-]\s*)|note to self\s*[:,-]?|for the record\s*[:,-]?|(?:note|fact|important|fyi|reminder|todo|to-do|commitment|preference)\s*:)\s*/i;

const COMMITMENT =
  /^(?:i|we)(?:'ll|\s+will|\s+shall|\s+am going to|'m going to|\s+are going to|'re going to|\s+promised|\s+committed to|\s+agreed to|\s+owe|\s+must)\b/i;
/** Words after "I will" that make a sentiment or a shrug, not a promise. */
const NOT_A_PROMISE =
  /^(?:never\s+|always\s+)?(?:see|forget|remember|miss|try|wonder|think|survive|manage)\b/i;
const NEEDS_DEADLINE = /^(?:be|do)\b/i;
const NEED_TO = /^(?:i|we)\s+(?:need|have|has)\s+to\b/i;
const DEADLINE =
  /\b(?:by|before|due|until|tomorrow|tonight|today|next \w+|this (?:week|weekend|month|morning|afternoon|evening)|on (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;
const REMIND_ME = /^(?:remind me to|remember to|don't forget to|do not forget to)\b/i;

const PREFERENCE =
  /^(?:i|we)(?:'d rather|\s+would rather|\s+(?:really\s+|strongly\s+|much\s+)?(?:prefer|dislike|don't like|do not like|can't stand|cannot stand|avoid))\b/i;
const ALWAYS_NEVER = /^(?:i|we)\s+(always|never)\s+(\S+)/i;
const FAVORITE = /^(?:my|our)\s+(?:favou?rite|preferred)\b.*\b(?:is|are)\b/i;
const PLEASE = /^please\s+(?:always|never|don't|do not)\b/i;

const FACT_LIVE = /^i(?:\s+live|\s+work|'m based|\s+am based)\s+(?:in|at|for|as|from)\b/i;
const FACT_MOVED = /^(?:i|we)\s+(?:moved|relocated)\s+to\b/i;
const FACT_MY =
  /^(?:my|our)\s+(?:[\p{L}'-]+\s+){0,3}?(?:birthday|anniversary|hometown|home town|timezone|time zone|nickname|middle name|employer|company|team|manager|boss|role|job title|partner|wife|husband|spouse|son|daughter|kids|children|dog|cat|pet|landlord)(?:'s\s+[\p{L}-]+)?\s+(?:is|are|was born)\b/iu;

const invalid = (detail: string): AuthoredError => new AuthoredError("AUTHORED_INVALID", detail);

function validDay(day: unknown): string {
  if (typeof day !== "string") throw invalid("day must be YYYY-MM-DD");
  const match = DAY.exec(day);
  if (!match) throw invalid("day must be YYYY-MM-DD");
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d)
    throw invalid("day must be a real calendar date");
  return day;
}

function validKinds(options: DigestOptions | undefined): ReadonlySet<string> {
  if (options === undefined) return new Set(DEFAULT_EXTRACT_KINDS);
  if (typeof options !== "object" || options === null) throw invalid("options must be an object");
  const kinds = options.extractKinds ?? DEFAULT_EXTRACT_KINDS;
  if (!Array.isArray(kinds) || kinds.some((k) => typeof k !== "string"))
    throw invalid("extractKinds must be an array of strings");
  return new Set(kinds.map((k) => k.toLowerCase()));
}

interface Item {
  id: string;
  title: string;
  text: string;
  timestamp: number;
  source: string;
  kind: string;
}

function collapse(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function bound(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Returns a well-formed copy, or undefined for anything malformed. */
function admit(raw: unknown): Item | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { id, title, text, timestamp, source, kind } = raw as Record<string, unknown>;
  if (typeof id !== "string" || id.length < 1 || id.length > DIGEST_LIMITS.idMax) return undefined;
  if (CONTROL.test(id) || id.trim() !== id) return undefined;
  if (typeof title !== "string" || typeof text !== "string") return undefined;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0)
    return undefined;
  if (typeof source !== "string") return undefined;
  if (kind !== undefined && typeof kind !== "string") return undefined;
  const cleanSource = bound(collapse(source), DIGEST_LIMITS.sourceMax);
  if (!cleanSource) return undefined;
  return {
    id,
    title: collapse(title.slice(0, 4 * DIGEST_LIMITS.titleMax)),
    text: text.slice(0, DIGEST_LIMITS.textScan),
    timestamp,
    source: cleanSource,
    kind: (kind ?? "").trim().toLowerCase(),
  };
}

function isSelfCitation(item: Item): boolean {
  return (
    item.source.toLowerCase() === DIGEST_SOURCE ||
    item.kind === DIGEST_SOURCE ||
    item.id.startsWith(`${DIGEST_SOURCE}:`) ||
    item.text.includes(DIGEST_MARKER)
  );
}

const hasSecret = (value: string): boolean => SECRET_PATTERNS.some((re) => re.test(value));

function isSensitiveItem(item: Item): boolean {
  const tokens = `${item.source} ${item.kind}`.toLowerCase().split(/[^a-z0-9]+/);
  if (tokens.some((t) => SENSITIVE_SOURCE_TOKENS.has(t))) return true;
  return SENSITIVE_TITLE.test(item.title) || hasSecret(item.title);
}

interface Line {
  text: string;
  quoted: boolean;
  task?: "open" | "done";
}

function inline(value: string): string {
  return collapse(
    value
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a: string, b?: string) => b ?? a)
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/`([^`]*)`/g, "$1")
      .replace(/\*\*|__|~~/g, "")
      .replace(/(^|[^\p{L}\p{N}])[*_]([^*_]+)[*_](?=[^\p{L}\p{N}]|$)/gu, "$1$2"),
  );
}

/** Markdown to plain lines, dropping code, HTML, headings and rules. */
function lines(markdown: string): Line[] {
  const out: Line[] = [];
  let fenced = false;
  const body = markdown.replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>\n]+>/g, " ");
  for (const raw of body.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !trimmed || /^#{1,6}(?:\s|$)/.test(trimmed) || /^(?:[-*_]\s*){3,}$/.test(trimmed))
      continue;
    let rest = trimmed;
    const quoted = rest.startsWith(">");
    rest = rest.replace(/^(?:>\s*)+/, "");
    rest = rest.replace(/^(?:[-*+]|\d+[.)])\s+/, "");
    let task: Line["task"];
    const box = /^\[([ xX])\]\s+/.exec(rest);
    if (box) {
      task = box[1] === " " ? "open" : "done";
      rest = rest.slice(box[0].length);
    }
    const text = inline(rest);
    if (text) out.push(task ? { text, quoted, task } : { text, quoted });
  }
  return out;
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?!\p{Ll})/u)
    .map((s) => s.trim())
    .filter(Boolean);
}

function summarize(item: Item): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines(item.text)) {
    for (const sentence of sentences(line.text)) {
      if (hasSecret(sentence)) continue;
      kept.push(sentence);
      length += sentence.length + 1;
      if (length > DIGEST_LIMITS.summaryMax) break;
    }
    if (length > DIGEST_LIMITS.summaryMax) break;
  }
  return bound(collapse(kept.join(" ")), DIGEST_LIMITS.summaryMax);
}

function normalize(value: string): string {
  return collapse(
    value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .replace(/[^\p{L}\p{N}\s]/gu, " "),
  );
}

interface Statement {
  kind: SuggestionKind;
  text: string;
}

function tidy(value: string): string {
  const text = value.replace(/[\s.;,:!]+$/u, "").trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function words(value: string): number {
  return value.split(/\s+/).filter(Boolean).length;
}

function permitted(value: string, minWords: number): boolean {
  if (value.length < DIGEST_LIMITS.statementMin || value.length > DIGEST_LIMITS.statementMax)
    return false;
  if (words(value) < minWords || value.includes("?")) return false;
  if (/["“”]/.test(value)) return false;
  return !HEDGE.test(value) && !hasSecret(value) && !SENSITIVE_TOPIC.test(value);
}

function patternKind(body: string): SuggestionKind | undefined {
  if (REMIND_ME.test(body)) return "commitment";
  const promise = COMMITMENT.exec(body);
  if (promise) {
    const rest = body.slice(promise[0].length).trimStart();
    if (NOT_A_PROMISE.test(rest)) return undefined;
    if (NEEDS_DEADLINE.test(rest) && !DEADLINE.test(rest)) return undefined;
    return "commitment";
  }
  if (NEED_TO.test(body) && DEADLINE.test(body)) return "commitment";
  if (PREFERENCE.test(body) || FAVORITE.test(body) || PLEASE.test(body)) return "preference";
  const always = ALWAYS_NEVER.exec(body);
  if (always) {
    const verb = always[2]!.toLowerCase().replace(/[^a-z]/g, "");
    if (!PAST_AFTER_ADVERB.test(verb) || PRESENT_ENDING_ED.test(verb)) return "preference";
  }
  if (FACT_LIVE.test(body) || FACT_MOVED.test(body)) return "fact";
  if (FACT_MY.test(body) && !TRANSIENT.test(body)) return "fact";
  return undefined;
}

function markerKind(marker: string): SuggestionKind {
  const m = marker.toLowerCase();
  if (/^(?:reminder|todo|to-do|commitment)/.test(m)) return "commitment";
  if (m.startsWith("preference")) return "preference";
  return "fact";
}

/** One explicit statement from a sentence, or undefined. */
function extract(sentence: string, line: Line): Statement | undefined {
  if (line.quoted || line.task === "done") return undefined;
  const plain = sentence.replace(/[‘’]/g, "'");
  if (line.task === "open") {
    const text = tidy(plain);
    return permitted(text, 2) ? { kind: "commitment", text } : undefined;
  }
  const marker = MARKER.exec(plain);
  const body = marker ? plain.slice(marker[0].length) : plain;
  if (!body) return undefined;
  const matched = patternKind(body);
  const kind = matched ?? (marker ? markerKind(marker[1]!) : undefined);
  if (!kind || (!matched && kind === "fact" && TRANSIENT.test(body))) return undefined;
  const text = tidy(body);
  return permitted(text, 3) ? { kind, text } : undefined;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function code(id: string): string {
  return id.includes("`") ? `\`\` ${id} \`\`` : `\`${id}\``;
}

interface Pending {
  kind: SuggestionKind;
  text: string;
  key: string;
  evidence: Item[];
}

function render(day: string, pending: Pending): DigestSuggestion {
  const evidence = pending.evidence.map((item) => item.id);
  const cites = pending.evidence.map(
    (item) =>
      `- ${bound(inline(item.title.replace(/<[^>]*>/g, "")).replace(/[<>[\]]/g, ""), DIGEST_LIMITS.titleMax) || "Untitled"} · ${item.source.replace(/[<>[\]]/g, "")} · ${code(item.id)}`,
  );
  return {
    id: `${DIGEST_SOURCE}:${pending.kind}:${hash(`${pending.kind}\n${pending.key}`)}`,
    title: bound(pending.text, DIGEST_LIMITS.titleMax),
    markdown: `${pending.text}.\n\nEvidence (${day}):\n${cites.join("\n")}`,
    kind: pending.kind,
    evidence,
  };
}

function byTime(a: Item, b: Item): number {
  if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function memoryKeys(items: readonly Item[]): Set<string> {
  const keys = new Set<string>();
  for (const item of items) {
    if (!MEMORY_KINDS.has(item.kind)) continue;
    const title = normalize(tidy(item.title));
    if (title) keys.add(title);
    for (const line of lines(item.text))
      for (const sentence of sentences(line.text)) {
        const marker = MARKER.exec(sentence);
        const key = normalize(tidy(marker ? sentence.slice(marker[0].length) : sentence));
        if (key) keys.add(key);
      }
  }
  return keys;
}

/**
 * Builds the daily log and the suggestions for `day` from items the caller
 * has already filtered to that day and authorized. Throws AUTHORED_INVALID
 * for a malformed day or options; skips malformed items.
 */
export function buildDay(
  day: string,
  items: readonly RecallItem[],
  options?: DigestOptions,
): DayDigest {
  const checkedDay = validDay(day);
  const extractKinds = validKinds(options);
  if (!Array.isArray(items)) throw invalid("items must be an array");

  const admitted: Item[] = [];
  for (const raw of items as readonly unknown[]) {
    const item = admit(raw);
    if (item && !isSelfCitation(item) && !isSensitiveItem(item)) admitted.push(item);
  }
  admitted.sort(byTime);
  const bounded = admitted.slice(0, DIGEST_LIMITS.items);

  const unique: Item[] = [];
  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  for (const item of bounded) {
    const content = `${normalize(item.title)}\n${normalize(item.text)}`;
    if (seenIds.has(item.id) || seenContent.has(content)) continue;
    seenIds.add(item.id);
    seenContent.add(content);
    unique.push(item);
  }

  const manual = (item: Item): number => (MANUAL_KINDS.has(item.kind) ? 0 : 1);
  const chosen = [...unique]
    .sort((a, b) => manual(a) - manual(b) || byTime(a, b))
    .slice(0, DIGEST_LIMITS.entries)
    .sort(byTime);
  const entries: DigestEntry[] = chosen.map((item) => ({
    id: item.id,
    title: bound(item.title, DIGEST_LIMITS.titleMax) || "Untitled",
    summary: summarize(item),
    timestamp: item.timestamp,
    source: item.source,
  }));

  const known = memoryKeys(unique);
  const pending = new Map<string, Pending>();
  for (const item of unique) {
    if (!extractKinds.has(item.kind)) continue;
    let fromItem = 0;
    for (const line of lines(item.text)) {
      for (const sentence of sentences(line.text)) {
        const statement = extract(sentence, line);
        if (!statement) continue;
        const key = normalize(statement.text);
        if (!key || known.has(key)) continue;
        const slot = `${statement.kind}\n${key}`;
        const existing = pending.get(slot);
        if (existing) {
          if (
            existing.evidence.length < DIGEST_LIMITS.evidence &&
            !existing.evidence.includes(item)
          )
            existing.evidence.push(item);
          continue;
        }
        if (fromItem >= DIGEST_LIMITS.suggestionsPerItem) continue;
        if (pending.size >= DIGEST_LIMITS.suggestions) continue;
        pending.set(slot, { ...statement, key, evidence: [item] });
        fromItem += 1;
      }
    }
  }

  return {
    day: checkedDay,
    entries,
    suggestions: [...pending.values()].map((p) => render(checkedDay, p)),
  };
}
