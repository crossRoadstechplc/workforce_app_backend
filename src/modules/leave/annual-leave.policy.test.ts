import { describe, expect, it } from "vitest";
import {
  allocateFifo,
  annualEntitlement,
  BASE_ANNUAL_DAYS,
  completedYearsOfService,
  expiresOn,
  leaveYearPeriod,
  proRataLeave,
  remainingOf,
  serviceMonths,
  simulateAnnualLeave,
  toUtcDate
} from "./annual-leave.policy.js";

function utc(y: number, m: number, d: number) {
  return new Date(Date.UTC(y, m - 1, d));
}

describe("completedYearsOfService", () => {
  it("uses hire-date anniversary, not calendar year", () => {
    const hire = utc(2023, 12, 20);
    expect(completedYearsOfService(hire, utc(2025, 1, 1))).toBe(1);
    expect(completedYearsOfService(hire, utc(2025, 12, 19))).toBe(1);
    expect(completedYearsOfService(hire, utc(2025, 12, 20))).toBe(2);
  });

  it("handles Feb 29 hires on non-leap years", () => {
    const hire = utc(2020, 2, 29);
    expect(completedYearsOfService(hire, utc(2021, 2, 27))).toBe(0);
    expect(completedYearsOfService(hire, utc(2021, 2, 28))).toBe(1);
    expect(completedYearsOfService(hire, utc(2024, 2, 29))).toBe(4);
  });
});

describe("annualEntitlement", () => {
  it("matches Ethiopian formula examples", () => {
    const hire = utc(2016, 3, 15);
    const asOf = utc(2026, 3, 15);
    const periodEnd = utc(2026, 3, 14);
    // Years 1–2: 16, years 3–4: 17, years 5–6: 18 (n = completed years at the start of the leave year).
    expect(annualEntitlement(1, hire, asOf, periodEnd)).toBe(16);
    expect(annualEntitlement(2, hire, asOf, periodEnd)).toBe(17);
    expect(annualEntitlement(3, hire, asOf, periodEnd)).toBe(17);
    expect(annualEntitlement(4, hire, asOf, periodEnd)).toBe(18);
    expect(annualEntitlement(5, hire, asOf, periodEnd)).toBe(18);
    expect(annualEntitlement(9, hire, asOf, periodEnd)).toBe(20);
  });

  it("uses pro-rata before the first anniversary, in whole or half days", () => {
    const hire = utc(2026, 1, 1);
    expect(serviceMonths(hire, utc(2026, 7, 1))).toBe(6);
    expect(serviceMonths(hire, utc(2026, 6, 30))).toBe(5);
    expect(proRataLeave(hire, utc(2026, 7, 1))).toBe(8);
    expect(proRataLeave(hire, utc(2026, 6, 1))).toBe(6.5); // 16 × 5 / 12 = 6.67 → 6.5
    expect(proRataLeave(hire, utc(2026, 11, 1))).toBe(13); // 16 × 10 / 12 = 13.33 → 13
    expect(annualEntitlement(0, hire, utc(2026, 7, 1), utc(2026, 12, 31))).toBe(8);
    expect(annualEntitlement(0, hire, utc(2027, 1, 1), utc(2026, 12, 31))).toBe(16);
  });

  it("counts calendar months on month-end hires", () => {
    expect(serviceMonths(utc(2026, 1, 31), utc(2026, 2, 28))).toBe(1);
    expect(serviceMonths(utc(2026, 1, 31), utc(2026, 2, 27))).toBe(0);
  });
});

describe("carry-forward window", () => {
  it("keeps only two leave years open: a year expires when the grant two years later arrives", () => {
    const start = utc(2024, 3, 15);
    expect(expiresOn(start)).toEqual(utc(2026, 3, 15));
  });
});

describe("simulateAnnualLeave", () => {
  const hire = utc(2024, 3, 1);
  const approved = (id: string, start: Date, days: number) => ({ id, status: "APPROVED" as const, days, startDate: start });

  it("follows the agreed flow: 16 + 16, 10 used from the oldest year, the rest expires at the 2026 grant", () => {
    const at2025 = simulateAnnualLeave({ hire, asOf: utc(2025, 6, 1), requests: [approved("r1", utc(2025, 5, 5), 10)] });
    expect(at2025.buckets.map((b) => [b.granted, b.used, b.remaining])).toEqual([
      [16, 10, 6],
      [16, 0, 16]
    ]);
    expect(at2025.allocations).toEqual([{ leaveRequestId: "r1", serviceYears: 0, days: 10 }]);

    const at2026 = simulateAnnualLeave({ hire, asOf: utc(2026, 3, 1), requests: [approved("r1", utc(2025, 5, 5), 10)] });
    expect(at2026.buckets.map((b) => [b.status, b.granted, b.expired, b.remaining])).toEqual([
      ["EXPIRED", 16, 6, 0],
      ["OPEN", 16, 0, 16],
      ["OPEN", 17, 0, 17]
    ]);
    expect(at2026.buckets.filter((b) => b.status === "OPEN")).toHaveLength(2);
  });

  it("charges old leave to the year open at the time, not to this year's balance", () => {
    const result = simulateAnnualLeave({
      hire: utc(2020, 1, 1),
      asOf: utc(2026, 6, 1),
      requests: [approved("old", utc(2021, 6, 1), 10)]
    });
    const open = result.buckets.filter((b) => b.status === "OPEN");
    // Open on 2026-06-01: the 2025 year (6th: 18) and the 2026 year (7th: 19); the 2021 leave came out of 2020.
    expect(open.map((b) => b.remaining)).toEqual([18, 19]);
    expect(result.allocations).toEqual([{ leaveRequestId: "old", serviceYears: 0, days: 10 }]);
  });

  it("builds the first year month by month and keeps pending separate", () => {
    const result = simulateAnnualLeave({
      hire,
      asOf: utc(2024, 9, 1),
      requests: [{ id: "p", status: "PENDING", days: 1.5, startDate: utc(2024, 10, 1) }]
    });
    expect(result.buckets).toHaveLength(1);
    expect(result.buckets[0]).toMatchObject({ granted: 8, pending: 1.5, remaining: 6.5 });
  });

  it("replays manual adjustments", () => {
    const result = simulateAnnualLeave({
      hire,
      asOf: utc(2025, 6, 1),
      requests: [],
      adjustments: [
        { days: 2, at: utc(2025, 4, 1), note: "bonus" },
        { days: -1, at: utc(2025, 5, 1), note: "correction" }
      ]
    });
    expect(result.buckets.map((b) => [b.granted, b.used, b.remaining])).toEqual([
      [16, 1, 15],
      [18, 0, 18]
    ]);
    expect(result.ledger.filter((e) => e.type === "ADJUST").map((e) => [e.days, e.note])).toEqual([
      [2, "bonus"],
      [-1, "correction"]
    ]);
  });
});

describe("allocateFifo", () => {
  it("consumes oldest carry first, matching the 22-day example", () => {
    const buckets = [
      { id: "y1", remaining: 6 },
      { id: "y2", remaining: 16 }
    ];
    expect(remainingOf({ grantedDays: 16, usedDays: 10, pendingDays: 0, expiredDays: 0 })).toBe(6);
    const eight = allocateFifo(buckets, 8);
    expect(eight).toEqual({
      ok: true,
      allocations: [
        { bucketId: "y1", days: 6 },
        { bucketId: "y2", days: 2 }
      ]
    });
    const tooMuch = allocateFifo(buckets, 23);
    expect(tooMuch.ok).toBe(false);
    if (!tooMuch.ok) expect(tooMuch.shortfall).toBe(1);
  });
});

describe("leaveYearPeriod", () => {
  it("runs from anniversary to the day before the next anniversary", () => {
    const hire = utc(2024, 3, 15);
    expect(leaveYearPeriod(hire, 0)).toEqual({ start: utc(2024, 3, 15), end: utc(2025, 3, 14) });
    expect(leaveYearPeriod(hire, 1)).toEqual({ start: utc(2025, 3, 15), end: utc(2026, 3, 14) });
  });
});

describe("round helpers", () => {
  it("keeps date-only UTC values", () => {
    expect(toUtcDate(new Date("2026-03-15T18:22:00.000Z"))).toEqual(utc(2026, 3, 15));
    expect(BASE_ANNUAL_DAYS).toBe(16);
  });
});
