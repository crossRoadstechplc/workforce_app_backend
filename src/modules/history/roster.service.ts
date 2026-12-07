import { DateTime } from "luxon";
import { prisma } from "../../database/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { employeeOfficeFilter, type OfficeScope } from "../../shared/office-scope.js";
import { formatWorkDateKey } from "../../shared/work-date.js";
import { leaveDayCount, workDayCount, type ScheduleForFraction } from "../../shared/schedule-day-fraction.js";
import { isWorkingDay } from "../../shared/attendance-day.js";
import { attendanceCorrectnessService } from "../attendance-correctness/attendance-correctness.service.js";
import { holidayLookup } from "../holidays/holiday.service.js";

type ScheduleInfo = {
  workingDays: number[];
  checkInTime?: string;
  checkOutTime?: string;
  days: { weekday: number; checkInTime?: string; checkOutTime?: string }[];
  timezone: string;
};

function dayBounds(date: Date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const end = new Date(start.getTime() + 86_400_000);
  return { start, end };
}

function parseIsoDate(value: string) {
  const dt = DateTime.fromISO(value, { zone: "utc" });
  if (!dt.isValid) throw new AppError(422, "INVALID_DATE", "Invalid date");
  return dt.startOf("day").toJSDate();
}

function assertNotFutureDate(date: Date) {
  const today = DateTime.utc().startOf("day");
  const d = DateTime.fromJSDate(date, { zone: "utc" }).startOf("day");
  if (d > today) throw new AppError(422, "FUTURE_DATE_NOT_ALLOWED", "Cannot view future dates");
}

function assertNotFutureMonth(year: number, month: number) {
  const selected = DateTime.utc(year, month, 1).startOf("month");
  const current = DateTime.utc().startOf("month");
  if (selected > current) throw new AppError(422, "FUTURE_DATE_NOT_ALLOWED", "Cannot view future months");
}


function employeeWhere(organizationId: string, scope: OfficeScope, officeId?: string) {
  return { status: "ACTIVE" as const, organizationId, ...employeeOfficeFilter(scope, officeId) };
}

/** Remark for an employee who started after the first day of the report period. */
function startRemark(startKey: string, fromKey: string, toKey: string): string | null {
  if (startKey <= fromKey) return null;
  const label = DateTime.fromISO(startKey, { zone: "utc" }).toFormat("MMM dd, yyyy");
  if (startKey > toKey) return `Starts ${label} (after this period)`;
  return `Started ${label}; days before not counted`;
}

function person(e: {
  id: string;
  employeeCode: string;
  firstName: string;
  lastName: string;
  department?: { name: string } | null;
  officeId: string | null;
  office?: { id: string; name: string } | null;
}) {
  return {
    id: e.id,
    employeeCode: e.employeeCode,
    firstName: e.firstName,
    lastName: e.lastName,
    department: e.department?.name ?? null,
    officeId: e.officeId,
    office: e.office ? { id: e.office.id, name: e.office.name } : null
  };
}

function deriveAttendanceState(input: {
  timesheet: {
    status: string;
    isOpen: boolean;
    isLate: boolean;
    isMissingCheckout: boolean;
    actualCheckOut: Date | null;
  } | null;
  onLeave: boolean;
  onHoliday: boolean;
  workingDay: boolean;
}) {
  if (input.timesheet) {
    if (input.timesheet.isMissingCheckout || (input.timesheet.isOpen && !input.timesheet.actualCheckOut)) {
      return input.timesheet.isLate ? "PRESENT_LATE" : "PRESENT_ON_TIME";
    }
    return input.timesheet.status;
  }
  if (input.onLeave) return "ON_LEAVE";
  if (input.onHoliday) return "PUBLIC_HOLIDAY";
  if (!input.workingDay) return "NON_WORKING_DAY";
  return "NOT_CHECKED_IN";
}

export const rosterService = {
  async attendanceDayRoster(
    organizationId: string,
    input: { date: string; officeId?: string; status?: string },
    scope: OfficeScope
  ) {
    const date = parseIsoDate(input.date);
    assertNotFutureDate(date);
    const { start, end } = dayBounds(date);
    const weekday = DateTime.fromJSDate(start, { zone: "utc" }).weekday;

    const employees = await prisma.employee.findMany({
      where: employeeWhere(organizationId, scope, input.officeId),
      include: {
        office: { select: { id: true, name: true } },
        department: { select: { name: true } },
        schedule: { include: { days: { select: { weekday: true, checkInTime: true, checkOutTime: true } } } }
      },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }]
    });

    const employeeIds = employees.map((e) => e.id);
    const [timesheets, approvedLeaves, worksheets] = await prisma.$transaction([
      prisma.timesheet.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: start, lt: end } },
        include: {
          lateReason: true,
          worksheet: { select: { id: true, status: true } },
          locations: { select: { type: true, photoUrl: true, createdAt: true } }
        }
      }),
      prisma.leaveRequest.findMany({
        where: {
          employeeId: { in: employeeIds },
          status: "APPROVED",
          startDate: { lte: start },
          endDate: { gte: start }
        },
        select: {
          employeeId: true,
          id: true,
          leaveTypeId: true,
          startDate: true,
          endDate: true,
          leaveType: { select: { id: true, name: true } },
          days: { where: { date: start }, select: { session: true, dayFraction: true } }
        }
      }),
      prisma.worksheet.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: start, lt: end } },
        select: { id: true, employeeId: true, status: true, workDescription: true }
      })
    ]);

    const timesheetByEmployee = new Map(timesheets.map((t) => [t.employeeId, t]));
    const leaveByEmployee = new Map(approvedLeaves.map((l) => [l.employeeId, l]));
    const worksheetByEmployee = new Map(worksheets.map((w) => [w.employeeId, w]));
    const correctnessByEmployee = await attendanceCorrectnessService.mapForEmployees(employeeIds, start);
    const holidayByEmployee = await holidayLookup.mapForEmployees(employeeIds, start);

    const items = employees.map((e) => {
      const timesheet = timesheetByEmployee.get(e.id) ?? null;
      const leave = leaveByEmployee.get(e.id) ?? null;
      const worksheet = worksheetByEmployee.get(e.id) ?? null;
      const holiday = holidayByEmployee.get(e.id) ?? null;
      const workingDay = isWorkingDay(e.schedule, weekday);
      const attendanceState = deriveAttendanceState({
        timesheet,
        onLeave: !!leave,
        onHoliday: !!holiday,
        workingDay
      });

      return {
        employee: person(e),
        office: e.office ? { id: e.office.id, name: e.office.name } : null,
        attendanceState,
        correctnessStatus: correctnessByEmployee.get(e.id)?.status ?? null,
        correctnessRequestId: correctnessByEmployee.get(e.id)?.id ?? null,
        isWorkingDay: workingDay,
        timesheet: timesheet
          ? {
              id: timesheet.id,
              status: timesheet.status,
              actualCheckIn: timesheet.actualCheckIn,
              actualCheckOut: timesheet.actualCheckOut,
              scheduledCheckOut: timesheet.scheduledCheckOut,
              lateMinutes: timesheet.lateMinutes,
              workedMinutes: timesheet.workedMinutes,
              isOpen: timesheet.isOpen,
              isLate: timesheet.isLate,
              isMissingCheckout: timesheet.isMissingCheckout,
              checkOutSource: timesheet.checkOutSource,
              lateReason: timesheet.lateReason,
              checkInPhotoUrl:
                timesheet.locations.filter((l) => l.type === "CHECK_IN").sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]
                  ?.photoUrl ?? null,
              checkOutPhotoUrl: (() => {
                const outs = timesheet.locations
                  .filter((l) => l.type === "CHECK_OUT")
                  .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
                return outs[outs.length - 1]?.photoUrl ?? null;
              })()
            }
          : null,
        leave: leave
          ? {
              id: leave.id,
              status: "APPROVED" as const,
              label:
                leave.days[0]?.session === "MORNING"
                  ? "Half day · Morning"
                  : leave.days[0]?.session === "AFTERNOON"
                    ? "Half day · Afternoon"
                    : "Approved leave",
              startDate: leave.startDate,
              endDate: leave.endDate,
              leaveType: leave.leaveType,
              daySession: leave.days[0]?.session ?? "FULL"
            }
          : null,
        holiday: holiday
          ? {
              id: holiday.id,
              kenatKey: holiday.kenatKey,
              nameEn: holiday.nameEn,
              nameAm: holiday.nameAm,
              label: holiday.nameEn
            }
          : null,
        worksheet: worksheet
          ? {
              id: worksheet.id,
              status: worksheet.status
            }
          : null
      };
    });

    const filtered = input.status
      ? items.filter((row) =>
          input.status!.startsWith("CORRECTNESS_")
            ? row.correctnessStatus === input.status!.replace("CORRECTNESS_", "")
            : row.attendanceState === input.status
        )
      : items;

    const counts = {
      totalEmployees: items.length,
      // Attended that day (any timesheet). Do not require isOpen — past days are almost all checked out.
      checkedIn: items.filter((r) => !!r.timesheet).length,
      checkedOut: items.filter((r) => !!r.timesheet?.actualCheckOut && !r.timesheet.isOpen).length,
      late: items.filter((r) => r.timesheet?.isLate).length,
      onLeave: items.filter((r) => r.attendanceState === "ON_LEAVE").length,
      onHoliday: items.filter((r) => r.attendanceState === "PUBLIC_HOLIDAY").length,
      notCheckedIn: items.filter((r) => r.attendanceState === "NOT_CHECKED_IN").length,
      correctnessPending: items.filter((r) => r.correctnessStatus === "PENDING").length,
      worksheetsSubmitted: items.filter((r) => !!r.worksheet).length,
      nonWorkingDay: items.filter((r) => r.attendanceState === "NON_WORKING_DAY").length
    };

    return { date: input.date, items: filtered, counts };
  },

  async attendancePeriodSummary(
    organizationId: string,
    input: { from: string; to: string; officeId?: string },
    scope: OfficeScope
  ) {
    const rangeStart = DateTime.fromISO(input.from, { zone: "utc" }).startOf("day");
    const rangeEnd = DateTime.fromISO(input.to, { zone: "utc" }).startOf("day");
    if (!rangeStart.isValid || !rangeEnd.isValid) throw new AppError(422, "INVALID_DATE", "Invalid date");
    if (rangeStart > rangeEnd) throw new AppError(422, "INVALID_DATE_RANGE", "from must be on or before to");

    const today = DateTime.utc().startOf("day");
    if (rangeStart > today) throw new AppError(422, "FUTURE_DATE_NOT_ALLOWED", "Cannot view future dates");
    const lastDay = rangeEnd > today ? today : rangeEnd;
    if (lastDay.diff(rangeStart, "days").days > 92) {
      throw new AppError(422, "DATE_RANGE_TOO_LARGE", "Date range cannot exceed 92 days");
    }

    const employees = await prisma.employee.findMany({
      where: employeeWhere(organizationId, scope, input.officeId),
      include: {
        office: { select: { id: true, name: true } },
        department: { select: { name: true } },
        schedule: { include: { days: { select: { weekday: true, checkInTime: true, checkOutTime: true } } } }
      },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }]
    });

    const employeeIds = employees.map((e) => e.id);
    const start = rangeStart.toJSDate();
    const endExclusive = lastDay.plus({ days: 1 }).toJSDate();

    const [timesheets, approvedLeaves] = await prisma.$transaction([
      prisma.timesheet.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: start, lt: endExclusive } },
        select: {
          employeeId: true,
          workDate: true,
          isLate: true,
          isOpen: true,
          isMissingCheckout: true,
          actualCheckOut: true,
          checkOutSource: true,
          status: true
        }
      }),
      prisma.leaveRequest.findMany({
        where: {
          employeeId: { in: employeeIds },
          status: "APPROVED",
          startDate: { lt: endExclusive },
          endDate: { gte: start }
        },
        select: {
          employeeId: true,
          startDate: true,
          endDate: true,
          days: { select: { date: true, session: true, dayFraction: true } }
        }
      })
    ]);

    const timesheetsByEmployee = new Map<string, typeof timesheets>();
    for (const t of timesheets) {
      const list = timesheetsByEmployee.get(t.employeeId) ?? [];
      list.push(t);
      timesheetsByEmployee.set(t.employeeId, list);
    }
    const leavesByEmployee = new Map<string, typeof approvedLeaves>();
    for (const l of approvedLeaves) {
      const list = leavesByEmployee.get(l.employeeId) ?? [];
      list.push(l);
      leavesByEmployee.set(l.employeeId, list);
    }
    const holidayDatesByEmployee = await holidayLookup.employeeHolidayDates(employeeIds, start, endExclusive);

    const items = employees.map((e) => {
      let missingCheckInDays = 0;
      let missingCheckOutDays = 0;
      let employeeCheckoutDays = 0;
      let systemCheckoutDays = 0;
      let lateDays = 0;
      let leaveDays = 0;
      let holidayDays = 0;
      let presentDays = 0;
      let workingDays = 0;

      const empTimesheets = timesheetsByEmployee.get(e.id) ?? [];
      const empLeaves = leavesByEmployee.get(e.id) ?? [];
      const empHolidays = holidayDatesByEmployee.get(e.id) ?? new Set<string>();
      const timesheetByDate = new Map(empTimesheets.map((t) => [formatWorkDateKey(t.workDate), t]));
      // Days before the employee started are not working days for them (not "no check-in").
      const startKey = formatWorkDateKey(e.employmentStartDate);
      const dayTimes: ScheduleForFraction = {
        workingDays: e.schedule?.workingDays ?? [],
        checkInTime: e.schedule?.checkInTime,
        checkOutTime: e.schedule?.checkOutTime,
        days: (e.schedule?.days ?? []).map((day) => ({
          weekday: day.weekday,
          checkInTime: day.checkInTime ?? e.schedule?.checkInTime ?? "08:30",
          checkOutTime: day.checkOutTime ?? e.schedule?.checkOutTime ?? "17:30"
        }))
      };

      for (let d = rangeStart; d <= lastDay; d = d.plus({ days: 1 })) {
        const key = d.toISODate()!;
        const weekday = d.weekday;
        if (key < startKey) continue;
        if (!isWorkingDay(e.schedule, weekday)) continue;
        // A short day (e.g. Saturday 09:00–12:00) is half a working day; its other half is time off.
        const dayCount = workDayCount(dayTimes, weekday) || 1;
        workingDays += dayCount;

        const matchingLeave = empLeaves.find((l) => {
          const s = DateTime.fromJSDate(l.startDate, { zone: "utc" }).startOf("day");
          const en = DateTime.fromJSDate(l.endDate, { zone: "utc" }).startOf("day");
          return d >= s && d <= en;
        });
        // Share of this working day not covered by leave (e.g. 0.5 on a weekday half-day leave).
        // Present + leave + holiday + no check-in always adds up to working days.
        let remaining: number = dayCount;
        if (matchingLeave) {
          const dayRow = matchingLeave.days.find((row) => {
            const rowDate = DateTime.fromJSDate(row.date, { zone: "utc" }).toISODate();
            return rowDate === key;
          });
          // Count as people do: FULL = 1, half session = 0.5, never more than the day itself
          // (any leave on a Saturday half day = 0.5). The stored dayFraction is schedule-weighted
          // (a 3h Saturday = 0.33) and is meant for balances, not this count.
          // Legacy requests without day rows cover the whole day.
          const leaveCount = Math.min(dayCount, dayRow ? leaveDayCount(dayRow.session) : dayCount);
          leaveDays += leaveCount;
          remaining = dayCount - leaveCount;
          if (remaining <= 0) continue;
        }

        if (empHolidays.has(key)) {
          holidayDays += remaining;
          continue;
        }

        const timesheet = timesheetByDate.get(key);
        if (!timesheet) {
          missingCheckInDays += remaining;
          continue;
        }

        presentDays += remaining;
        if (timesheet.isLate) lateDays += 1;
        if (timesheet.isMissingCheckout || (timesheet.isOpen && !timesheet.actualCheckOut)) {
          missingCheckOutDays += 1;
        }
        if (timesheet.actualCheckOut && !timesheet.isOpen) {
          if (timesheet.checkOutSource === "SYSTEM") systemCheckoutDays += 1;
          else if (timesheet.checkOutSource === "EMPLOYEE") employeeCheckoutDays += 1;
        }
      }

      return {
        employee: person(e),
        office: e.office ? { id: e.office.id, name: e.office.name } : null,
        workingDays: Math.round(workingDays * 100) / 100,
        presentDays: Math.round(presentDays * 100) / 100,
        leaveDays: Math.round(leaveDays * 100) / 100,
        holidayDays: Math.round(holidayDays * 100) / 100,
        lateDays,
        missingCheckInDays: Math.round(missingCheckInDays * 100) / 100,
        missingCheckOutDays,
        employeeCheckoutDays,
        systemCheckoutDays,
        employmentStartDate: startKey,
        remarks: startRemark(startKey, rangeStart.toISODate()!, lastDay.toISODate()!)
      };
    });

    const counts = {
      totalEmployees: items.length,
      employeesMissingCheckIn: items.filter((i) => i.missingCheckInDays > 0).length,
      employeesMissingCheckOut: items.filter((i) => i.missingCheckOutDays > 0).length,
      totalMissingCheckInDays: items.reduce((sum, i) => sum + i.missingCheckInDays, 0),
      totalMissingCheckOutDays: items.reduce((sum, i) => sum + i.missingCheckOutDays, 0),
      totalEmployeeCheckouts: items.reduce((sum, i) => sum + i.employeeCheckoutDays, 0),
      totalSystemCheckouts: items.reduce((sum, i) => sum + i.systemCheckoutDays, 0),
      totalHolidayDays: items.reduce((sum, i) => sum + i.holidayDays, 0)
    };

    return {
      from: rangeStart.toISODate()!,
      to: lastDay.toISODate()!,
      items,
      counts
    };
  },

  async attendanceMonthSummary(
    organizationId: string,
    input: { year: number; month: number; officeId?: string },
    scope: OfficeScope
  ) {
    assertNotFutureMonth(input.year, input.month);
    const monthStart = DateTime.utc(input.year, input.month, 1).startOf("day");
    const monthEnd = monthStart.plus({ months: 1 }).minus({ days: 1 });
    const today = DateTime.utc().startOf("day");
    const lastDay = monthEnd > today ? today : monthEnd;

    const period = await this.attendancePeriodSummary(
      organizationId,
      { from: monthStart.toISODate()!, to: lastDay.toISODate()!, officeId: input.officeId },
      scope
    );

    return {
      year: input.year,
      month: input.month,
      ...period
    };
  },

  async attendanceRangeSummary(
    organizationId: string,
    input: { from: string; to: string; officeId?: string },
    scope: OfficeScope
  ) {
    return this.attendancePeriodSummary(organizationId, input, scope);
  },

  async leaveDayRoster(
    organizationId: string,
    input: { date: string; officeId?: string; status?: string },
    scope: OfficeScope
  ) {
    const date = parseIsoDate(input.date);
    assertNotFutureDate(date);
    const { start, end } = dayBounds(date);

    const employees = await prisma.employee.findMany({
      where: employeeWhere(organizationId, scope, input.officeId),
      include: { office: { select: { id: true, name: true } } },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }]
    });

    const employeeIds = employees.map((e) => e.id);
    const leaves = await prisma.leaveRequest.findMany({
      where: {
        employeeId: { in: employeeIds },
        // Cancelled requests are hidden from admins.
        status: { not: "CANCELLED" },
        startDate: { lt: end },
        endDate: { gte: start }
      },
      include: {
        leaveType: { select: { id: true, name: true } },
        days: { where: { date: start }, select: { date: true, session: true, dayFraction: true } }
      },
      orderBy: { requestedAt: "desc" }
    });

    // Prefer APPROVED, then PENDING, then latest other for the day.
    const leaveByEmployee = new Map<string, (typeof leaves)[number]>();
    const rank = (status: string) => (status === "APPROVED" ? 0 : status === "PENDING" ? 1 : 2);
    for (const leave of leaves) {
      const current = leaveByEmployee.get(leave.employeeId);
      if (!current || rank(leave.status) < rank(current.status)) {
        leaveByEmployee.set(leave.employeeId, leave);
      }
    }

    const items = employees.map((e) => {
      const leave = leaveByEmployee.get(e.id) ?? null;
      const leaveState = leave ? (leave.status === "APPROVED" ? "ON_LEAVE" : leave.status) : "NONE";
      const day = leave?.days[0] ?? null;
      return {
        employee: person(e),
        office: e.office ? { id: e.office.id, name: e.office.name } : null,
        leaveState,
        leave: leave
          ? {
              id: leave.id,
              status: leave.status,
              startDate: leave.startDate,
              endDate: leave.endDate,
              numberOfDays: leave.numberOfDays,
              reason: leave.reason,
              leaveType: leave.leaveType,
              daySession: day?.session ?? "FULL",
              dayFraction: day ? Number(day.dayFraction) : null
            }
          : null
      };
    });

    const filtered = input.status ? items.filter((row) => row.leaveState === input.status) : items;

    const counts = {
      totalEmployees: items.length,
      onLeave: items.filter((r) => r.leaveState === "ON_LEAVE").length,
      pending: items.filter((r) => r.leaveState === "PENDING").length,
      none: items.filter((r) => r.leaveState === "NONE").length,
      rejected: items.filter((r) => r.leaveState === "REJECTED").length,
      cancelled: items.filter((r) => r.leaveState === "CANCELLED").length
    };

    return { date: input.date, items: filtered, counts };
  },

  async worksheetDayRoster(
    organizationId: string,
    input: { date: string; officeId?: string; status?: string },
    scope: OfficeScope
  ) {
    const date = parseIsoDate(input.date);
    assertNotFutureDate(date);
    const { start, end } = dayBounds(date);

    const employees = await prisma.employee.findMany({
      where: employeeWhere(organizationId, scope, input.officeId),
      include: { office: { select: { id: true, name: true } } },
      orderBy: [{ lastName: "asc" }, { firstName: "asc" }]
    });

    const employeeIds = employees.map((e) => e.id);
    const [worksheets, timesheets, approvedLeaves] = await prisma.$transaction([
      prisma.worksheet.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: start, lt: end } },
        select: {
          id: true,
          employeeId: true,
          status: true,
          workDescription: true,
          submittedAt: true,
          timesheetId: true
        }
      }),
      prisma.timesheet.findMany({
        where: { employeeId: { in: employeeIds }, workDate: { gte: start, lt: end } },
        select: { id: true, employeeId: true, workedMinutes: true, status: true, actualCheckIn: true, actualCheckOut: true }
      }),
      prisma.leaveRequest.findMany({
        where: {
          employeeId: { in: employeeIds },
          status: "APPROVED",
          startDate: { lte: start },
          endDate: { gte: start }
        },
        select: { employeeId: true }
      })
    ]);

    const worksheetByEmployee = new Map(worksheets.map((w) => [w.employeeId, w]));
    const timesheetByEmployee = new Map(timesheets.map((t) => [t.employeeId, t]));
    const leaveSet = new Set(approvedLeaves.map((l) => l.employeeId));
    const holidayByEmployee = await holidayLookup.mapForEmployees(employeeIds, start);

    const items = employees.map((e) => {
      const worksheet = worksheetByEmployee.get(e.id) ?? null;
      const timesheet = timesheetByEmployee.get(e.id) ?? null;
      const onLeave = leaveSet.has(e.id);
      const onHoliday = holidayByEmployee.has(e.id);
      const worksheetState = worksheet
        ? worksheet.status
        : onLeave
          ? "ON_LEAVE"
          : onHoliday
            ? "PUBLIC_HOLIDAY"
            : "MISSING";
      return {
        employee: person(e),
        office: e.office ? { id: e.office.id, name: e.office.name } : null,
        worksheetState,
        holiday: onHoliday
          ? {
              id: holidayByEmployee.get(e.id)!.id,
              nameEn: holidayByEmployee.get(e.id)!.nameEn,
              label: holidayByEmployee.get(e.id)!.nameEn
            }
          : null,
        worksheet: worksheet
          ? {
              id: worksheet.id,
              status: worksheet.status,
              workDescription: worksheet.workDescription,
              submittedAt: worksheet.submittedAt
            }
          : null,
        timesheet: timesheet
          ? {
              id: timesheet.id,
              workedMinutes: timesheet.workedMinutes,
              status: timesheet.status,
              actualCheckIn: timesheet.actualCheckIn,
              actualCheckOut: timesheet.actualCheckOut
            }
          : null
      };
    });

    const filtered = input.status ? items.filter((row) => row.worksheetState === input.status) : items;

    const counts = {
      totalEmployees: items.length,
      submitted: items.filter((r) => r.worksheetState === "SUBMITTED").length,
      reviewed: items.filter((r) => r.worksheetState === "REVIEWED").length,
      missing: items.filter((r) => r.worksheetState === "MISSING").length,
      onLeave: items.filter((r) => r.worksheetState === "ON_LEAVE").length,
      onHoliday: items.filter((r) => r.worksheetState === "PUBLIC_HOLIDAY").length
    };

    return { date: input.date, items: filtered, counts };
  }
};
