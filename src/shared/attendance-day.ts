/** Schedule shape needed to decide whether a weekday is a working day (1 = Monday). */
export type WorkingDaySchedule = {
  workingDays: number[];
  days?: { weekday: number }[] | null;
};

/** Per-day schedule rows win over the legacy `workingDays` array when present. */
export function isWorkingDay(schedule: WorkingDaySchedule | null | undefined, weekday: number) {
  if (!schedule) return false;
  if (schedule.days?.length) return schedule.days.some((d) => d.weekday === weekday);
  return schedule.workingDays.includes(weekday);
}
