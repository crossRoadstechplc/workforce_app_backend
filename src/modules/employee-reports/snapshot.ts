import { DateTime } from "luxon";
import { isWorkingDay } from "../../shared/attendance-day.js";
import { round2 } from "../leave/annual-leave.policy.js";
import {
  fullDayMinutes,
  leaveDayCount,
  leaveFractionForWeekday,
  workDayCount,
  type ScheduleForFraction
} from "../../shared/schedule-day-fraction.js";

/**
 * Pure builder for the employee report snapshot. No database access, so it is unit-tested
 * directly. The service gathers rows and passes them in; the result is stored as JSON and
 * rendered to PDF by the admin portal and the employee app (same layout on both).
 */

export const SNAPSHOT_VERSION = 3;

/** Shown as "Prepared by" on every report; the generating admin is kept on the report row and audit log. */
export const REPORT_PREPARER = "Workforce System";

const WEEKDAY_SHORT = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export type RawSchedule = {
  name: string;
  checkInTime: string;
  checkOutTime: string;
  lateGraceMinutes: number;
  workingDays: number[];
  days: { weekday: number; checkInTime: string | null; checkOutTime: string | null }[];
};

export type RawTimesheet = {
  workDate: string;
  actualCheckIn: Date;
  actualCheckOut: Date | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyCheckoutMinutes: number;
  overtimeMinutes: number;
  isLate: boolean;
  isOpen: boolean;
  isMissingCheckout: boolean;
  /** v3: schedule instants for early check-in / overtime. Optional so older callers still compile. */
  scheduledCheckIn?: Date | null;
  scheduledCheckOut?: Date | null;
  checkOutSource?: string | null;
  timezone: string;
  lateReason: { reasonType: string; reasonDescription: string | null } | null;
  worksheetStatus: string | null;
  worksheetDescription?: string | null;
  corrections: { createdAt: Date; reason: string }[];
};

export type RawLeaveRequest = {
  type: string;
  code: string;
  tracksBalance: boolean;
  startDate: string;
  endDate: string;
  numberOfDays: number;
  reason: string;
  status: string;
  decisionReason: string | null;
  days: { date: string; session: string; dayFraction: number }[];
};

export type RawCorrectionRequest = {
  workDate: string;
  session: string;
  status: string;
  employeeNote: string | null;
  adminNote: string | null;
};

export type RawAnnualBalance = {
  hireDate: string;
  completedYears: number;
  currentYearGrant: number;
  carriedIn: number;
  entitledTotal: number;
  used: number;
  pending: number;
  expired: number;
  available: number;
  nextAnniversary: string;
};

export type SnapshotInput = {
  generatedAt: Date;
  /** Inclusive YYYY-MM-DD range. `to` must already be clamped to today. */
  from: string;
  to: string;
  organizationName: string;
  remarks: string | null;
  employee: {
    employeeCode: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    email: string | null;
    phone: string | null;
    jobTitle: string | null;
    status: string;
    employmentStartDate: string;
    department: string | null;
    office: string | null;
    officeTimezone: string | null;
    supervisor: string | null;
    schedule: RawSchedule | null;
  };
  timesheets: RawTimesheet[];
  /** Leave requests overlapping [min(from, Jan 1 of `to` year), to]. Any status. */
  leaveRequests: RawLeaveRequest[];
  correctionRequests: RawCorrectionRequest[];
  holidayDates: Iterable<string>;
  annual: RawAnnualBalance | null;
};

export type WorksheetState = "PRESENT" | "LATE" | "MISSING_CHECKOUT" | "OPEN" | "LEAVE" | "HOLIDAY" | "OFF" | "ABSENT";

export type WorksheetRow = {
  date: string;
  weekday: string;
  state: WorksheetState;
  scheduledIn: string | null;
  scheduledOut: string | null;
  checkIn: string | null;
  checkOut: string | null;
  workedMinutes: number;
  lateMinutes: number;
  overtimeMinutes: number;
  /** v3: minutes checked in before the scheduled start. */
  earlyCheckinMinutes: number;
  leaveType: string | null;
  leaveFraction: number | null;
  /** v3: FULL / MORNING / AFTERNOON for leave days. */
  leaveSession: string | null;
  /** Employee's worksheet text for the day (v2). */
  description: string | null;
  /** Late reason text when the employee was late (v2). */
  lateReason: string | null;
  note: string | null;
};

export type EmployeeReportSnapshotV1 = ReturnType<typeof buildEmployeeReportSnapshot>;

type DayRule = { checkInTime: string; checkOutTime: string };

function dayRules(schedule: RawSchedule | null): Map<number, DayRule> {
  const map = new Map<number, DayRule>();
  if (!schedule) return map;
  if (schedule.days.length) {
    for (const d of schedule.days) {
      map.set(d.weekday, {
        checkInTime: d.checkInTime ?? schedule.checkInTime,
        checkOutTime: d.checkOutTime ?? schedule.checkOutTime
      });
    }
    return map;
  }
  for (const weekday of schedule.workingDays) {
    map.set(weekday, { checkInTime: schedule.checkInTime, checkOutTime: schedule.checkOutTime });
  }
  return map;
}

function fractionSchedule(schedule: RawSchedule | null): ScheduleForFraction | null {
  if (!schedule) return null;
  return {
    workingDays: schedule.workingDays,
    checkInTime: schedule.checkInTime,
    checkOutTime: schedule.checkOutTime,
    days: schedule.days.map((d) => ({
      weekday: d.weekday,
      checkInTime: d.checkInTime ?? schedule.checkInTime,
      checkOutTime: d.checkOutTime ?? schedule.checkOutTime
    }))
  };
}

/** "Mon–Fri 08:30–17:30 · Sat 08:30–12:30" (consecutive weekdays with equal hours grouped). */
export function scheduleSummary(schedule: RawSchedule | null): string | null {
  if (!schedule) return null;
  const rules = dayRules(schedule);
  const parts: string[] = [];
  let groupStart: number | null = null;
  let prev: number | null = null;
  let prevKey = "";
  const flush = () => {
    if (groupStart === null || prev === null) return;
    const label = groupStart === prev ? WEEKDAY_SHORT[groupStart] : `${WEEKDAY_SHORT[groupStart]}–${WEEKDAY_SHORT[prev]}`;
    parts.push(`${label} ${prevKey}`);
  };
  for (let wd = 1; wd <= 7; wd++) {
    const rule = rules.get(wd);
    const key = rule ? `${rule.checkInTime}–${rule.checkOutTime}` : "";
    if (rule && key === prevKey && prev === wd - 1) {
      prev = wd;
      continue;
    }
    flush();
    groupStart = rule ? wd : null;
    prev = rule ? wd : null;
    prevKey = key;
  }
  flush();
  return parts.length ? parts.join(" · ") : null;
}

export function serviceLength(hireDate: string, asOf: string) {
  const hire = DateTime.fromISO(hireDate, { zone: "utc" });
  const end = DateTime.fromISO(asOf, { zone: "utc" });
  if (!hire.isValid || !end.isValid || end < hire) return { years: 0, months: 0, label: "0y 0m" };
  const diff = end.diff(hire, ["years", "months"]).toObject();
  const years = Math.floor(diff.years ?? 0);
  const months = Math.floor(diff.months ?? 0);
  return { years, months, label: `${years}y ${months}m` };
}

function initials(first: string, last: string) {
  return `${first.trim().charAt(0)}${last.trim().charAt(0)}`.toUpperCase();
}

function hhmm(date: Date | null, zone: string) {
  if (!date) return null;
  return DateTime.fromJSDate(date, { zone }).toFormat("HH:mm");
}

function inRange(date: string, from: string, to: string) {
  return date >= from && date <= to;
}

/**
 * One leave day. `fraction` is the stored schedule-weighted share (used for the attendance %);
 * `count` is what people read as leave days: FULL = 1, MORNING / AFTERNOON = 0.5.
 */
type LeaveDay = { fraction: number; count: number; session: string };

/** Leave days per date for one request: explicit day rows win, otherwise each working day in its span. */
function leaveDays(req: RawLeaveRequest, schedule: RawSchedule | null): Map<string, LeaveDay> {
  const map = new Map<string, LeaveDay>();
  const fraction = fractionSchedule(schedule);
  if (req.days.length) {
    for (const d of req.days) {
      // A short (half) working day such as Saturday counts 0.5 whatever the session, like the attendance print.
      const weekday = DateTime.fromISO(d.date, { zone: "utc" }).weekday;
      const dayCount = fraction ? workDayCount(fraction, weekday) || 1 : 1;
      map.set(d.date, { fraction: d.dayFraction, count: Math.min(dayCount, leaveDayCount(d.session)), session: d.session });
    }
    return map;
  }
  const start = DateTime.fromISO(req.startDate, { zone: "utc" });
  const end = DateTime.fromISO(req.endDate, { zone: "utc" });
  for (let d = start; d <= end; d = d.plus({ days: 1 })) {
    if (!isWorkingDay(schedule, d.weekday)) continue;
    const count = fraction ? workDayCount(fraction, d.weekday) || 1 : 1;
    map.set(d.toISODate()!, { fraction: count, count, session: "FULL" });
  }
  return map;
}

function minutesBetween(later: Date | null | undefined, earlier: Date | null | undefined) {
  if (!later || !earlier) return 0;
  return Math.max(0, Math.round((later.getTime() - earlier.getTime()) / 60_000));
}

/** Minutes before the scheduled start. */
export function earlyCheckinOf(ts: Pick<RawTimesheet, "scheduledCheckIn" | "actualCheckIn">) {
  return minutesBetween(ts.scheduledCheckIn, ts.actualCheckIn);
}

/** Minutes after the scheduled end, only for a real employee checkout (no missing / open / system checkout). */
export function overtimeOf(
  ts: Pick<RawTimesheet, "scheduledCheckOut" | "actualCheckOut" | "isMissingCheckout" | "isOpen" | "checkOutSource">
) {
  if (ts.isMissingCheckout || ts.isOpen || ts.checkOutSource === "SYSTEM") return 0;
  return minutesBetween(ts.actualCheckOut, ts.scheduledCheckOut);
}

export function buildEmployeeReportSnapshot(input: SnapshotInput) {
  const { employee, from, to } = input;
  const schedule = employee.schedule;
  const rules = dayRules(schedule);
  const fraction = fractionSchedule(schedule);
  const dayMinutes = fraction ? fullDayMinutes(fraction) : 480;
  /** Scheduled weight of a weekday: 1 for a full day, ~0.5 for a half day, 0 when off. */
  const weightOf = (weekday: number) => (fraction ? leaveFractionForWeekday(fraction, weekday) : 0);
  const holidays = new Set(input.holidayDates);
  const timesheetByDate = new Map(input.timesheets.map((t) => [t.workDate, t]));
  const yearStart = `${to.slice(0, 4)}-01-01`;

  const approved = input.leaveRequests.filter((r) => r.status === "APPROVED");
  const approvedDays = approved.map((r) => ({ req: r, days: leaveDays(r, schedule) }));

  const correctionsByDate = new Map<string, RawCorrectionRequest[]>();
  for (const c of input.correctionRequests) {
    const list = correctionsByDate.get(c.workDate) ?? [];
    list.push(c);
    correctionsByDate.set(c.workDate, list);
  }

  let workingDays = 0;
  let presentDays = 0;
  let absentDays = 0;
  let lateDays = 0;
  let holidayDays = 0;
  let leaveDayTotal = 0;
  let leaveFullDays = 0;
  let leaveHalfDays = 0;
  let earlyCheckinMinutes = 0;
  let missingCheckoutDays = 0;
  let lateMinutes = 0;
  let earlyCheckoutMinutes = 0;
  let overtimeMinutes = 0;
  let workedMinutes = 0;
  let scheduledWeight = 0;
  let leaveWeight = 0;
  let holidayWeight = 0;
  let absentWeight = 0;

  const worksheet: WorksheetRow[] = [];
  const start = DateTime.fromISO(from, { zone: "utc" });
  const end = DateTime.fromISO(to, { zone: "utc" });

  for (let d = start; d <= end; d = d.plus({ days: 1 })) {
    const date = d.toISODate()!;
    const weekday = d.weekday;
    const working = isWorkingDay(schedule, weekday);
    const rule = rules.get(weekday) ?? null;
    const ts = timesheetByDate.get(date) ?? null;
    const leave = approvedDays.find((l) => l.days.has(date)) ?? null;
    const leaveDay = leave ? leave.days.get(date)! : null;
    const leaveFraction = leaveDay ? leaveDay.fraction : null;
    const holiday = holidays.has(date);
    const notes: string[] = [];
    const weight = working ? weightOf(weekday) : 0;
    let lateReason: string | null = null;

    if (working) {
      workingDays += 1;
      scheduledWeight += weight;
    }
    if (leaveDay && working) {
      leaveDayTotal += leaveDay.count;
      if (leaveDay.count >= 1) leaveFullDays += 1;
      else leaveHalfDays += 1;
      leaveWeight += Math.min(weight, leaveDay.fraction);
    }
    const dayEarlyIn = ts ? earlyCheckinOf(ts) : 0;
    const dayOvertime = ts ? overtimeOf(ts) : 0;

    let state: WorksheetState;
    if (ts) {
      presentDays += 1;
      workedMinutes += ts.workedMinutes;
      lateMinutes += ts.lateMinutes;
      earlyCheckoutMinutes += ts.earlyCheckoutMinutes;
      overtimeMinutes += dayOvertime;
      earlyCheckinMinutes += dayEarlyIn;
      if (ts.isLate) lateDays += 1;
      const missing = ts.isMissingCheckout || (ts.isOpen && !ts.actualCheckOut);
      if (missing) missingCheckoutDays += 1;
      state = missing ? (ts.isOpen ? "OPEN" : "MISSING_CHECKOUT") : ts.isLate ? "LATE" : "PRESENT";
      if (ts.lateReason) {
        lateReason = ts.lateReason.reasonDescription?.trim() || ts.lateReason.reasonType;
        notes.push(lateReason);
      }
      if (ts.earlyCheckoutMinutes > 0) notes.push(`Left ${ts.earlyCheckoutMinutes}m early`);
      if (ts.corrections.length) notes.push("Corrected by admin");
    } else if (leave) {
      state = "LEAVE";
    } else if (holiday) {
      state = "HOLIDAY";
      if (working) {
        holidayDays += 1;
        holidayWeight += weight;
      }
    } else if (!working) {
      state = "OFF";
    } else {
      state = "ABSENT";
      absentDays += 1;
      absentWeight += weight;
    }
    if (leaveDay && ts) notes.push(`${leave!.req.type} ${leaveDay.count}d`);
    for (const c of correctionsByDate.get(date) ?? []) notes.push(`Correction ${c.status.toLowerCase()}`);

    worksheet.push({
      date,
      weekday: WEEKDAY_SHORT[weekday],
      state,
      scheduledIn: working ? rule?.checkInTime ?? null : null,
      scheduledOut: working ? rule?.checkOutTime ?? null : null,
      checkIn: ts ? hhmm(ts.actualCheckIn, ts.timezone) : null,
      checkOut: ts ? hhmm(ts.actualCheckOut, ts.timezone) : null,
      workedMinutes: ts?.workedMinutes ?? 0,
      lateMinutes: ts?.lateMinutes ?? 0,
      overtimeMinutes: dayOvertime,
      earlyCheckinMinutes: dayEarlyIn,
      leaveType: leave ? leave.req.type : null,
      leaveFraction,
      leaveSession: leaveDay ? leaveDay.session : null,
      description: ts?.worksheetDescription?.trim() || null,
      lateReason,
      note: notes.length ? notes.join("; ") : null
    });
  }

  // Attendance % counts only absence and lateness, against scheduled work (half days weigh less).
  // Approved leave and holidays are not expected work; missing checkout and corrections do not count.
  const expectedDays = round2(scheduledWeight - leaveWeight - holidayWeight);
  const latePenalty = dayMinutes > 0 ? lateMinutes / dayMinutes : 0;
  const attendanceRate =
    expectedDays > 0 ? round2((Math.max(0, expectedDays - absentWeight - latePenalty) / expectedDays) * 100) : null;

  const approvedLeaves = approved
    .filter((r) => r.startDate <= to && r.endDate >= from)
    .map((r) => {
      const days = leaveDays(r, schedule);
      let total = 0;
      let daysInRange = 0;
      for (const [date, ld] of days) {
        total += ld.count;
        if (inRange(date, from, to)) daysInRange += ld.count;
      }
      return {
        type: r.type,
        from: r.startDate,
        to: r.endDate,
        days: round2(total),
        daysInRange: round2(daysInRange),
        reason: r.reason,
        decisionReason: r.decisionReason
      };
    });

  const corrections = [
    ...input.timesheets.flatMap((t) =>
      t.corrections.map((c) => ({ date: t.workDate, kind: "ADMIN_EDIT" as const, status: "APPLIED", reason: c.reason, adminNote: null as string | null }))
    ),
    ...input.correctionRequests.map((c) => ({
      date: c.workDate,
      kind: "REQUEST" as const,
      status: c.status,
      reason: c.employeeNote ?? "",
      adminNote: c.adminNote
    }))
  ].sort((a, b) => a.date.localeCompare(b.date));

  const byTypeMap = new Map<string, { type: string; code: string; tracksBalance: boolean; takenInRange: number; takenThisYear: number }>();
  for (const { req, days } of approvedDays) {
    const row = byTypeMap.get(req.type) ?? { type: req.type, code: req.code, tracksBalance: req.tracksBalance, takenInRange: 0, takenThisYear: 0 };
    for (const [date, ld] of days) {
      if (inRange(date, from, to)) row.takenInRange += ld.count;
      if (inRange(date, yearStart, to)) row.takenThisYear += ld.count;
    }
    byTypeMap.set(req.type, row);
  }
  const byType = [...byTypeMap.values()]
    .map((r) => ({ ...r, takenInRange: round2(r.takenInRange), takenThisYear: round2(r.takenThisYear) }))
    .sort((a, b) => a.type.localeCompare(b.type));

  const inRangeRequests = input.leaveRequests.filter((r) => r.startDate <= to && r.endDate >= from);
  const countStatus = (s: string) => inRangeRequests.filter((r) => r.status === s).length;

  return {
    version: SNAPSHOT_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    period: { from, to, days: worksheet.length },
    organization: { name: input.organizationName },
    createdBy: { name: REPORT_PREPARER },
    remarks: input.remarks,
    employee: {
      code: employee.employeeCode,
      firstName: employee.firstName,
      middleName: employee.middleName,
      lastName: employee.lastName,
      initials: initials(employee.firstName, employee.lastName),
      email: employee.email,
      phone: employee.phone,
      jobTitle: employee.jobTitle,
      status: employee.status,
      department: employee.department,
      office: employee.office,
      officeTimezone: employee.officeTimezone,
      supervisor: employee.supervisor,
      hireDate: employee.employmentStartDate,
      service: serviceLength(employee.employmentStartDate, to),
      schedule: schedule
        ? { name: schedule.name, summary: scheduleSummary(schedule), lateGraceMinutes: schedule.lateGraceMinutes }
        : null
    },
    attendance: {
      workingDays,
      presentDays,
      absentDays,
      lateDays,
      holidayDays,
      leaveDays: round2(leaveDayTotal),
      leaveFullDays,
      leaveHalfDays,
      earlyCheckinMinutes,
      missingCheckoutDays,
      lateMinutes,
      earlyCheckoutMinutes,
      overtimeMinutes,
      workedMinutes,
      dayMinutes,
      expectedDays,
      absentWeight: round2(absentWeight),
      attendanceRate,
      approvedLeaves,
      corrections
    },
    leave: {
      annual: input.annual,
      byType,
      requestsInRange: {
        approved: countStatus("APPROVED"),
        pending: countStatus("PENDING"),
        rejected: countStatus("REJECTED"),
        cancelled: countStatus("CANCELLED")
      }
    },
    worksheet
  };
}
