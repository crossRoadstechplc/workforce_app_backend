export const BASE_ANNUAL_DAYS = 16;
/**
 * Leave years kept after their own year. 1 = only two leave years are open at any time: a year's
 * leftover expires on the anniversary when the grant two years later arrives (2024 → expires at the 2026 grant).
 */
export const MAX_CARRY_YEARS = 1;

const MS_PER_DAY = 86_400_000;

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Rounds down to a whole or half day (13.33 → 13, 6.67 → 6.5). */
export function floorHalf(n: number): number {
  return Math.floor(round2(n) * 2) / 2;
}

export function toUtcDate(value: Date): Date {
  return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
}

export function addUtcDays(value: Date, days: number): Date {
  const d = toUtcDate(value);
  return new Date(d.getTime() + days * MS_PER_DAY);
}

export function addCalendarYearsUtc(value: Date, years: number): Date {
  const d = toUtcDate(value);
  const year = d.getUTCFullYear() + years;
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay)));
}

export function utcDayDiff(from: Date, to: Date): number {
  return Math.floor((toUtcDate(to).getTime() - toUtcDate(from).getTime()) / MS_PER_DAY);
}

export function ymd(value: Date): string {
  return toUtcDate(value).toISOString().slice(0, 10);
}

/** Full hire-date anniversaries completed on `asOf`. */
export function completedYearsOfService(hire: Date, asOf: Date): number {
  const start = toUtcDate(hire);
  const day = toUtcDate(asOf);
  if (day < start) return 0;
  let years = day.getUTCFullYear() - start.getUTCFullYear();
  const anniversary = addCalendarYearsUtc(start, years);
  if (day < anniversary) years -= 1;
  return Math.max(0, years);
}

export function addCalendarMonthsUtc(value: Date, months: number): Date {
  const d = toUtcDate(value);
  const target = d.getUTCMonth() + months;
  const year = d.getUTCFullYear() + Math.floor(target / 12);
  const month = ((target % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d.getUTCDate(), lastDay)));
}

/** Completed calendar months from `from` to `asOf` (Jan 15 → Jul 15 = 6). */
export function serviceMonths(from: Date, asOf: Date): number {
  const start = toUtcDate(from);
  const day = toUtcDate(asOf);
  if (day <= start) return 0;
  let months = (day.getUTCFullYear() - start.getUTCFullYear()) * 12 + (day.getUTCMonth() - start.getUTCMonth());
  if (addCalendarMonthsUtc(start, months) > day) months -= 1;
  return Math.max(0, months);
}

/** First-year leave earned so far: 16 / 12 per completed month, rounded down to a half day. */
export function proRataLeave(hire: Date, asOf: Date): number {
  const months = Math.min(12, serviceMonths(hire, asOf));
  return Math.min(BASE_ANNUAL_DAYS, floorHalf((BASE_ANNUAL_DAYS * months) / 12));
}

/**
 * Entitlement for a leave year that starts after `completedYearsAtStart` years of service:
 * 16 days for the first and second year, +1 for every two more years (16, 16, 17, 17, 18, …).
 * The first year (0 completed years) builds up month by month until it is complete.
 */
export function annualEntitlement(completedYearsAtStart: number, hire: Date, asOf: Date, periodEnd: Date): number {
  if (completedYearsAtStart < 1) {
    if (toUtcDate(asOf) >= addUtcDays(toUtcDate(periodEnd), 1) || completedYearsOfService(hire, asOf) >= 1) {
      return BASE_ANNUAL_DAYS;
    }
    return proRataLeave(hire, asOf);
  }
  return BASE_ANNUAL_DAYS + Math.floor(completedYearsAtStart / 2);
}

export function leaveYearPeriod(hire: Date, completedYearsAtStart: number): { start: Date; end: Date } {
  const start = addCalendarYearsUtc(hire, completedYearsAtStart);
  const next = addCalendarYearsUtc(hire, completedYearsAtStart + 1);
  return { start, end: addUtcDays(next, -1) };
}

export function expiresOn(periodStart: Date): Date {
  return addCalendarYearsUtc(periodStart, 1 + MAX_CARRY_YEARS);
}

export function todayInZone(zone: string, now = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  return new Date(Date.UTC(year, month - 1, day));
}

export type FifoBucket = { id: string; remaining: number };
export type FifoAllocation = { bucketId: string; days: number };

export function allocateFifo(
  buckets: FifoBucket[],
  days: number
): { ok: true; allocations: FifoAllocation[] } | { ok: false; shortfall: number; allocations: FifoAllocation[] } {
  let need = round2(Math.max(0, days));
  const allocations: FifoAllocation[] = [];
  for (const bucket of buckets) {
    if (need <= 0) break;
    const take = round2(Math.min(Math.max(0, bucket.remaining), need));
    if (take <= 0) continue;
    allocations.push({ bucketId: bucket.id, days: take });
    need = round2(need - take);
  }
  if (need > 0) return { ok: false, shortfall: need, allocations };
  return { ok: true, allocations };
}

export function remainingOf(bucket: { grantedDays: number; usedDays: number; pendingDays: number; expiredDays: number }): number {
  return round2(bucket.grantedDays - bucket.usedDays - bucket.pendingDays - bucket.expiredDays);
}

// ---------------------------------------------------------------------------------------------
// Replay: rebuilds an employee's annual leave from scratch, in date order.
// Grants arrive on each hire anniversary, leave is taken from the oldest open year first, and a
// year's leftover expires when its `expiresOn` arrives. Each leave is charged to the years that
// were open on the day it starts, so old leave never eats this year's balance.
// ---------------------------------------------------------------------------------------------

export type SimLedgerType = "GRANT" | "TOP_UP" | "RESERVE" | "CONSUME" | "EXPIRE" | "ADJUST";

export type SimRequest = { id: string; status: "PENDING" | "APPROVED"; days: number; startDate: Date; requestedAt?: Date };
export type SimAdjustment = { days: number; at: Date; note?: string | null; leaveRequestId?: string | null };

export type SimBucket = {
  serviceYears: number;
  periodStart: Date;
  periodEnd: Date;
  expiresOn: Date;
  granted: number;
  used: number;
  pending: number;
  expired: number;
  remaining: number;
  status: "OPEN" | "EXPIRED";
};

export type SimLedgerEntry = {
  serviceYears: number;
  type: SimLedgerType;
  days: number;
  at: Date;
  leaveRequestId?: string | null;
  note?: string | null;
};

export type SimAllocation = { leaveRequestId: string; serviceYears: number; days: number };

export type SimResult = {
  buckets: SimBucket[];
  ledger: SimLedgerEntry[];
  allocations: SimAllocation[];
  /** Requests that could not be charged to any leave year (e.g. dated before the start date). */
  unallocated: string[];
};

type WorkBucket = Omit<SimBucket, "remaining"> & { adjusted: number };

export function simulateAnnualLeave(input: {
  hire: Date;
  asOf: Date;
  requests: SimRequest[];
  adjustments?: SimAdjustment[];
}): SimResult {
  const hire = toUtcDate(input.hire);
  const today = toUtcDate(input.asOf);
  const buckets = new Map<number, WorkBucket>();
  const ledger: SimLedgerEntry[] = [];
  const allocations = new Map<string, SimAllocation>();
  const unallocated: string[] = [];

  const ordered = () => [...buckets.values()].sort((a, b) => a.serviceYears - b.serviceYears);
  const open = () => ordered().filter((b) => b.status === "OPEN");
  const remaining = (b: WorkBucket) =>
    remainingOf({ grantedDays: b.granted, usedDays: b.used, pendingDays: b.pending, expiredDays: b.expired });

  function accrue(day: Date) {
    if (day < hire) return;
    const years = completedYearsOfService(hire, day);
    for (let n = 0; n <= years; n++) {
      const period = leaveYearPeriod(hire, n);
      const entitlement = annualEntitlement(n, hire, day, period.end);
      const found = buckets.get(n);
      if (!found) {
        buckets.set(n, {
          serviceYears: n,
          periodStart: period.start,
          periodEnd: period.end,
          expiresOn: expiresOn(period.start),
          granted: entitlement,
          used: 0,
          pending: 0,
          expired: 0,
          adjusted: 0,
          status: "OPEN"
        });
        ledger.push({ serviceYears: n, type: "GRANT", days: entitlement, at: period.start });
        continue;
      }
      const extra = round2(entitlement - (found.granted - found.adjusted));
      if (extra > 0 && found.status === "OPEN") {
        found.granted = round2(found.granted + extra);
        ledger.push({ serviceYears: n, type: "TOP_UP", days: extra, at: day });
      }
    }
    for (const b of open()) {
      if (b.expiresOn > day) continue;
      const leftover = Math.max(0, remaining(b));
      b.expired = round2(b.expired + leftover);
      b.status = "EXPIRED";
      if (leftover > 0) ledger.push({ serviceYears: b.serviceYears, type: "EXPIRE", days: leftover, at: b.expiresOn });
    }
  }

  function charge(days: number, apply: (b: WorkBucket, days: number) => void): boolean {
    const candidates = open();
    if (!candidates.length) return false;
    const result = allocateFifo(
      candidates.map((b) => ({ id: String(b.serviceYears), remaining: remaining(b) })),
      days
    );
    const parts = [...result.allocations];
    if (!result.ok) {
      // More than the balance: the rest goes on the newest year (shows as negative there).
      const newest = String(candidates.at(-1)!.serviceYears);
      const existing = parts.find((p) => p.bucketId === newest);
      if (existing) existing.days = round2(existing.days + result.shortfall);
      else parts.push({ bucketId: newest, days: result.shortfall });
    }
    for (const part of parts) apply(buckets.get(Number(part.bucketId))!, part.days);
    return true;
  }

  type Event =
    | { kind: "request"; at: Date; order: number; request: SimRequest }
    | { kind: "adjust"; at: Date; order: number; adjustment: SimAdjustment };
  const clamp = (d: Date) => {
    const day = toUtcDate(d);
    return day > today ? today : day;
  };
  const events: Event[] = [
    ...input.requests.map((request, i) => ({ kind: "request" as const, at: clamp(request.startDate), order: i, request })),
    ...(input.adjustments ?? []).map((adjustment, i) => ({
      kind: "adjust" as const,
      at: clamp(adjustment.at),
      order: input.requests.length + i,
      adjustment
    }))
  ].sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);

  for (const event of events) {
    accrue(event.at);
    if (event.kind === "request") {
      const { request } = event;
      const days = round2(request.days);
      if (days <= 0) continue;
      const type: SimLedgerType = request.status === "APPROVED" ? "CONSUME" : "RESERVE";
      const ok = charge(days, (b, part) => {
        if (type === "CONSUME") b.used = round2(b.used + part);
        else b.pending = round2(b.pending + part);
        ledger.push({ serviceYears: b.serviceYears, type, days: part, at: event.at, leaveRequestId: request.id });
        const key = `${request.id}:${b.serviceYears}`;
        const prev = allocations.get(key);
        allocations.set(key, { leaveRequestId: request.id, serviceYears: b.serviceYears, days: round2((prev?.days ?? 0) + part) });
      });
      if (!ok) unallocated.push(request.id);
      continue;
    }
    const { adjustment } = event;
    const amount = round2(adjustment.days);
    if (amount === 0) continue;
    const meta = { at: event.at, note: adjustment.note ?? null, leaveRequestId: adjustment.leaveRequestId ?? null };
    if (amount > 0) {
      const newest = open().at(-1);
      if (!newest) continue;
      newest.granted = round2(newest.granted + amount);
      newest.adjusted = round2(newest.adjusted + amount);
      ledger.push({ serviceYears: newest.serviceYears, type: "ADJUST", days: amount, ...meta });
    } else {
      charge(Math.abs(amount), (b, part) => {
        b.used = round2(b.used + part);
        ledger.push({ serviceYears: b.serviceYears, type: "ADJUST", days: -part, ...meta });
      });
    }
  }
  accrue(today);

  return {
    buckets: ordered().map(({ adjusted: _adjusted, ...b }) => ({ ...b, remaining: remaining({ ...b, adjusted: 0 }) })),
    ledger,
    allocations: [...allocations.values()],
    unallocated
  };
}
