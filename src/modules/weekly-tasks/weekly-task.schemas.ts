import { z } from "zod";
import { daysBetween } from "./weekly-task.logic.js";

export const weeklyTaskStatuses = ["PLANNED", "IN_PROGRESS", "DONE", "BLOCKED"] as const;
export const weeklyTaskPriorities = ["LOW", "MEDIUM", "HIGH"] as const;
export const weeklyTaskLogActions = ["CREATED", "UPDATED", "DELETED", "RESTORED"] as const;
export const weeklyMeetingStatuses = ["DONE", "PARTIAL", "NOT_DONE"] as const;

/** Longest window an admin report may cover (a full year plus slack for week alignment). */
export const MAX_RANGE_DAYS = 400;
export const MAX_BULK_TASKS = 60;
export const MAX_SUBTASKS = 40;

/** Any day of the week is accepted; the server normalizes it to that week's Monday. */
const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const emptyToNull = (value: unknown) => (typeof value === "string" && value.trim() === "" ? null : value);

const optionalText = (max: number) => z.preprocess(emptyToNull, z.string().trim().max(max).nullable().optional());

const hours = z.preprocess(
  (value) => (value === "" || value === undefined ? undefined : value),
  z.coerce.number().min(0).max(168).nullable().optional()
);

const boolish = z.preprocess((value) => value === true || value === "true" || value === "1", z.boolean());

const title = z.string().trim().min(1).max(200);

/** Task → sub-task → sub-sub-task: a checklist goes at most three levels deep. */
export const MAX_DEPTH = 3;

const leafDraftSchema = z.object({
  title,
  status: z.enum(weeklyTaskStatuses).default("PLANNED")
});

/** A sub-task, optionally with its own sub-tasks (the third and last level). */
export const subtaskDraftSchema = leafDraftSchema.extend({
  subtasks: z.array(leafDraftSchema).max(MAX_SUBTASKS).optional()
});

export type SubtaskDraft = z.infer<typeof subtaskDraftSchema>;

export const taskDraftSchema = z.object({
  weekStart: dateKey,
  /** Set to add a sub-task under an existing task or sub-task (the week is taken from the parent). */
  parentId: z.string().uuid().optional(),
  title,
  description: z.preprocess((v) => v ?? "", z.string().trim().max(4000)),
  category: optionalText(120),
  assignees: optionalText(200),
  status: z.enum(weeklyTaskStatuses).default("PLANNED"),
  priority: z.enum(weeklyTaskPriorities).default("MEDIUM"),
  plannedHours: hours,
  actualHours: hours,
  remarks: optionalText(1000),
  /** Created together with a top-level task; each may carry its own sub-tasks. */
  subtasks: z.array(subtaskDraftSchema).max(MAX_SUBTASKS).optional()
});

export type TaskDraft = z.infer<typeof taskDraftSchema>;

const noNestedSubtasks = (d: TaskDraft) => !(d.parentId && d.subtasks?.length);
const nestedMessage = { message: "Add sub-tasks to an existing item one at a time", path: ["subtasks"] };

export const createTaskSchema = z.object({ body: taskDraftSchema.refine(noNestedSubtasks, nestedMessage) });

export const bulkCreateSchema = z.object({
  body: z.object({
    tasks: z.array(taskDraftSchema.refine(noNestedSubtasks, nestedMessage)).min(1).max(MAX_BULK_TASKS)
  })
});

export const updateTaskSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  // Explicit optional fields (no defaults): a partial edit must never reset untouched fields.
  body: z
    .object({
      weekStart: dateKey.optional(),
      title: title.optional(),
      description: z.string().trim().max(4000).optional(),
      category: optionalText(120),
      assignees: optionalText(200),
      status: z.enum(weeklyTaskStatuses).optional(),
      priority: z.enum(weeklyTaskPriorities).optional(),
      plannedHours: hours,
      actualHours: hours,
      remarks: optionalText(1000)
    })
    .refine((value) => Object.values(value).some((v) => v !== undefined), "At least one field is required")
});

export type TaskPatch = z.infer<typeof updateTaskSchema>["body"];

export const taskIdSchema = z.object({ params: z.object({ id: z.string().uuid() }) });

export const myTasksQuerySchema = z.object({
  query: z.object({
    weekStart: dateKey,
    includeDeleted: boolish.optional()
  })
});

export const myLogsQuerySchema = z.object({
  query: z.object({
    weekStart: dateKey,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(100)
  })
});

// ---- Weekly meeting review (direct supervisor or admin) ----------------------

const reviewBody = z.object({
  weekStart: dateKey,
  status: z.enum(weeklyMeetingStatuses),
  /** Shown to the employee. */
  generalNote: optionalText(4000),
  /** Reviewers only (admins + the direct supervisor); never shown to the employee. */
  privateNote: optionalText(4000)
});

export type ReviewInput = z.infer<typeof reviewBody>;

const employeeIdParams = z.object({ employeeId: z.string().uuid() });

export const reviewSchema = z.object({ params: employeeIdParams, body: reviewBody });

export const deleteReviewSchema = z.object({ params: employeeIdParams, query: z.object({ weekStart: dateKey }) });

/** Direct supervisor: list of direct reports for a week. */
export const teamWeekQuerySchema = z.object({ query: z.object({ weekStart: dateKey }) });

/** Direct supervisor: one direct report's week. */
export const teamMemberWeekSchema = z.object({ params: employeeIdParams, query: z.object({ weekStart: dateKey }) });

// ---- Admin (from/to come from the portal's Week / Month / Year picker) ------

const rangeShape = { from: dateKey, to: dateKey };
const rangeOk = (v: { from: string; to: string }) => v.to >= v.from && daysBetween(v.from, v.to) <= MAX_RANGE_DAYS;
const rangeMessage = { message: `"to" must be on/after "from" and the period at most ${MAX_RANGE_DAYS} days`, path: ["to"] };

const adminScopeShape = {
  ...rangeShape,
  officeId: z.string().uuid().optional(),
  departmentId: z.string().uuid().optional()
};

export const adminOverviewQuerySchema = z.object({
  query: z.object(adminScopeShape).refine(rangeOk, rangeMessage)
});

export const reportingFilters = ["all", "reported", "missing"] as const;

const adminEmployeeListShape = {
  ...adminScopeShape,
  search: z.string().trim().max(120).optional(),
  reporting: z.enum(reportingFilters).default("all"),
  /** "supervisors": only employees with at least one active direct report. */
  role: z.enum(["all", "supervisors"]).default("all"),
  status: z.enum(weeklyTaskStatuses).optional(),
  /** Meeting review in the period: a given outcome, or "pending" (no review yet). */
  meeting: z.enum([...weeklyMeetingStatuses, "PENDING"]).optional()
};

export const adminEmployeesQuerySchema = z.object({
  query: z
    .object({
      ...adminEmployeeListShape,
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(20)
    })
    .refine(rangeOk, rangeMessage)
});

export type AdminEmployeesQuery = z.infer<typeof adminEmployeesQuerySchema>["query"];

/** Team sheet: every employee's tasks + sub-tasks for the period (meeting view). */
export const adminTeamSheetQuerySchema = z.object({
  query: z
    .object({ ...adminScopeShape, search: z.string().trim().max(120).optional() })
    .refine(rangeOk, rangeMessage)
});

export const adminExportQuerySchema = z.object({
  query: z
    .object({ ...adminEmployeeListShape, level: z.enum(["employees", "tasks"]).default("employees") })
    .refine(rangeOk, rangeMessage)
});

export const adminEmployeeTasksSchema = z.object({
  params: z.object({ employeeId: z.string().uuid() }),
  query: z.object({ ...rangeShape, includeDeleted: boolish.optional() }).refine(rangeOk, rangeMessage)
});

export const adminEmployeeLogsSchema = z.object({
  params: z.object({ employeeId: z.string().uuid() }),
  query: z
    .object({
      ...rangeShape,
      action: z.enum(weeklyTaskLogActions).optional(),
      page: z.coerce.number().int().min(1).default(1),
      pageSize: z.coerce.number().int().min(1).max(100).default(50)
    })
    .refine(rangeOk, rangeMessage)
});
