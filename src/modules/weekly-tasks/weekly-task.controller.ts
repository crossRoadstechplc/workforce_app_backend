import type { RequestHandler } from "express";
import { getOfficeScope } from "../../shared/office-scope.js";
import { requireOrganizationId } from "../../shared/tenancy.js";
import { toCsv } from "../reports/csv.js";
import { weeklyTaskService } from "./weekly-task.service.js";

type Validated = { body?: any; query?: any; params?: any };
const v = (req: unknown) => ((req as { validated?: Validated }).validated ?? {}) as Validated;

const handle =
  (fn: (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]) => Promise<unknown>): RequestHandler =>
  async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (e) {
      next(e);
    }
  };

// ---- Employee --------------------------------------------------------------

export const listMyTasks = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.myWeek(req.auth!.userId, v(req).query) });
});

export const listMyCategories = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.myCategories(req.auth!.userId) });
});

export const createMyTask = handle(async (req, res) => {
  const [task] = await weeklyTaskService.create(req.auth!.userId, [v(req).body]);
  res.status(201).json({ data: task });
});

export const bulkCreateMyTasks = handle(async (req, res) => {
  const items = await weeklyTaskService.create(req.auth!.userId, v(req).body.tasks);
  res.status(201).json({ data: { items } });
});

export const updateMyTask = handle(async (req, res) => {
  const { params, body } = v(req);
  res.json({ data: await weeklyTaskService.update(req.auth!.userId, params.id, body) });
});

export const deleteMyTask = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.remove(req.auth!.userId, v(req).params.id) });
});

export const restoreMyTask = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.restore(req.auth!.userId, v(req).params.id) });
});

export const listMyLogs = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.myLogs(req.auth!.userId, v(req).query) });
});

// ---- Direct supervisor (my team) -------------------------------------------

export const listTeamWeek = handle(async (req, res) => {
  res.json({ data: await weeklyTaskService.teamWeek(req.auth!.userId, v(req).query) });
});

export const getTeamMemberWeek = handle(async (req, res) => {
  const { params, query } = v(req);
  res.json({ data: await weeklyTaskService.teamMemberWeek(req.auth!.userId, params.employeeId, query) });
});

export const saveTeamReview = handle(async (req, res) => {
  const { params, body } = v(req);
  res.json({ data: await weeklyTaskService.teamSaveReview(req.auth!.userId, params.employeeId, body) });
});

export const clearTeamReview = handle(async (req, res) => {
  const { params, query } = v(req);
  res.json({ data: await weeklyTaskService.teamClearReview(req.auth!.userId, params.employeeId, query.weekStart) });
});

// ---- Admin -----------------------------------------------------------------

export const adminSaveReview = handle(async (req, res) => {
  const { params, body } = v(req);
  res.json({
    data: await weeklyTaskService.adminSaveReview(
      requireOrganizationId(req.auth),
      getOfficeScope(req.auth),
      req.auth!.userId,
      params.employeeId,
      body
    )
  });
});

export const adminClearReview = handle(async (req, res) => {
  const { params, query } = v(req);
  res.json({
    data: await weeklyTaskService.adminClearReview(
      requireOrganizationId(req.auth),
      getOfficeScope(req.auth),
      params.employeeId,
      query.weekStart
    )
  });
});

export const adminOverview = handle(async (req, res) => {
  res.json({
    data: await weeklyTaskService.adminOverview(requireOrganizationId(req.auth), getOfficeScope(req.auth), v(req).query)
  });
});

export const adminEmployees = handle(async (req, res) => {
  res.json({
    data: await weeklyTaskService.adminEmployees(requireOrganizationId(req.auth), getOfficeScope(req.auth), v(req).query)
  });
});

export const adminTeamSheet = handle(async (req, res) => {
  res.json({
    data: await weeklyTaskService.adminTeamSheet(requireOrganizationId(req.auth), getOfficeScope(req.auth), v(req).query)
  });
});

export const adminEmployeeTasks = handle(async (req, res) => {
  const { params, query } = v(req);
  res.json({
    data: await weeklyTaskService.adminEmployeeTasks(
      requireOrganizationId(req.auth),
      getOfficeScope(req.auth),
      params.employeeId,
      query
    )
  });
});

export const adminEmployeeLogs = handle(async (req, res) => {
  const { params, query } = v(req);
  res.json({
    data: await weeklyTaskService.adminEmployeeLogs(
      requireOrganizationId(req.auth),
      getOfficeScope(req.auth),
      params.employeeId,
      query
    )
  });
});

const EMPLOYEE_COLUMNS = [
  { key: "employeeCode", header: "Employee code" },
  { key: "name", header: "Name" },
  { key: "office", header: "Office" },
  { key: "department", header: "Department" },
  { key: "jobTitle", header: "Job title" },
  { key: "total", header: "Tasks" },
  { key: "planned", header: "Planned" },
  { key: "inProgress", header: "In progress" },
  { key: "done", header: "Done" },
  { key: "blocked", header: "Blocked" },
  { key: "subtasks", header: "Sub-tasks done" },
  { key: "plannedHours", header: "Planned hours" },
  { key: "actualHours", header: "Actual hours" },
  { key: "completionRate", header: "Completion %" },
  { key: "lateEntries", header: "Late entries" },
  { key: "deleted", header: "Deleted" },
  { key: "meetingDone", header: "Meetings done" },
  { key: "meetingPartial", header: "Meetings partial" },
  { key: "meetingNotDone", header: "Meetings not done" },
  { key: "lastActivityAt", header: "Last activity" }
];

const TASK_COLUMNS = [
  { key: "employeeCode", header: "Employee code" },
  { key: "name", header: "Name" },
  { key: "office", header: "Office" },
  { key: "department", header: "Department" },
  { key: "week", header: "Week" },
  { key: "type", header: "Type" },
  { key: "parent", header: "Parent task" },
  { key: "title", header: "Task" },
  { key: "description", header: "Description" },
  { key: "category", header: "Project / category" },
  { key: "assignees", header: "Lead / team" },
  { key: "status", header: "Status" },
  { key: "priority", header: "Priority" },
  { key: "plannedHours", header: "Planned hours" },
  { key: "actualHours", header: "Actual hours" },
  { key: "remarks", header: "Remarks" },
  { key: "lateEntry", header: "Late entry" },
  { key: "createdAt", header: "Created at" },
  { key: "updatedAt", header: "Updated at" }
];

export const adminExport = handle(async (req, res) => {
  const query = v(req).query;
  const rows = await weeklyTaskService.adminExport(requireOrganizationId(req.auth), getOfficeScope(req.auth), query);
  const filename = `weekly-tasks-${query.level}-${query.from}_${query.to}.csv`;
  res.setHeader("content-type", "text/csv; charset=utf-8");
  res.setHeader("content-disposition", `attachment; filename="${filename}"`);
  res.send(toCsv(rows as Record<string, unknown>[], query.level === "tasks" ? TASK_COLUMNS : EMPLOYEE_COLUMNS));
});
