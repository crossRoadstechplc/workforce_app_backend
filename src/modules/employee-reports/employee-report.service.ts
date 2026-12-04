import { DateTime } from "luxon";
import { prisma } from "../../database/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { auditJson, type AuditContext } from "../../shared/audit.js";
import { pageMeta, pagination } from "../../shared/pagination.js";
import { assertSameOrganization } from "../../shared/tenancy.js";
import { assertOfficeInScope, employeeOfficeFilter, type OfficeScope } from "../../shared/office-scope.js";
import { formatWorkDateKey, todayWorkDateKey, workDateFromKey } from "../../shared/work-date.js";
import { emitToUser } from "../../realtime/socket.server.js";
import { deliverNotification } from "../notifications/notification.service.js";
import { holidayLookup } from "../holidays/holiday.service.js";
import { annualLeaveService } from "../leave/annual-leave.service.js";
import { employeeNoteService } from "../employees/employee-note.service.js";
import { buildEmployeeReportSnapshot, type RawAnnualBalance } from "./snapshot.js";

const DEFAULT_TIMEZONE = "Africa/Addis_Ababa";
export const MAX_RANGE_DAYS = 366;
/** A second identical request (same admin, employee, period) inside this window returns the first report. */
const DEDUPE_WINDOW_MS = 60_000;

export type CreateReportInput = { from: string; to: string; remarks?: string | null };

const summarySelect = {
  id: true,
  number: true,
  organizationId: true,
  employeeId: true,
  periodStart: true,
  periodEnd: true,
  remarks: true,
  viewedAt: true,
  createdAt: true,
  employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, officeId: true, userId: true } },
  createdBy: { select: { email: true, employee: { select: { firstName: true, lastName: true } } } }
} as const;

type SummaryRow = {
  id: string;
  number: number;
  employeeId: string;
  periodStart: Date;
  periodEnd: Date;
  remarks: string | null;
  viewedAt: Date | null;
  createdAt: Date;
  employee: { id: string; employeeCode: string; firstName: string; lastName: string };
  createdBy: { email: string; employee: { firstName: string; lastName: string } | null };
};

export function reportNumber(n: number) {
  return `RPT-${String(n).padStart(6, "0")}`;
}

function personName(user: { email: string; employee: { firstName: string; lastName: string } | null }) {
  return user.employee ? `${user.employee.firstName} ${user.employee.lastName}` : user.email;
}

function mapSummary(row: SummaryRow) {
  return {
    id: row.id,
    number: reportNumber(row.number),
    employeeId: row.employeeId,
    employee: {
      id: row.employee.id,
      employeeCode: row.employee.employeeCode,
      firstName: row.employee.firstName,
      lastName: row.employee.lastName
    },
    periodStart: formatWorkDateKey(row.periodStart),
    periodEnd: formatWorkDateKey(row.periodEnd),
    remarks: row.remarks,
    viewedAt: row.viewedAt,
    createdAt: row.createdAt,
    createdBy: { name: personName(row.createdBy) }
  };
}

/** Validates and clamps the range: `to` never goes past today in the office timezone. */
export function resolveRange(from: string, to: string, timezone: string) {
  const today = todayWorkDateKey(timezone);
  if (from > today) throw new AppError(422, "FUTURE_DATE_NOT_ALLOWED", "The report cannot start in the future");
  if (to < from) throw new AppError(422, "INVALID_DATE_RANGE", "'to' must be on or after 'from'");
  const clampedTo = to > today ? today : to;
  const days = DateTime.fromISO(clampedTo, { zone: "utc" }).diff(DateTime.fromISO(from, { zone: "utc" }), "days").days + 1;
  if (days > MAX_RANGE_DAYS) throw new AppError(422, "DATE_RANGE_TOO_LARGE", `Date range cannot exceed ${MAX_RANGE_DAYS} days`);
  return { from, to: clampedTo };
}

async function loadEmployeeForReport(organizationId: string, employeeId: string, scope: OfficeScope) {
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    include: {
      user: { select: { id: true, email: true } },
      organization: { select: { name: true } },
      office: { select: { name: true, timezone: true } },
      department: { select: { name: true } },
      supervisor: { select: { firstName: true, lastName: true } },
      schedule: { include: { days: { orderBy: { weekday: "asc" } } } }
    }
  });
  if (!employee) throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertSameOrganization(employee.organizationId, organizationId, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertOfficeInScope(scope, employee.officeId, "You do not manage this employee's office");
  return employee;
}

async function annualBalance(employeeId: string): Promise<RawAnnualBalance | null> {
  try {
    const b = await annualLeaveService.balanceForEmployee(employeeId);
    return {
      hireDate: b.hireDate,
      completedYears: b.completedYears,
      currentYearGrant: b.currentYearGrant,
      carriedIn: b.carriedIn,
      entitledTotal: b.entitledTotal,
      used: b.used,
      pending: b.pending,
      expired: b.expired,
      available: b.available,
      nextAnniversary: b.nextAnniversary
    };
  } catch {
    // Balance is informational; never fail the report because accrual could not run.
    return null;
  }
}

async function requireAdminReport(organizationId: string, id: string, scope: OfficeScope) {
  const row = await prisma.employeeReport.findUnique({ where: { id }, select: { ...summarySelect, snapshot: true } });
  if (!row) throw new AppError(404, "EMPLOYEE_REPORT_NOT_FOUND", "Report not found");
  assertSameOrganization(row.organizationId, organizationId, "EMPLOYEE_REPORT_NOT_FOUND", "Report not found");
  assertOfficeInScope(scope, row.employee.officeId, "You do not manage this employee's office");
  return row;
}

async function requireOwnEmployee(userId: string) {
  const employee = await prisma.employee.findUnique({ where: { userId }, select: { id: true } });
  if (!employee) throw new AppError(403, "EMPLOYEE_REQUIRED", "An employee profile is required");
  return employee;
}

type ReportEmployee = Awaited<ReturnType<typeof loadEmployeeForReport>>;

/** Gathers the period's rows and builds the snapshot. Read-only apart from annual-leave accrual sync. */
async function composeSnapshot(
  employee: ReportEmployee,
  range: { from: string; to: string },
  remarks: string | null
) {
  const employeeId = employee.id;
  const periodStart = workDateFromKey(range.from);
  const endExclusive = DateTime.fromISO(range.to, { zone: "utc" }).plus({ days: 1 }).toJSDate();
  const yearStart = workDateFromKey(`${range.to.slice(0, 4)}-01-01`);
  const leaveWindowStart = yearStart < periodStart ? yearStart : periodStart;

  const [timesheets, leaveRequests, correctionRequests, holidayMap, annual] = await Promise.all([
    prisma.timesheet.findMany({
      where: { employeeId, workDate: { gte: periodStart, lt: endExclusive } },
      include: {
        lateReason: { select: { reasonType: true, reasonDescription: true } },
        worksheet: { select: { status: true, workDescription: true } },
        corrections: { select: { createdAt: true, reason: true }, orderBy: { createdAt: "asc" } }
      },
      orderBy: { workDate: "asc" }
    }),
    prisma.leaveRequest.findMany({
      where: { employeeId, status: { not: "CANCELLED" }, startDate: { lt: endExclusive }, endDate: { gte: leaveWindowStart } },
      include: {
        leaveType: { select: { name: true, code: true, tracksBalance: true } },
        days: { select: { date: true, session: true, dayFraction: true }, orderBy: { date: "asc" } },
        decisions: { select: { decisionReason: true }, orderBy: { decidedAt: "desc" }, take: 1 }
      },
      orderBy: { startDate: "asc" }
    }),
    prisma.attendanceCorrectnessRequest.findMany({
      where: { employeeId, workDate: { gte: periodStart, lt: endExclusive }, status: { not: "CANCELLED" } },
      orderBy: { workDate: "asc" }
    }),
    holidayLookup.employeeHolidayDates([employeeId], periodStart, endExclusive),
    annualBalance(employeeId)
  ]);

  const snapshot = buildEmployeeReportSnapshot({
    generatedAt: new Date(),
    from: range.from,
    to: range.to,
    organizationName: employee.organization.name,
    remarks,
    employee: {
      employeeCode: employee.employeeCode,
      firstName: employee.firstName,
      middleName: employee.middleName,
      lastName: employee.lastName,
      email: employee.user.email,
      phone: employee.phone,
      jobTitle: employee.jobTitle,
      status: employee.status,
      employmentStartDate: formatWorkDateKey(employee.employmentStartDate),
      department: employee.department?.name ?? null,
      office: employee.office?.name ?? null,
      officeTimezone: employee.office?.timezone ?? null,
      supervisor: employee.supervisor ? `${employee.supervisor.firstName} ${employee.supervisor.lastName}` : null,
      schedule: employee.schedule
        ? {
            name: employee.schedule.name,
            checkInTime: employee.schedule.checkInTime,
            checkOutTime: employee.schedule.checkOutTime,
            lateGraceMinutes: employee.schedule.lateGraceMinutes,
            workingDays: employee.schedule.workingDays,
            days: employee.schedule.days.map((d) => ({ weekday: d.weekday, checkInTime: d.checkInTime, checkOutTime: d.checkOutTime }))
          }
        : null
    },
    timesheets: timesheets.map((t) => ({
      workDate: formatWorkDateKey(t.workDate),
      actualCheckIn: t.actualCheckIn,
      actualCheckOut: t.actualCheckOut,
      scheduledCheckIn: t.scheduledCheckIn,
      scheduledCheckOut: t.scheduledCheckOut,
      checkOutSource: t.checkOutSource,
      workedMinutes: t.workedMinutes,
      lateMinutes: t.lateMinutes,
      earlyCheckoutMinutes: t.earlyCheckoutMinutes,
      overtimeMinutes: t.overtimeMinutes,
      isLate: t.isLate,
      isOpen: t.isOpen,
      isMissingCheckout: t.isMissingCheckout,
      timezone: t.timezone,
      lateReason: t.lateReason,
      worksheetStatus: t.worksheet?.status ?? null,
      worksheetDescription: t.worksheet?.workDescription ?? null,
      corrections: t.corrections
    })),
    leaveRequests: leaveRequests.map((r) => ({
      type: r.leaveType.name,
      code: r.leaveType.code,
      tracksBalance: r.leaveType.tracksBalance,
      startDate: formatWorkDateKey(r.startDate),
      endDate: formatWorkDateKey(r.endDate),
      numberOfDays: Number(r.numberOfDays),
      reason: r.reason,
      status: r.status,
      decisionReason: r.decisions[0]?.decisionReason ?? null,
      days: r.days.map((d) => ({ date: formatWorkDateKey(d.date), session: d.session, dayFraction: Number(d.dayFraction) }))
    })),
    correctionRequests: correctionRequests.map((c) => ({
      workDate: formatWorkDateKey(c.workDate),
      session: c.session,
      status: c.status,
      employeeNote: c.employeeNote,
      adminNote: c.adminNote
    })),
    holidayDates: holidayMap.get(employeeId) ?? [],
    annual
  });
  return snapshot;
}

export const employeeReportService = {
  /**
   * Draft for the admin only: same snapshot as a sent report, but nothing is stored and the
   * employee is not notified. Includes the requesting admin's private notes.
   */
  async preview(organizationId: string, employeeId: string, input: CreateReportInput, actorUserId: string, scope: OfficeScope) {
    const employee = await loadEmployeeForReport(organizationId, employeeId, scope);
    const timezone = employee.office?.timezone ?? employee.schedule?.timezone ?? DEFAULT_TIMEZONE;
    const range = resolveRange(input.from, input.to, timezone);
    const remarks = input.remarks?.trim() || null;
    const [snapshot, notes, actor] = await Promise.all([
      composeSnapshot(employee, range, remarks),
      employeeNoteService.listForAuthorInRange(employeeId, actorUserId, range.from, range.to),
      prisma.user.findUnique({ where: { id: actorUserId }, select: { email: true, employee: { select: { firstName: true, lastName: true } } } })
    ]);
    return {
      id: "draft",
      number: "DRAFT",
      draft: true,
      employeeId,
      employee: { id: employee.id, employeeCode: employee.employeeCode, firstName: employee.firstName, lastName: employee.lastName },
      periodStart: range.from,
      periodEnd: range.to,
      remarks,
      viewedAt: null,
      createdAt: new Date(),
      createdBy: { name: actor ? personName(actor) : "Administrator" },
      snapshot,
      privateNotes: notes.map((n) => ({ id: n.id, noteDate: n.noteDate, title: n.title, description: n.description }))
    };
  },

  async create(organizationId: string, employeeId: string, input: CreateReportInput, audit: AuditContext, scope: OfficeScope) {
    const employee = await loadEmployeeForReport(organizationId, employeeId, scope);
    const timezone = employee.office?.timezone ?? employee.schedule?.timezone ?? DEFAULT_TIMEZONE;
    const range = resolveRange(input.from, input.to, timezone);
    const periodStart = workDateFromKey(range.from);
    const periodEnd = workDateFromKey(range.to);
    const remarks = input.remarks?.trim() || null;

    const recent = await prisma.employeeReport.findFirst({
      where: {
        employeeId,
        createdByUserId: audit.actorUserId,
        periodStart,
        periodEnd,
        createdAt: { gte: new Date(Date.now() - DEDUPE_WINDOW_MS) }
      },
      orderBy: { createdAt: "desc" },
      select: summarySelect
    });
    if (recent) return { ...mapSummary(recent), deduplicated: true };

    const snapshot = await composeSnapshot(employee, range, remarks);

    const { report, notification } = await prisma.$transaction(async (tx) => {
      const report = await tx.employeeReport.create({
        data: {
          organizationId,
          employeeId,
          createdByUserId: audit.actorUserId,
          periodStart,
          periodEnd,
          remarks,
          snapshot: auditJson(snapshot)
        },
        select: summarySelect
      });
      const notification = await tx.notification.create({
        data: {
          userId: employee.userId,
          type: "EMPLOYEE_REPORT_ISSUED",
          title: "New report received",
          message: `Your report for ${range.from} – ${range.to} is ready to view and download.`,
          relatedEntityType: "EmployeeReport",
          relatedEntityId: report.id
        }
      });
      await tx.auditLog.create({
        data: {
          actorUserId: audit.actorUserId,
          action: "EMPLOYEE_REPORT_CREATED",
          entityType: "EmployeeReport",
          entityId: report.id,
          newValues: { employeeId, from: range.from, to: range.to, hasRemarks: !!remarks },
          ipAddress: audit.ipAddress,
          userAgent: audit.userAgent
        }
      });
      return { report, notification };
    });

    await deliverNotification(notification);
    emitToUser(employee.userId, "report.created", { id: report.id });
    return { ...mapSummary(report), deduplicated: false };
  },

  /** Creates one report per employee; failures are reported per employee and never abort the batch. */
  async createMany(organizationId: string, employeeIds: string[], input: CreateReportInput, audit: AuditContext, scope: OfficeScope) {
    const results = [];
    for (const employeeId of [...new Set(employeeIds)]) {
      try {
        const report = await this.create(organizationId, employeeId, input, audit, scope);
        results.push({ employeeId, ok: true as const, report });
      } catch (e) {
        const err = e instanceof AppError ? e : null;
        results.push({
          employeeId,
          ok: false as const,
          error: { code: err?.code ?? "REPORT_FAILED", message: err?.message ?? "Could not create the report" }
        });
      }
    }
    return results;
  },

  async list(organizationId: string, input: { employeeId?: string; page: number; pageSize: number }, scope: OfficeScope) {
    const where = {
      organizationId,
      ...(input.employeeId ? { employeeId: input.employeeId } : {}),
      employee: employeeOfficeFilter(scope)
    };
    const [items, total] = await prisma.$transaction([
      prisma.employeeReport.findMany({ where, orderBy: { createdAt: "desc" }, select: summarySelect, ...pagination(input) }),
      prisma.employeeReport.count({ where })
    ]);
    return { items: items.map(mapSummary), meta: pageMeta(input.page, input.pageSize, total) };
  },

  /** Admin copy: snapshot plus the requesting admin's own private notes for the period (never stored). */
  async getForAdmin(organizationId: string, id: string, actorUserId: string, scope: OfficeScope) {
    const row = await requireAdminReport(organizationId, id, scope);
    const summary = mapSummary(row);
    const privateNotes = await employeeNoteService.listForAuthorInRange(row.employeeId, actorUserId, summary.periodStart, summary.periodEnd);
    return {
      ...summary,
      snapshot: row.snapshot,
      privateNotes: privateNotes.map((n) => ({ id: n.id, noteDate: n.noteDate, title: n.title, description: n.description }))
    };
  },

  async remove(organizationId: string, id: string, audit: AuditContext, scope: OfficeScope) {
    const row = await requireAdminReport(organizationId, id, scope);
    await prisma.$transaction([
      prisma.employeeReport.delete({ where: { id } }),
      prisma.auditLog.create({
        data: {
          actorUserId: audit.actorUserId,
          action: "EMPLOYEE_REPORT_DELETED",
          entityType: "EmployeeReport",
          entityId: id,
          oldValues: { employeeId: row.employeeId, from: formatWorkDateKey(row.periodStart), to: formatWorkDateKey(row.periodEnd) },
          ipAddress: audit.ipAddress,
          userAgent: audit.userAgent
        }
      })
    ]);
    emitToUser(row.employee.userId, "report.deleted", { id });
    return { id, deleted: true };
  },

  async listMine(userId: string, input: { page: number; pageSize: number }) {
    const employee = await requireOwnEmployee(userId);
    const where = { employeeId: employee.id };
    const [items, total, unviewed] = await prisma.$transaction([
      prisma.employeeReport.findMany({ where, orderBy: { createdAt: "desc" }, select: summarySelect, ...pagination(input) }),
      prisma.employeeReport.count({ where }),
      prisma.employeeReport.count({ where: { ...where, viewedAt: null } })
    ]);
    return { items: items.map(mapSummary), meta: pageMeta(input.page, input.pageSize, total), unviewedCount: unviewed };
  },

  /** Employee copy: never includes private notes. First open stamps `viewedAt`. */
  async getMine(userId: string, id: string) {
    const employee = await requireOwnEmployee(userId);
    const row = await prisma.employeeReport.findFirst({ where: { id, employeeId: employee.id }, select: { ...summarySelect, snapshot: true } });
    if (!row) throw new AppError(404, "EMPLOYEE_REPORT_NOT_FOUND", "Report not found");
    let viewedAt = row.viewedAt;
    if (!viewedAt) {
      viewedAt = new Date();
      await prisma.employeeReport.update({ where: { id }, data: { viewedAt } });
    }
    return { ...mapSummary({ ...row, viewedAt }), snapshot: row.snapshot };
  }
};
