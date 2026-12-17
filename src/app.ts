import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { pinoHttp } from "pino-http";
import { logger } from "./config/logger.js";
import { requestId } from "./middleware/request-id.js";
import { errorHandler } from "./middleware/error-handler.js";
import { authRouter } from "./modules/auth/auth.routes.js";
import { employeeAdminRouter, employeeRouter } from "./modules/employees/employee.routes.js";
import { adminCompanyAssetRouter, companyAssetRouter } from "./modules/company-assets/company-asset.routes.js";
import { adminWeeklyTaskRouter, weeklyTaskRouter } from "./modules/weekly-tasks/weekly-task.routes.js";
import { adminEmployeeReportRouter, employeeReportRouter } from "./modules/employee-reports/employee-report.routes.js";
import { officeAdminRouter } from "./modules/offices/office.routes.js";
import { scheduleAdminRouter } from "./modules/schedules/schedule.routes.js";
import { departmentAdminRouter } from "./modules/departments/department.routes.js";
import { attendanceRouter } from "./modules/attendance/attendance.routes.js";
import {
  adminAttendanceCorrectnessRouter,
  attendanceCorrectnessRouter
} from "./modules/attendance-correctness/attendance-correctness.routes.js";
import {
  timesheetHistoryRouter,
  worksheetHistoryRouter,
  adminTimesheetRouter,
  adminWorksheetRouter,
  adminAttendanceRosterRouter,
  adminLeaveRosterRouter
} from "./modules/history/history.routes.js";
import { leaveRouter, adminLeaveRouter } from "./modules/leave/leave.routes.js";
import { holidayRouter, adminHolidayRouter } from "./modules/holidays/holiday.routes.js";
import { evaluationRouter, adminEvaluationRouter } from "./modules/performance/performance.routes.js";
import { meetingRouter, adminMeetingRouter } from "./modules/meetings/meeting.routes.js";
import { displayRouter, adminDisplayRouter } from "./modules/display/display.routes.js";
import { notificationRouter } from "./modules/notifications/notification.routes.js";
import { adminDashboardRouter, adminReportRouter } from "./modules/reports/report.routes.js";
import { platformRouter } from "./modules/platform/platform.routes.js";
import { officeAdminsRouter } from "./modules/office-admins/office-admin.routes.js";
import { tenantContextRouter } from "./modules/context/tenant-context.routes.js";
import { adminInviteRouter, publicInviteRouter } from "./modules/invites/invite.routes.js";
import { chatRouter } from "./modules/chat/chat.routes.js";
import { vaultRouter } from "./modules/vault/vault.routes.js";
import { taskTrackerRouter } from "./modules/task-tracker/routes.js";
import { adminTaskTrackerRouter } from "./modules/task-tracker/admin.routes.js";
import { appVersionRouter } from "./modules/app-version/app-version.routes.js";
import { integrationMeetingRouter } from "./modules/integrations/meetings-api.routes.js";
import { adminIntegrationRouter } from "./modules/integrations/integration.admin.routes.js";

export const app = express();
app.disable("x-powered-by");
// nginx / load balancer sets X-Forwarded-For. Required by express-rate-limit in production.
app.set("trust proxy", 1);
app.use(requestId);
app.use(pinoHttp({ logger }));
app.use(cors({ origin: true, credentials: true }));
app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.method === "OPTIONS"
}));
app.get("/api/v1/health", (_req, res) => res.json({ status: "ok", timestamp: new Date().toISOString() }));
app.use("/api/v1/app", appVersionRouter);
app.use("/api/v1/auth", authRouter);
app.use("/api/v1/invites", publicInviteRouter);
app.use("/api/v1/admin/invites", adminInviteRouter);
app.use("/api/v1/platform", platformRouter);
app.use("/api/v1/admin/office-admins", officeAdminsRouter);
app.use("/api/v1/admin/context", tenantContextRouter);
app.use("/api/v1/employees", employeeRouter);
app.use("/api/v1/company-assets", companyAssetRouter);
app.use("/api/v1/admin/employees", employeeAdminRouter);
app.use("/api/v1/admin/company-assets", adminCompanyAssetRouter);
app.use("/api/v1/employee-reports", employeeReportRouter);
app.use("/api/v1/admin/employee-reports", adminEmployeeReportRouter);
app.use("/api/v1/admin/offices", officeAdminRouter);
app.use("/api/v1/admin/schedules", scheduleAdminRouter);
app.use("/api/v1/admin/departments", departmentAdminRouter);
app.use("/api/v1/attendance", attendanceRouter);
app.use("/api/v1/attendance/correctness-requests", attendanceCorrectnessRouter);
app.use("/api/v1/timesheets", timesheetHistoryRouter);
app.use("/api/v1/worksheets", worksheetHistoryRouter);
app.use("/api/v1/leave-requests", leaveRouter);
app.use("/api/v1/holidays", holidayRouter);
app.use("/api/v1/evaluations", evaluationRouter);
app.use("/api/v1/meetings", meetingRouter);
app.use("/api/v1/display", displayRouter);
app.use("/api/v1/notifications", notificationRouter);
app.use("/api/v1/chat", chatRouter);
app.use("/api/v1/task-tracker", taskTrackerRouter);
app.use("/api/v1/admin/task-tracker", adminTaskTrackerRouter);
app.use("/api/v1/weekly-tasks", weeklyTaskRouter);
app.use("/api/v1/admin/weekly-tasks", adminWeeklyTaskRouter);
app.use("/api/v1/admin/timesheets", adminTimesheetRouter);
app.use("/api/v1/admin/attendance", adminAttendanceRosterRouter);
app.use("/api/v1/admin/attendance/correctness-requests", adminAttendanceCorrectnessRouter);
app.use("/api/v1/admin/worksheets", adminWorksheetRouter);
app.use("/api/v1/admin/leave", adminLeaveRosterRouter);
app.use("/api/v1/admin/leave-requests", adminLeaveRouter);
app.use("/api/v1/admin/holidays", adminHolidayRouter);
app.use("/api/v1/admin/evaluations", adminEvaluationRouter);
app.use("/api/v1/admin/meetings", adminMeetingRouter);
app.use("/api/v1/admin/displays", adminDisplayRouter);
app.use("/api/v1/admin/dashboard", adminDashboardRouter);
app.use("/api/v1/admin/reports", adminReportRouter);
app.use("/api/v1/admin/vault", vaultRouter);
app.use("/api/v1/admin/integrations", adminIntegrationRouter);
// External server-to-server API (X-API-Key), e.g. another company app booking rooms for employees.
app.use("/api/v1/integrations/meetings", integrationMeetingRouter);
app.use((_req, res) => res.status(404).json({ error: { code: "NOT_FOUND", message: "Route not found" } }));
app.use(errorHandler);
