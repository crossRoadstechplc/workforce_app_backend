import { z } from "zod";

const page = { page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(100).default(20) };

const leaveDaySession = z.enum(["FULL", "MORNING", "AFTERNOON"]);

const leaveDayInput = z.object({
  date: z.coerce.date(),
  session: leaveDaySession.default("FULL")
});

const leaveRequestBody = z.object({
  leaveTypeId: z.string().uuid(),
  startDate: z.coerce.date(),
  endDate: z.coerce.date(),
  reason: z.string().trim().min(5).max(2000),
  days: z.array(leaveDayInput).max(366).optional()
});

export const createLeaveSchema = z.object({ body: leaveRequestBody });
export const updateLeaveSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: leaveRequestBody });

export const listMyLeaveSchema = z.object({ query: z.object({ ...page, status: z.enum(["PENDING","APPROVED","REJECTED","CANCELLED"]).optional() }) });
export const leaveIdSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
export const adminLeaveListSchema = z.object({
  query: z.object({
    ...page,
    // Cancelled requests are hidden from admins.
    status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
    employeeId: z.string().uuid().optional(),
    officeId: z.string().uuid().optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional()
  })
});
export const approveLeaveSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason: z.string().trim().max(1000).optional() }) });
export const rejectLeaveSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason: z.string().trim().min(5).max(1000) }) });
export const cancelLeaveSchema = z.object({ params: z.object({ id: z.string().uuid() }), body: z.object({ reason: z.string().trim().min(3).max(1000).optional() }).default({}) });
export const adjustLeaveBalanceSchema = z.object({
  params: z.object({ employeeId: z.string().uuid() }),
  body: z.object({
    days: z.coerce.number().refine((n) => Number.isFinite(n) && n !== 0 && Math.abs(n) <= 366, {
      message: "Adjustment must be a non-zero number of days"
    }),
    note: z.string().trim().min(3).max(1000)
  })
});
export const employeeLeaveBalanceSchema = z.object({ params: z.object({ employeeId: z.string().uuid() }) });
