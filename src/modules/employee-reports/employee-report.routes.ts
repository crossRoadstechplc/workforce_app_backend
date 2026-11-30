import { Router } from "express";
import {
  authenticate,
  requireAnyPermission,
  requireNormalSession,
  requireOrgContext,
  requireTenantAdmin
} from "../../middleware/authenticate.js";
import { validate } from "../../shared/validate.js";
import {
  bulkCreateReports,
  createReport,
  deleteReport,
  getMyReport,
  getReport,
  listMyReports,
  listReports,
  previewReport
} from "./employee-report.controller.js";
import {
  bulkCreateReportSchema,
  createReportSchema,
  listReportSchema,
  myReportListSchema,
  reportIdSchema
} from "./employee-report.schemas.js";

/**
 * Permissions travel in the JWT, so sessions issued before the employee_report.* codes existed
 * fall back to report.view (admins) / notification.view (employees) until the next login.
 */
const canManage = requireAnyPermission("employee_report.manage", "report.view");
const canViewOwn = requireAnyPermission("employee_report.view_own", "notification.view");

export const adminEmployeeReportRouter = Router();
adminEmployeeReportRouter.use(authenticate, requireNormalSession, requireOrgContext, requireTenantAdmin, canManage);
adminEmployeeReportRouter.get("/", validate(listReportSchema), listReports);
adminEmployeeReportRouter.post("/", validate(createReportSchema), createReport);
adminEmployeeReportRouter.post("/preview", validate(createReportSchema), previewReport);
adminEmployeeReportRouter.post("/bulk", validate(bulkCreateReportSchema), bulkCreateReports);
adminEmployeeReportRouter.get("/:id", validate(reportIdSchema), getReport);
adminEmployeeReportRouter.delete("/:id", validate(reportIdSchema), deleteReport);

export const employeeReportRouter = Router();
employeeReportRouter.use(authenticate, requireNormalSession, canViewOwn);
employeeReportRouter.get("/", validate(myReportListSchema), listMyReports);
employeeReportRouter.get("/:id", validate(reportIdSchema), getMyReport);
