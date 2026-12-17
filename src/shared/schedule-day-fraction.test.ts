import { describe, expect, it } from "vitest";
import { applyLeaveSessions, sumLeaveDayFractions, workingLeaveDays } from "./schedule-day-fraction.js";

// Mon–Fri 08:00–17:00, Saturday 09:00–12:00 (as configured in the admin).
const schedule = {
  workingDays: [1, 2, 3, 4, 5, 6],
  days: [
    ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, checkInTime: "08:00", checkOutTime: "17:00" })),
    { weekday: 6, checkInTime: "09:00", checkOutTime: "12:00" }
  ]
};
const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const zone = "Africa/Addis_Ababa";

describe("leave day counting", () => {
  it("counts a weekday as 1 and the short Saturday as 0.5 (Sunday off)", () => {
    // 2026-11-02 is a Monday; 2026-11-08 a Sunday.
    const days = workingLeaveDays(utc("2026-11-02"), utc("2026-11-08"), zone, schedule);
    expect(days.map((d) => d.dayFraction)).toEqual([1, 1, 1, 1, 1, 0.5]);
    expect(sumLeaveDayFractions(applyLeaveSessions(days))).toBe(5.5);
  });

  it("counts any half session as 0.5, also on Saturday", () => {
    const days = workingLeaveDays(utc("2026-11-06"), utc("2026-11-07"), zone, schedule);
    const planned = applyLeaveSessions(days, [
      { date: utc("2026-11-06"), session: "AFTERNOON" },
      { date: utc("2026-11-07"), session: "MORNING" }
    ]);
    expect(planned.map((d) => d.dayFraction)).toEqual([0.5, 0.5]);
    expect(sumLeaveDayFractions(applyLeaveSessions(days))).toBe(1.5); // Friday + Saturday FULL
  });

  it("treats every day as 1 when all days are the same length", () => {
    const flat = { workingDays: [1, 2, 3, 4, 5], checkInTime: "08:30", checkOutTime: "17:30" };
    const days = workingLeaveDays(utc("2026-11-02"), utc("2026-11-08"), zone, flat);
    expect(sumLeaveDayFractions(days)).toBe(5);
  });
});
