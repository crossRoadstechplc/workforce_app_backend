import { DateTime } from "luxon";

/** Default zone used when an employee has no office (matches Office.timezone default). */
export const DEFAULT_TIMEZONE = "Africa/Addis_Ababa";

/** Fields journaled in WeeklyTaskLog.changes when they differ. */
export const TRACKED_FIELDS = [
  "weekStart",
  "title",
  "description",
  "category",
  "assignees",
  "status",
  "priority",
  "plannedHours",
  "actualHours",
  "remarks"
] as const;

export type TrackedField = (typeof TRACKED_FIELDS)[number];
export type FieldChanges = Partial<Record<TrackedField, { from: unknown; to: unknown }>>;

function parseKey(key: string) {
  const dt = DateTime.fromISO(key, { zone: "utc" });
  if (!dt.isValid) throw new Error(`Invalid date key: ${key}`);
  return dt;
}

/** Monday (ISO week start) of the week that contains dateKey, as YYYY-MM-DD. */
export function weekStartOf(dateKey: string): string {
  return parseKey(dateKey).startOf("week").toISODate()!;
}

/** ISO-8601 week number and week-year of dateKey, e.g. 2026-12-14 → { week: 51, year: 2026 }. */
export function isoWeekOf(dateKey: string): { week: number; year: number } {
  const dt = parseKey(dateKey);
  return { week: dt.weekNumber, year: dt.weekYear };
}

/** "Week 51 · Dec 14 – 20, 2026" (used in CSV exports). */
export function weekLabel(weekStartKey: string): string {
  const start = parseKey(weekStartKey);
  const end = start.plus({ days: 6 });
  const range =
    start.month === end.month
      ? `${start.toFormat("LLL d")} – ${end.toFormat("d")}`
      : `${start.toFormat("LLL d")} – ${end.toFormat("LLL d")}`;
  return `Week ${start.weekNumber} · ${range}, ${end.year}`;
}

/** Sunday of the week that contains dateKey. */
export function weekEndOf(dateKey: string): string {
  return parseKey(weekStartOf(dateKey)).plus({ days: 6 }).toISODate()!;
}

export function addDays(dateKey: string, days: number): string {
  return parseKey(dateKey).plus({ days }).toISODate()!;
}

/** A task is a late entry when it is recorded after the end (Sunday) of its week. */
export function isLateEntry(weekStartKey: string, todayKey: string): boolean {
  return todayKey > weekEndOf(weekStartKey);
}

/** Number of whole days between two keys (to - from). */
export function daysBetween(from: string, to: string): number {
  return Math.round(parseKey(to).diff(parseKey(from), "days").days);
}

/** UTC instants bounding the local calendar days [fromKey 00:00, toKey 24:00) in zone. */
export function dayBoundsUtc(fromKey: string, toKey: string, zone: string) {
  const start = DateTime.fromISO(fromKey, { zone }).startOf("day");
  const end = DateTime.fromISO(toKey, { zone }).plus({ days: 1 }).startOf("day");
  return { gte: start.toUTC().toJSDate(), lt: end.toUTC().toJSDate() };
}

function normalize(value: unknown): unknown {
  if (value === undefined || value === "") return null;
  if (typeof value === "number") return Math.round(value * 100) / 100;
  return value;
}

/** Field-level diff of tracked fields; only keys present in `after` are compared. */
export function diffFields(before: Record<string, unknown>, after: Record<string, unknown>): FieldChanges {
  const changes: FieldChanges = {};
  for (const field of TRACKED_FIELDS) {
    if (!(field in after)) continue;
    const from = normalize(before[field]);
    const to = normalize(after[field]);
    if (from !== to) changes[field] = { from, to };
  }
  return changes;
}

export type TaskStatus = "PLANNED" | "IN_PROGRESS" | "DONE" | "BLOCKED";

/**
 * A task's status given its (live) sub-tasks, so the two never disagree:
 * - every sub-task done → the task is done;
 * - a "done" task with open sub-tasks reopens (in progress if any work started, else planned);
 * - a planned task whose sub-tasks have started → in progress.
 * Blocked and in-progress are kept otherwise; a task with no sub-tasks keeps its own status.
 */
export function rollUpStatus(current: TaskStatus, children: TaskStatus[]): TaskStatus {
  if (children.length === 0) return current;
  if (children.every((s) => s === "DONE")) return "DONE";
  const started = children.some((s) => s === "DONE" || s === "IN_PROGRESS");
  if (current === "DONE") return started ? "IN_PROGRESS" : "PLANNED";
  if (current === "PLANNED" && started) return "IN_PROGRESS";
  return current;
}

export function round2(value: number) {
  return Math.round(value * 100) / 100;
}
