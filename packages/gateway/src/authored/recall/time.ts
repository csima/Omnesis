// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Adrien Conrath

import { zonedDateTimeToMs } from "../../enrichment/temporal/temporal-range.js";

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The calendar date `YYYY-MM-DD`, or undefined when it is not a real date. */
export function parseDay(day: string): { year: number; month: number; day: number } | undefined {
  const match = DAY.exec(day);
  if (!match) return undefined;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(year, month - 1, date));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== date
  )
    return undefined;
  return { year, month, day: date };
}

function start(day: string, timeZone: string): number {
  const parts = parseDay(day);
  if (!parts) throw new Error("invalid day");
  return zonedDateTimeToMs({ ...parts, hour: 0, minute: 0, second: 0, millisecond: 0 }, timeZone);
}

/** Adds `delta` calendar days to `day`. */
export function addDays(day: string, delta: number): string {
  const parts = parseDay(day);
  if (!parts) throw new Error("invalid day");
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + delta))
    .toISOString()
    .slice(0, 10);
}

/** The local day `day` in `timeZone` as a half-open epoch-ms window; DST days are 23 or 25 hours. */
export function dayWindow(day: string, timeZone: string): { startMs: number; endMs: number } {
  return { startMs: start(day, timeZone), endMs: start(addDays(day, 1), timeZone) };
}

/** The local calendar date of `atMs` in `timeZone`. */
export function localDay(atMs: number, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(atMs));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The latest local day that has ended at `nowMs`: yesterday in `timeZone`. */
export function latestCompletedDay(nowMs: number, timeZone: string): string {
  return addDays(localDay(nowMs, timeZone), -1);
}
