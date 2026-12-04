import { DateTime } from "luxon";
import type { Prisma } from "../../generated/prisma/client.js";
import { prisma } from "../../database/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { auditJson, type AuditContext } from "../../shared/audit.js";
import { deliverNotification } from "../notifications/notification.service.js";
import { emitToOfficeDisplay, emitToOrgAdmins, emitToUser } from "../../realtime/socket.server.js";
import { assertSameOrganization } from "../../shared/tenancy.js";
import { assertOfficeInScope, employeeOfficeFilter, type OfficeScope } from "../../shared/office-scope.js";
import {
  applyLeaveSessions,
  leaveSessionsConflict,
  sumLeaveDayFractions,
  utcDateKey,
  workingLeaveDays,
  type LeaveDaySession
} from "../../shared/schedule-day-fraction.js";
import { annualLeaveService } from "./annual-leave.service.js";

const leaveDaysInclude = { orderBy: { date: "asc" as const } };

async function employeeContext(userId: string) {
  const e = await prisma.employee.findUnique({
    where: { userId },
    include: { user: true, office: true, schedule: { include: { days: true } } }
  });
  if (!e || e.status !== "ACTIVE" || e.user.status !== "ACTIVE") throw new AppError(403, "EMPLOYEE_INACTIVE", "Active employee account required");
  if (!e.schedule) throw new AppError(400, "SCHEDULE_NOT_ASSIGNED", "A work schedule is required");
  return e;
}
function dateBounds(start: Date, end: Date) {
  const s = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()));
  const e = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  return { s, e };
}

/** Past leave is allowed for missing days; block only if attendance already exists in range. */
async function assertNoAttendanceInRange(employeeId: string, start: Date, end: Date) {
  const attendance = await prisma.timesheet.findFirst({
    where: { employeeId, workDate: { gte: start, lte: end } },
    select: { id: true, workDate: true }
  });
  if (attendance) {
    throw new AppError(409, "LEAVE_ATTENDANCE_CONFLICT", "Attendance already exists within the requested leave dates", {
      workDate: attendance.workDate
    });
  }
}

async function assertNoLeaveSessionOverlap(
  employeeId: string,
  plannedDays: Array<{ date: Date; session: LeaveDaySession }>,
  excludeLeaveRequestId?: string
) {
  if (!plannedDays.length) return;
  const start = plannedDays[0]!.date;
  const end = plannedDays[plannedDays.length - 1]!.date;
  const existing = await prisma.leaveRequest.findMany({
    where: {
      employeeId,
      ...(excludeLeaveRequestId ? { id: { not: excludeLeaveRequestId } } : {}),
      status: { in: ["PENDING", "APPROVED"] },
      startDate: { lte: end },
      endDate: { gte: start }
    },
    include: { days: true }
  });
  if (!existing.length) return;

  const occupied = new Map<string, LeaveDaySession[]>();
  for (const req of existing) {
    if (req.days.length) {
      for (const day of req.days) {
        const key = utcDateKey(day.date);
        const list = occupied.get(key) ?? [];
        list.push(day.session);
        occupied.set(key, list);
      }
      continue;
    }
    // Legacy requests without day rows occupy the full calendar range as FULL.
    let cur = DateTime.fromJSDate(req.startDate, { zone: "utc" }).startOf("day");
    const stop = DateTime.fromJSDate(req.endDate, { zone: "utc" }).startOf("day");
    while (cur <= stop) {
      const key = cur.toISODate()!;
      const list = occupied.get(key) ?? [];
      list.push("FULL");
      occupied.set(key, list);
      cur = cur.plus({ days: 1 });
    }
  }

  for (const day of plannedDays) {
    const key = utcDateKey(day.date);
    const sessions = occupied.get(key);
    if (!sessions?.length) continue;
    if (sessions.some((session) => leaveSessionsConflict(session, day.session))) {
      throw new AppError(409, "OVERLAPPING_LEAVE", "Leave overlaps an existing pending or approved request", {
        date: key,
        session: day.session
      });
    }
  }
}
async function orgAdminUserIds(organizationId: string) {
  const users = await prisma.user.findMany({
    where: {
      status: "ACTIVE",
      adminOrganizations: { some: { organizationId } }
    },
    select: { id: true }
  });
  return users.map((x) => x.id);
}

type LeaveRequestInput = {
  leaveTypeId: string;
  startDate: Date;
  endDate: Date;
  reason: string;
  days?: Array<{ date: Date; session: LeaveDaySession }>;
};

/** Validates a leave request payload and computes its working days (shared by create and update). */
async function planLeave(
  e: Awaited<ReturnType<typeof employeeContext>>,
  input: LeaveRequestInput,
  excludeLeaveRequestId?: string
) {
  const type = await prisma.leaveType.findUnique({ where: { id: input.leaveTypeId } });
  if (!type?.isActive || type.organizationId !== e.organizationId) {
    throw new AppError(400, "INVALID_LEAVE_TYPE", "Leave type does not exist or is inactive");
  }
  const zone = e.office?.timezone ?? e.schedule!.timezone;
  const { s, e: ed } = dateBounds(input.startDate, input.endDate);
  if (ed < s) throw new AppError(422, "INVALID_LEAVE_RANGE", "End date cannot be before start date");
  const plannedDays = applyLeaveSessions(workingLeaveDays(s, ed, zone, e.schedule!), input.days);
  const numberOfDays = sumLeaveDayFractions(plannedDays);
  if (numberOfDays <= 0) throw new AppError(422, "NO_WORKING_DAYS", "Selected leave range contains no scheduled working days");
  await assertNoAttendanceInRange(e.id, s, ed);
  await assertNoLeaveSessionOverlap(e.id, plannedDays, excludeLeaveRequestId);
  return { type, s, ed, plannedDays, numberOfDays };
}

/** Marks admins' unread notifications about a leave request as read (e.g. after it is edited or cancelled). */
function markLeaveNotificationsRead(tx: Prisma.TransactionClient, leaveRequestId: string) {
  return tx.notification.updateMany({
    where: { relatedEntityType: "LeaveRequest", relatedEntityId: leaveRequestId, isRead: false },
    data: { isRead: true, readAt: new Date() }
  });
}

export const leaveService = {
  async types(organizationId: string) {
    return prisma.leaveType.findMany({ where: { organizationId, isActive: true }, orderBy: { name: "asc" } });
  },
  async create(userId: string, input: LeaveRequestInput) {
    const e = await employeeContext(userId);
    const { type, s, ed, plannedDays, numberOfDays } = await planLeave(e, input);
    const admins = await orgAdminUserIds(e.organizationId);
    const result = await prisma.$transaction(async (tx) => {
      const request = await tx.leaveRequest.create({
        data: {
          employeeId: e.id,
          leaveTypeId: input.leaveTypeId,
          startDate: s,
          endDate: ed,
          numberOfDays,
          reason: input.reason,
          days: {
            create: plannedDays.map((day) => ({
              date: day.date,
              session: day.session,
              dayFraction: day.dayFraction
            }))
          }
        },
        include: { leaveType: true, days: leaveDaysInclude }
      });
      if (type.tracksBalance) {
        await annualLeaveService.reserve(tx, { employeeId: e.id, leaveRequestId: request.id, days: numberOfDays });
      }
      const notifications = await Promise.all(
        admins.map((adminId) =>
          tx.notification.create({
            data: {
              userId: adminId,
              type: "LEAVE_SUBMITTED",
              title: "New leave request",
              message: `${e.firstName} ${e.lastName} submitted a leave request.`,
              relatedEntityType: "LeaveRequest",
              relatedEntityId: request.id
            }
          })
        )
      );
      return { request, notifications };
    });
    for (const n of result.notifications) await deliverNotification(n);
    emitToOrgAdmins(e.organizationId, "leave.requested", {
      leaveRequestId: result.request.id,
      employeeId: e.id,
      status: result.request.status
    });
    emitToOfficeDisplay(e.organizationId, e.officeId, "display.people_changed", { employeeId: e.id });
    return result.request;
  },
  async myList(userId: string, input: any) {
    const e = await employeeContext(userId);
    const where = { employeeId: e.id, ...(input.status ? { status: input.status } : {}) };
    const skip = (input.page - 1) * input.pageSize;
    const [items, total] = await prisma.$transaction([
      prisma.leaveRequest.findMany({
        where,
        include: { leaveType: true, days: leaveDaysInclude, decisions: { orderBy: { decidedAt: "desc" } } },
        orderBy: { requestedAt: "desc" },
        skip,
        take: input.pageSize
      }),
      prisma.leaveRequest.count({ where })
    ]);
    return { items, meta: { page: input.page, pageSize: input.pageSize, total, totalPages: Math.ceil(total / input.pageSize) } };
  },
  async myGet(userId: string, id: string) {
    const e = await employeeContext(userId);
    const item = await prisma.leaveRequest.findFirst({
      where: { id, employeeId: e.id },
      include: { leaveType: true, days: leaveDaysInclude, decisions: { orderBy: { decidedAt: "desc" } } }
    });
    if (!item) throw new AppError(404, "LEAVE_NOT_FOUND", "Leave request not found");
    return item;
  },
  async summary(userId: string) {
    const e = await employeeContext(userId);
    const grouped = await prisma.leaveRequest.groupBy({
      by: ["status"],
      where: { employeeId: e.id },
      _count: { _all: true },
      _sum: { numberOfDays: true }
    });
    const result = {
      totalRequests: 0,
      pendingRequests: 0,
      approvedRequests: 0,
      rejectedRequests: 0,
      cancelledRequests: 0,
      approvedDays: 0,
      rejectedDays: 0
    };
    for (const g of grouped) {
      const c = g._count._all;
      result.totalRequests += c;
      if (g.status === "PENDING") result.pendingRequests = c;
      if (g.status === "APPROVED") {
        result.approvedRequests = c;
        result.approvedDays = Number(g._sum.numberOfDays ?? 0);
      }
      if (g.status === "REJECTED") {
        result.rejectedRequests = c;
        result.rejectedDays = Number(g._sum.numberOfDays ?? 0);
      }
      if (g.status === "CANCELLED") result.cancelledRequests = c;
    }
    const annualLeave = await annualLeaveService.balanceForEmployee(e.id);
    return { ...result, annualLeave };
  },
  async update(userId: string, id: string, input: LeaveRequestInput) {
    const current = await this.myGet(userId, id);
    if (current.status !== "PENDING") throw new AppError(409, "LEAVE_NOT_EDITABLE", "Only pending leave can be edited");
    const e = await employeeContext(userId);
    const { type, s, ed, plannedDays, numberOfDays } = await planLeave(e, input, id);
    const admins = await orgAdminUserIds(e.organizationId);
    const result = await prisma.$transaction(async (tx) => {
      // Re-check inside the transaction so a concurrent approve/reject/cancel is not overwritten.
      const locked = await tx.leaveRequest.updateMany({ where: { id, status: "PENDING" }, data: { updatedAt: new Date() } });
      if (locked.count !== 1) throw new AppError(409, "LEAVE_NOT_EDITABLE", "Only pending leave can be edited");
      if (current.leaveType.tracksBalance) {
        await annualLeaveService.release(tx, id, "pending");
      }
      await tx.leaveRequestDay.deleteMany({ where: { leaveRequestId: id } });
      const request = await tx.leaveRequest.update({
        where: { id },
        data: {
          leaveTypeId: input.leaveTypeId,
          startDate: s,
          endDate: ed,
          numberOfDays,
          reason: input.reason,
          days: {
            create: plannedDays.map((day) => ({
              date: day.date,
              session: day.session,
              dayFraction: day.dayFraction
            }))
          }
        },
        include: { leaveType: true, days: leaveDaysInclude, decisions: { orderBy: { decidedAt: "desc" } } }
      });
      if (type.tracksBalance) {
        await annualLeaveService.reserve(tx, { employeeId: e.id, leaveRequestId: id, days: numberOfDays });
      }
      await markLeaveNotificationsRead(tx, id);
      const notifications = await Promise.all(
        admins.map((adminId) =>
          tx.notification.create({
            data: {
              userId: adminId,
              type: "LEAVE_SUBMITTED",
              title: "Leave request updated",
              message: `${e.firstName} ${e.lastName} updated a leave request.`,
              relatedEntityType: "LeaveRequest",
              relatedEntityId: id
            }
          })
        )
      );
      return { request, notifications };
    });
    for (const n of result.notifications) await deliverNotification(n);
    emitToOrgAdmins(e.organizationId, "leave.updated", {
      leaveRequestId: id,
      employeeId: e.id,
      status: result.request.status
    });
    emitToOfficeDisplay(e.organizationId, e.officeId, "display.people_changed", { employeeId: e.id });
    return result.request;
  },
  async cancel(userId: string, id: string, reason?: string) {
    const current = await this.myGet(userId, id);
    if (current.status !== "PENDING") throw new AppError(409, "LEAVE_NOT_CANCELLABLE", "Only pending leave can be cancelled by the employee");
    const e = await employeeContext(userId);
    const result = await prisma.$transaction(async (tx) => {
      if (current.leaveType.tracksBalance) {
        await annualLeaveService.release(tx, id, "pending");
      }
      const updated = await tx.leaveRequest.update({ where: { id }, data: { status: "CANCELLED" } });
      // Cancelled requests are hidden from admins, so clear their pending notifications too.
      await markLeaveNotificationsRead(tx, id);
      return updated;
    });
    emitToOrgAdmins(e.organizationId, "leave.cancelled", { leaveRequestId: id, employeeId: current.employeeId });
    emitToOfficeDisplay(e.organizationId, e.officeId, "display.people_changed", { employeeId: e.id });
    return result;
  },
  async adminList(organizationId: string, input: any, scope: OfficeScope) {
    const where = {
      employee: { organizationId, ...employeeOfficeFilter(scope, input.officeId) },
      // Cancelled requests are hidden from admins.
      status: input.status ? input.status : { not: "CANCELLED" as const },
      ...(input.employeeId ? { employeeId: input.employeeId } : {}),
      ...(input.from || input.to
        ? {
            AND: [
              ...(input.from ? [{ endDate: { gte: input.from } }] : []),
              ...(input.to ? [{ startDate: { lte: input.to } }] : [])
            ]
          }
        : {})
    };
    const skip = (input.page - 1) * input.pageSize;
    const countWhere = {
      employee: { organizationId, ...employeeOfficeFilter(scope, input.officeId) },
      status: { not: "CANCELLED" as const }
    };
    const [items, total] = await prisma.$transaction([
      prisma.leaveRequest.findMany({
        where,
        include: {
          leaveType: true,
          days: leaveDaysInclude,
          employee: {
            select: {
              id: true,
              employeeCode: true,
              firstName: true,
              lastName: true,
              department: { select: { name: true } },
              officeId: true,
              office: { select: { id: true, name: true } }
            }
          },
          decisions: { orderBy: { decidedAt: "desc" } }
        },
        orderBy: { requestedAt: "desc" },
        skip,
        take: input.pageSize
      }),
      prisma.leaveRequest.count({ where })
    ]);
    const grouped = await prisma.leaveRequest.groupBy({
      by: ["status"],
      where: countWhere,
      _count: { _all: true },
      orderBy: { status: "asc" }
    });
    const counts = { total: 0, pending: 0, approved: 0, rejected: 0, cancelled: 0 };
    for (const g of grouped) {
      const n = g._count._all;
      counts.total += n;
      if (g.status === "PENDING") counts.pending = n;
      if (g.status === "APPROVED") counts.approved = n;
      if (g.status === "REJECTED") counts.rejected = n;
      if (g.status === "CANCELLED") counts.cancelled = n;
    }
    const balances = await annualLeaveService.balancesForEmployees(items.map((item) => item.employeeId));
    return {
      items: items.map((item) => {
        const annualLeave = balances.get(item.employeeId);
        return {
          ...item,
          annualLeave: annualLeave
            ? {
                available: annualLeave.available,
                entitledTotal: annualLeave.entitledTotal,
                used: annualLeave.used,
                pending: annualLeave.pending,
                carriedIn: annualLeave.carriedIn,
                currentYearGrant: annualLeave.currentYearGrant
              }
            : null
        };
      }),
      meta: { page: input.page, pageSize: input.pageSize, total, totalPages: Math.ceil(total / input.pageSize) },
      counts
    };
  },
  async adminGet(organizationId: string, id: string, scope: OfficeScope) {
    const item = await prisma.leaveRequest.findUnique({
      where: { id },
      include: {
        leaveType: true,
        days: leaveDaysInclude,
        employee: { include: { user: true, schedule: true, office: true } },
        decisions: { include: { admin: { select: { id: true, email: true } } }, orderBy: { decidedAt: "desc" } },
        balanceAllocations: { include: { bucket: { select: { id: true, periodStart: true, periodEnd: true } } } }
      }
    });
    // Cancelled requests are hidden from admins.
    if (!item || item.status === "CANCELLED") throw new AppError(404, "LEAVE_NOT_FOUND", "Leave request not found");
    assertSameOrganization(item.employee.organizationId, organizationId, "LEAVE_NOT_FOUND", "Leave request not found");
    assertOfficeInScope(scope, item.employee.officeId, "You do not manage this office");
    const { balanceAllocations, ...rest } = item;
    const annualLeave = await annualLeaveService.balanceForEmployee(item.employeeId);
    return {
      ...rest,
      annualLeave,
      allocations: annualLeaveService.allocationsForRequest(balanceAllocations)
    };
  },
  async decide(organizationId: string, id: string, decision: "APPROVED" | "REJECTED", reason: string | undefined, audit: AuditContext, scope: OfficeScope) {
    const current = await this.adminGet(organizationId, id, scope);
    if (current.status !== "PENDING") throw new AppError(409, "LEAVE_ALREADY_DECIDED", "Only pending leave can be decided");
    if (decision === "REJECTED" && !reason) throw new AppError(422, "REJECTION_REASON_REQUIRED", "Rejection reason is required");
    if (decision === "APPROVED") {
      await assertNoAttendanceInRange(current.employeeId, current.startDate, current.endDate);
    }
    const result = await prisma.$transaction(async (tx) => {
      if (current.leaveType.tracksBalance) {
        if (decision === "APPROVED") await annualLeaveService.consumeReserved(tx, id);
        else await annualLeaveService.release(tx, id, "pending");
      }
      const updated = await tx.leaveRequest.update({ where: { id }, data: { status: decision } });
      await tx.leaveDecision.create({
        data: { leaveRequestId: id, adminUserId: audit.actorUserId, decision, decisionReason: reason }
      });
      await tx.auditLog.create({
        data: {
          actorUserId: audit.actorUserId,
          action: `LEAVE_${decision}`,
          entityType: "LeaveRequest",
          entityId: id,
          oldValues: auditJson(current),
          newValues: auditJson(updated),
          reason,
          ipAddress: audit.ipAddress,
          userAgent: audit.userAgent
        }
      });
      const n = await tx.notification.create({
        data: {
          userId: current.employee.userId,
          type: decision === "APPROVED" ? "LEAVE_APPROVED" : "LEAVE_REJECTED",
          title: decision === "APPROVED" ? "Leave approved" : "Leave rejected",
          message:
            decision === "APPROVED"
              ? "Your leave request was approved."
              : `Your leave request was rejected${reason ? `: ${reason}` : "."}`,
          relatedEntityType: "LeaveRequest",
          relatedEntityId: id
        }
      });
      return { updated, n };
    });
    await deliverNotification(result.n);
    emitToUser(current.employee.userId, decision === "APPROVED" ? "leave.approved" : "leave.rejected", {
      leaveRequestId: id,
      status: decision,
      reason
    });
    emitToOrgAdmins(organizationId, "leave.decision_updated", { leaveRequestId: id, status: decision });
    emitToOfficeDisplay(organizationId, current.employee.officeId, "display.people_changed", { employeeId: current.employeeId });
    return result.updated;
  },

  async myBalance(userId: string) {
    const e = await employeeContext(userId);
    return annualLeaveService.balanceForEmployee(e.id);
  },

  async adminEmployeeBalance(organizationId: string, employeeId: string, scope: OfficeScope) {
    const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: { id: true, organizationId: true, officeId: true } });
    if (!employee) throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Employee not found");
    assertSameOrganization(employee.organizationId, organizationId, "EMPLOYEE_NOT_FOUND", "Employee not found");
    assertOfficeInScope(scope, employee.officeId, "You do not manage this employee's office");
    return annualLeaveService.balanceForEmployee(employeeId);
  },

  async adminAdjustBalance(organizationId: string, employeeId: string, days: number, note: string, scope: OfficeScope) {
    await this.adminEmployeeBalance(organizationId, employeeId, scope);
    return annualLeaveService.adjust(employeeId, days, note);
  }
};
