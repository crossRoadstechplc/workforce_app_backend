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
  adminEmployeeLogs,
  adminEmployees,
  adminEmployeeTasks,
  adminExport,
  adminOverview,
  adminTeamSheet,
  adminClearReview,
  adminSaveReview,
  bulkCreateMyTasks,
  clearTeamReview,
  getTeamMemberWeek,
  listTeamWeek,
  saveTeamReview,
  createMyTask,
  deleteMyTask,
  listMyCategories,
  listMyLogs,
  listMyTasks,
  restoreMyTask,
  updateMyTask
} from "./weekly-task.controller.js";
import {
  adminEmployeeLogsSchema,
  adminEmployeesQuerySchema,
  adminEmployeeTasksSchema,
  adminExportQuerySchema,
  adminOverviewQuerySchema,
  adminTeamSheetQuerySchema,
  bulkCreateSchema,
  createTaskSchema,
  deleteReviewSchema,
  reviewSchema,
  teamMemberWeekSchema,
  teamWeekQuerySchema,
  myLogsQuerySchema,
  myTasksQuerySchema,
  taskIdSchema,
  updateTaskSchema
} from "./weekly-task.schemas.js";

/**
 * Permissions travel in the JWT, so sessions issued before the weekly_task.* codes existed
 * fall back to the worksheet permissions until the next login.
 */
const canManageOwn = requireAnyPermission("weekly_task.manage_own", "worksheet.create");
const canViewAll = requireAnyPermission("weekly_task.view_all", "worksheet.view_all");

export const weeklyTaskRouter = Router();
weeklyTaskRouter.use(authenticate, requireNormalSession, requireOrgContext, canManageOwn);
weeklyTaskRouter.get("/", validate(myTasksQuerySchema), listMyTasks);
weeklyTaskRouter.get("/categories", listMyCategories);
weeklyTaskRouter.get("/logs", validate(myLogsQuerySchema), listMyLogs);
// Direct supervisor: own direct reports only (enforced in the service via Employee.supervisorId).
weeklyTaskRouter.get("/team", validate(teamWeekQuerySchema), listTeamWeek);
weeklyTaskRouter.get("/team/:employeeId", validate(teamMemberWeekSchema), getTeamMemberWeek);
weeklyTaskRouter.put("/team/:employeeId/review", validate(reviewSchema), saveTeamReview);
weeklyTaskRouter.delete("/team/:employeeId/review", validate(deleteReviewSchema), clearTeamReview);
weeklyTaskRouter.post("/", validate(createTaskSchema), createMyTask);
weeklyTaskRouter.post("/bulk", validate(bulkCreateSchema), bulkCreateMyTasks);
weeklyTaskRouter.patch("/:id", validate(updateTaskSchema), updateMyTask);
weeklyTaskRouter.delete("/:id", validate(taskIdSchema), deleteMyTask);
weeklyTaskRouter.post("/:id/restore", validate(taskIdSchema), restoreMyTask);

export const adminWeeklyTaskRouter = Router();
adminWeeklyTaskRouter.use(authenticate, requireNormalSession, requireOrgContext, requireTenantAdmin, canViewAll);
adminWeeklyTaskRouter.get("/overview", validate(adminOverviewQuerySchema), adminOverview);
adminWeeklyTaskRouter.get("/employees", validate(adminEmployeesQuerySchema), adminEmployees);
adminWeeklyTaskRouter.get("/team-sheet", validate(adminTeamSheetQuerySchema), adminTeamSheet);
adminWeeklyTaskRouter.get("/export", validate(adminExportQuerySchema), adminExport);
adminWeeklyTaskRouter.get("/employees/:employeeId/tasks", validate(adminEmployeeTasksSchema), adminEmployeeTasks);
adminWeeklyTaskRouter.get("/employees/:employeeId/logs", validate(adminEmployeeLogsSchema), adminEmployeeLogs);
adminWeeklyTaskRouter.put("/employees/:employeeId/review", validate(reviewSchema), adminSaveReview);
adminWeeklyTaskRouter.delete("/employees/:employeeId/review", validate(deleteReviewSchema), adminClearReview);
