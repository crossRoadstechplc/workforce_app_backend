import type { Prisma, WeeklyMeetingStatus, WeeklyTaskLogAction, WeeklyTaskStatus } from "../../generated/prisma/client.js";
import { prisma } from "../../database/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import { auditJson } from "../../shared/audit.js";
import { pageMeta, pagination } from "../../shared/pagination.js";
import { assertOfficeInScope, employeeOfficeFilter, type OfficeScope } from "../../shared/office-scope.js";
import { assertSameOrganization } from "../../shared/tenancy.js";
import { formatWorkDateKey, todayWorkDateKey, workDateFromKey } from "../../shared/work-date.js";
import {
  addDays,
  DEFAULT_TIMEZONE,
  dayBoundsUtc,
  diffFields,
  isLateEntry,
  isoWeekOf,
  rollUpStatus,
  round2,
  weekLabel,
  weekStartOf,
  type FieldChanges
} from "./weekly-task.logic.js";
import { MAX_DEPTH, type AdminEmployeesQuery, type ReviewInput, type SubtaskDraft, type TaskDraft, type TaskPatch } from "./weekly-task.schemas.js";

type Tx = Prisma.TransactionClient;
type TaskRow = Prisma.WeeklyTaskGetPayload<object>;

type Range = { from: string; to: string };

const employeeSelect = {
  id: true,
  organizationId: true,
  userId: true,
  employeeCode: true,
  firstName: true,
  middleName: true,
  lastName: true,
  jobTitle: true,
  status: true,
  officeId: true,
  supervisorId: true,
  office: { select: { id: true, name: true, timezone: true } },
  department: { select: { id: true, name: true } }
} satisfies Prisma.EmployeeSelect;

type EmployeeRow = Prisma.EmployeeGetPayload<{ select: typeof employeeSelect }>;

const TASK_ORDER: Prisma.WeeklyTaskOrderByWithRelationInput[] = [
  { weekStart: "asc" },
  { sortOrder: "asc" },
  { createdAt: "asc" }
];

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

const num = (value: Prisma.Decimal | null | undefined) => (value === null || value === undefined ? null : Number(value));

export function serializeTask(row: TaskRow) {
  return {
    id: row.id,
    employeeId: row.employeeId,
    parentId: row.parentId,
    weekStart: formatWorkDateKey(row.weekStart),
    title: row.title,
    description: row.description,
    category: row.category,
    assignees: row.assignees,
    status: row.status,
    priority: row.priority,
    plannedHours: num(row.plannedHours),
    actualHours: num(row.actualHours),
    remarks: row.remarks,
    sortOrder: row.sortOrder,
    isLateEntry: row.isLateEntry,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    deletedAt: row.deletedAt
  };
}

export type SerializedTask = ReturnType<typeof serializeTask>;

function serializeEmployee(e: EmployeeRow) {
  return {
    id: e.id,
    employeeCode: e.employeeCode,
    firstName: e.firstName,
    lastName: e.lastName,
    fullName: [e.firstName, e.middleName, e.lastName].filter(Boolean).join(" "),
    jobTitle: e.jobTitle,
    status: e.status,
    office: e.office ? { id: e.office.id, name: e.office.name } : null,
    department: e.department
  };
}

function serializeLog(row: Prisma.WeeklyTaskLogGetPayload<{ include: { actor: { select: { id: true; email: true } } } }>) {
  const snapshot = (row.snapshot ?? {}) as Record<string, unknown>;
  return {
    id: row.id,
    taskId: row.taskId,
    employeeId: row.employeeId,
    action: row.action,
    changes: row.changes as FieldChanges | null,
    taskTitle: typeof snapshot.title === "string" ? snapshot.title : "",
    isSubtask: typeof snapshot.parentId === "string",
    parentTitle: typeof snapshot.parentTitle === "string" ? snapshot.parentTitle : null,
    weekStart: typeof snapshot.weekStart === "string" ? snapshot.weekStart : null,
    snapshot,
    actor: row.actor,
    createdAt: row.createdAt
  };
}

const reviewInclude = {
  reviewedBy: {
    select: { id: true, email: true, employee: { select: { firstName: true, middleName: true, lastName: true } } }
  }
} satisfies Prisma.WeeklyTaskReviewInclude;

type ReviewRow = Prisma.WeeklyTaskReviewGetPayload<{ include: typeof reviewInclude }>;

/** The employee never receives privateNote; reviewers (admins + direct supervisor) do. */
function serializeReview(row: ReviewRow | null | undefined, includePrivate: boolean) {
  if (!row) return null;
  const by = row.reviewedBy.employee;
  return {
    id: row.id,
    employeeId: row.employeeId,
    weekStart: formatWorkDateKey(row.weekStart),
    status: row.status,
    generalNote: row.generalNote,
    ...(includePrivate ? { privateNote: row.privateNote } : {}),
    reviewedBy: {
      id: row.reviewedBy.id,
      name: by ? [by.firstName, by.middleName, by.lastName].filter(Boolean).join(" ") : row.reviewedBy.email
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

type MeetingCounts = Record<WeeklyMeetingStatus, number>;
const zeroMeetings = (): MeetingCounts => ({ DONE: 0, PARTIAL: 0, NOT_DONE: 0 });

// ---------------------------------------------------------------------------
// Summaries
// ---------------------------------------------------------------------------

type StatusCounts = Record<WeeklyTaskStatus, number>;
const zeroCounts = (): StatusCounts => ({ PLANNED: 0, IN_PROGRESS: 0, DONE: 0, BLOCKED: 0 });

/** Top-level tasks drive status counts and completion; sub-tasks are reported as done/total. */
function emptySummary() {
  return {
    total: 0,
    byStatus: zeroCounts(),
    subtasks: { total: 0, done: 0 },
    plannedHours: 0,
    actualHours: 0,
    lateEntries: 0,
    completionRate: 0
  };
}

type Summary = ReturnType<typeof emptySummary>;

function finish(s: Summary) {
  s.plannedHours = round2(s.plannedHours);
  s.actualHours = round2(s.actualHours);
  s.completionRate = s.total ? Math.round((s.byStatus.DONE / s.total) * 100) : 0;
  return s;
}

function summarize(tasks: SerializedTask[]) {
  const s = emptySummary();
  for (const t of tasks) {
    if (t.deletedAt) continue;
    s.plannedHours += t.plannedHours ?? 0;
    s.actualHours += t.actualHours ?? 0;
    if (t.parentId) {
      s.subtasks.total += 1;
      if (t.status === "DONE") s.subtasks.done += 1;
      continue;
    }
    s.total += 1;
    s.byStatus[t.status] += 1;
    if (t.isLateEntry) s.lateEntries += 1;
  }
  return finish(s);
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Tasks belong to the week of their Monday; month/year views include weeks starting inside them. */
function weekRange(range: Range) {
  return { weekStart: { gte: workDateFromKey(weekStartOf(range.from)), lte: workDateFromKey(range.to) } };
}

async function writeLog(
  tx: Tx,
  task: TaskRow,
  actorUserId: string,
  action: WeeklyTaskLogAction,
  changes?: FieldChanges | null,
  parentTitle?: string | null
) {
  await tx.weeklyTaskLog.create({
    data: {
      organizationId: task.organizationId,
      taskId: task.id,
      employeeId: task.employeeId,
      actorUserId,
      action,
      changes: changes ? auditJson(changes) : undefined,
      snapshot: auditJson({ ...serializeTask(task), parentTitle: parentTitle ?? null })
    }
  });
}

/** Strip keys whose value is undefined so "not sent" never overwrites stored data. */
function definedOnly<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ---------------------------------------------------------------------------
// Employee (self-service)
// ---------------------------------------------------------------------------

async function employeeForUser(userId: string) {
  const employee = await prisma.employee.findUnique({ where: { userId }, select: employeeSelect });
  if (!employee) throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Employee profile not found");
  return employee;
}

const zoneOf = (e: { office: { timezone: string } | null }) => e.office?.timezone || DEFAULT_TIMEZONE;

async function loadOwnTask(employeeId: string, id: string) {
  const task = await prisma.weeklyTask.findUnique({ where: { id } });
  // 404 (not 403) for other people's tasks so ids are not probeable.
  if (!task || task.employeeId !== employeeId) throw new AppError(404, "WEEKLY_TASK_NOT_FOUND", "Task not found");
  return task;
}

function rowData(
  draft: Pick<TaskDraft, "title" | "status"> & Partial<TaskDraft>,
  weekStartKey: string,
  todayKey: string
) {
  return {
    workDate: workDateFromKey(weekStartKey),
    weekStart: workDateFromKey(weekStartKey),
    title: draft.title,
    description: draft.description ?? "",
    category: draft.category ?? null,
    assignees: draft.assignees ?? null,
    status: draft.status,
    priority: draft.priority ?? "MEDIUM",
    plannedHours: draft.plannedHours ?? null,
    actualHours: draft.actualHours ?? null,
    remarks: draft.remarks ?? null,
    isLateEntry: isLateEntry(weekStartKey, todayKey)
  };
}

/** 0 for a task, 1 for a sub-task, 2 for a sub-sub-task. */
async function depthOf(tx: Tx, row: Pick<TaskRow, "parentId">) {
  let depth = 0;
  let parentId = row.parentId;
  while (parentId && depth < MAX_DEPTH) {
    depth += 1;
    parentId = (await tx.weeklyTask.findUnique({ where: { id: parentId }, select: { parentId: true } }))?.parentId ?? null;
  }
  return depth;
}

/** Every item below a task (sub-tasks and their sub-tasks), level by level, with each one's parent title for the log. */
async function descendants(tx: Tx, root: TaskRow, where: Prisma.WeeklyTaskWhereInput = {}) {
  const titles = new Map<string, string>([[root.id, root.title]]);
  const out: Array<{ row: TaskRow; parentTitle: string | null }> = [];
  let frontier = [root.id];
  for (let level = 1; level < MAX_DEPTH && frontier.length; level++) {
    const rows = await tx.weeklyTask.findMany({ where: { parentId: { in: frontier }, ...where }, orderBy: TASK_ORDER });
    for (const row of rows) {
      out.push({ row, parentTitle: titles.get(row.parentId!) ?? null });
      titles.set(row.id, row.title);
    }
    frontier = rows.map((r) => r.id);
  }
  return out;
}

async function titleOf(tx: Tx, id: string | null) {
  if (!id) return null;
  return (await tx.weeklyTask.findUnique({ where: { id }, select: { title: true } }))?.title ?? null;
}

/** Sets a status that follows from another change, logged like any edit. */
async function setStatusLogged(tx: Tx, row: TaskRow, status: WeeklyTaskStatus, actorUserId: string, parentTitle: string | null) {
  if (row.status === status) return row;
  const next = await tx.weeklyTask.update({ where: { id: row.id }, data: { status } });
  await writeLog(tx, next, actorUserId, "UPDATED", { status: { from: row.status, to: status } }, parentTitle);
  return next;
}

/** After a change under `parentId`, brings each task above it in line with its sub-tasks (see rollUpStatus). */
async function rollUpFrom(tx: Tx, parentId: string | null, actorUserId: string) {
  let id = parentId;
  for (let i = 0; id && i < MAX_DEPTH; i++) {
    const parent = await tx.weeklyTask.findUnique({ where: { id } });
    if (!parent || parent.deletedAt) return;
    const children = await tx.weeklyTask.findMany({ where: { parentId: id, deletedAt: null }, select: { status: true } });
    const next = rollUpStatus(parent.status, children.map((c) => c.status));
    // Unchanged here means nothing changes further up either.
    if (next === parent.status) return;
    await setStatusLogged(tx, parent, next, actorUserId, await titleOf(tx, parent.parentId));
    id = parent.parentId;
  }
}

/**
 * A status set by hand on a task with sub-tasks carries down so the two agree:
 * done → every sub-task done; un-done while all sub-tasks are done → they reopen as planned.
 */
async function cascadeStatusDown(tx: Tx, task: TaskRow, previous: WeeklyTaskStatus, actorUserId: string) {
  const below = await descendants(tx, task, { deletedAt: null });
  if (below.length === 0) return;
  let target: WeeklyTaskStatus | null = null;
  if (task.status === "DONE") target = "DONE";
  else if (previous === "DONE" && below.filter((d) => d.row.parentId === task.id).every((d) => d.row.status === "DONE")) {
    target = "PLANNED";
  }
  if (!target) return;
  for (const { row, parentTitle } of below) await setStatusLogged(tx, row, target, actorUserId, parentTitle);
}

export type TaskNode = SerializedTask & { subtasks: TaskNode[] };

/** Nest serialized rows into task trees, keeping order. Items whose parent is missing become top-level. */
function nestRows<T extends { id: string; parentId: string | null }>(rows: T[]) {
  type Node = T & { subtasks: Node[] };
  const nodes = new Map<string, Node>(rows.map((r) => [r.id, { ...r, subtasks: [] as Node[] }]));
  const roots: Node[] = [];
  for (const r of rows) {
    const node = nodes.get(r.id)!;
    const parent = r.parentId ? nodes.get(r.parentId) : undefined;
    if (parent) parent.subtasks.push(node);
    else roots.push(node);
  }
  return roots;
}

async function nextSortOrder(tx: Tx, where: Prisma.WeeklyTaskWhereInput) {
  const agg = await tx.weeklyTask.aggregate({ where, _max: { sortOrder: true } });
  return (agg._max.sortOrder ?? -1) + 1;
}

/** One employee's sheet for one week, plus that week's meeting review. */
async function weekSheet(employee: EmployeeRow, weekStartKey: string, opts: { includeDeleted?: boolean; includePrivate: boolean }) {
  const ws = weekStartOf(weekStartKey);
  const [rows, review] = await Promise.all([
    prisma.weeklyTask.findMany({
      where: {
        employeeId: employee.id,
        weekStart: workDateFromKey(ws),
        ...(opts.includeDeleted ? {} : { deletedAt: null })
      },
      orderBy: TASK_ORDER
    }),
    prisma.weeklyTaskReview.findUnique({
      where: { employeeId_weekStart: { employeeId: employee.id, weekStart: workDateFromKey(ws) } },
      include: reviewInclude
    })
  ]);
  const items = rows.map(serializeTask);
  const { week, year } = isoWeekOf(ws);
  return {
    weekStart: ws,
    weekEnd: addDays(ws, 6),
    weekNumber: week,
    weekYear: year,
    items,
    summary: summarize(items),
    employee: serializeEmployee(employee),
    review: serializeReview(review, opts.includePrivate),
    today: todayWorkDateKey(zoneOf(employee))
  };
}

async function upsertReview(actorUserId: string, employee: { id: string; organizationId: string }, input: ReviewInput) {
  const weekStart = workDateFromKey(weekStartOf(input.weekStart));
  const data = {
    status: input.status,
    generalNote: input.generalNote ?? null,
    privateNote: input.privateNote ?? null,
    reviewedByUserId: actorUserId
  };
  const row = await prisma.weeklyTaskReview.upsert({
    where: { employeeId_weekStart: { employeeId: employee.id, weekStart } },
    create: { organizationId: employee.organizationId, employeeId: employee.id, weekStart, ...data },
    update: data,
    include: reviewInclude
  });
  return serializeReview(row, true);
}

async function clearReview(employeeId: string, weekStartKey: string) {
  await prisma.weeklyTaskReview.deleteMany({
    where: { employeeId, weekStart: workDateFromKey(weekStartOf(weekStartKey)) }
  });
  return { cleared: true };
}

/** A direct report of the signed-in employee; 404 for anyone else so ids are not probeable. */
async function loadDirectReport(supervisor: EmployeeRow, employeeId: string) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: employeeSelect });
  if (!employee || employee.supervisorId !== supervisor.id || employee.organizationId !== supervisor.organizationId) {
    throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Team member not found");
  }
  return employee;
}

export const weeklyTaskService = {
  async myWeek(userId: string, input: { weekStart: string; includeDeleted?: boolean }) {
    const employee = await employeeForUser(userId);
    const [sheet, directReports, supervisor] = await Promise.all([
      weekSheet(employee, input.weekStart, { includeDeleted: input.includeDeleted, includePrivate: false }),
      prisma.employee.count({ where: { supervisorId: employee.id, status: "ACTIVE" } }),
      employee.supervisorId
        ? prisma.employee.findUnique({ where: { id: employee.supervisorId }, select: employeeSelect })
        : Promise.resolve(null)
    ]);
    return {
      ...sheet,
      /** Shows the "My team" view in the app. */
      isSupervisor: directReports > 0,
      directReports,
      supervisor: supervisor ? { id: supervisor.id, fullName: serializeEmployee(supervisor).fullName } : null
    };
  },

  // -------------------------------------------------------------------------
  // Direct supervisor (my team)
  // -------------------------------------------------------------------------

  /** Direct reports with their week summary and meeting review. */
  async teamWeek(userId: string, input: { weekStart: string }) {
    const me = await employeeForUser(userId);
    const ws = weekStartOf(input.weekStart);
    const reports = await prisma.employee.findMany({
      where: { supervisorId: me.id, organizationId: me.organizationId, status: "ACTIVE" },
      select: employeeSelect,
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }]
    });
    const [stats, reviews] = await Promise.all([
      employeeStats(reports, { from: ws, to: ws }),
      prisma.weeklyTaskReview.findMany({
        where: { employeeId: { in: reports.map((r) => r.id) }, weekStart: workDateFromKey(ws) },
        include: reviewInclude
      })
    ]);
    const reviewOf = new Map(reviews.map((r) => [r.employeeId, r]));
    const meetings = zeroMeetings();
    for (const r of reviews) meetings[r.status] += 1;
    const { week, year } = isoWeekOf(ws);
    return {
      weekStart: ws,
      weekEnd: addDays(ws, 6),
      weekNumber: week,
      weekYear: year,
      summary: { members: reports.length, meetings, pending: reports.length - reviews.length },
      items: stats.map((row) => ({
        employee: row.employee,
        stats: row.stats,
        lastActivityAt: row.lastActivityAt,
        review: serializeReview(reviewOf.get(row.employee.id), true)
      }))
    };
  },

  async teamMemberWeek(userId: string, employeeId: string, input: { weekStart: string }) {
    const me = await employeeForUser(userId);
    const employee = await loadDirectReport(me, employeeId);
    return weekSheet(employee, input.weekStart, { includePrivate: true });
  },

  async teamSaveReview(userId: string, employeeId: string, input: ReviewInput) {
    const me = await employeeForUser(userId);
    const employee = await loadDirectReport(me, employeeId);
    return upsertReview(userId, employee, input);
  },

  async teamClearReview(userId: string, employeeId: string, weekStartKey: string) {
    const me = await employeeForUser(userId);
    const employee = await loadDirectReport(me, employeeId);
    return clearReview(employee.id, weekStartKey);
  },

  async myCategories(userId: string) {
    const employee = await employeeForUser(userId);
    const [categories, assignees] = await Promise.all([
      prisma.weeklyTask.findMany({
        where: { employeeId: employee.id, deletedAt: null, category: { not: null } },
        select: { category: true },
        distinct: ["category"],
        orderBy: { updatedAt: "desc" },
        take: 50
      }),
      prisma.weeklyTask.findMany({
        where: { employeeId: employee.id, deletedAt: null, assignees: { not: null } },
        select: { assignees: true },
        distinct: ["assignees"],
        orderBy: { updatedAt: "desc" },
        take: 50
      })
    ]);
    return {
      items: categories.map((r) => r.category!).filter(Boolean),
      assignees: assignees.map((r) => r.assignees!).filter(Boolean)
    };
  },

  async create(userId: string, drafts: TaskDraft[]) {
    const employee = await employeeForUser(userId);
    const todayKey = todayWorkDateKey(zoneOf(employee));
    const created = await prisma.$transaction(async (tx) => {
      const out: TaskRow[] = [];
      for (const draft of drafts) {
        if (draft.parentId) {
          const parent = await tx.weeklyTask.findUnique({ where: { id: draft.parentId } });
          if (!parent || parent.employeeId !== employee.id || parent.deletedAt) {
            throw new AppError(404, "WEEKLY_TASK_NOT_FOUND", "Parent task not found");
          }
          if ((await depthOf(tx, parent)) >= MAX_DEPTH - 1) {
            throw new AppError(400, "WEEKLY_TASK_NESTING", `Checklists go at most ${MAX_DEPTH} levels deep`);
          }
          const ws = formatWorkDateKey(parent.weekStart);
          const sortOrder = await nextSortOrder(tx, { parentId: parent.id });
          const sub = await tx.weeklyTask.create({
            data: {
              organizationId: employee.organizationId,
              employeeId: employee.id,
              parentId: parent.id,
              sortOrder,
              ...rowData(draft, ws, todayKey)
            }
          });
          await writeLog(tx, sub, userId, "CREATED", null, parent.title);
          // New open work under a finished task reopens it.
          await rollUpFrom(tx, parent.id, userId);
          out.push(sub);
          continue;
        }

        const ws = weekStartOf(draft.weekStart);
        const sortOrder = await nextSortOrder(tx, {
          employeeId: employee.id,
          weekStart: workDateFromKey(ws),
          parentId: null
        });
        const task = await tx.weeklyTask.create({
          data: { organizationId: employee.organizationId, employeeId: employee.id, sortOrder, ...rowData(draft, ws, todayKey) }
        });
        await writeLog(tx, task, userId, "CREATED");
        out.push(task);

        const addChildren = async (parent: TaskRow, subs: SubtaskDraft[]) => {
          for (const [i, sub] of subs.entries()) {
            const row = await tx.weeklyTask.create({
              data: {
                organizationId: employee.organizationId,
                employeeId: employee.id,
                parentId: parent.id,
                sortOrder: i,
                ...rowData({ title: sub.title, status: sub.status, priority: draft.priority }, ws, todayKey)
              }
            });
            await writeLog(tx, row, userId, "CREATED", null, parent.title);
            out.push(row);
            if (sub.subtasks?.length) await addChildren(row, sub.subtasks);
          }
        };
        await addChildren(task, draft.subtasks ?? []);
      }
      return out;
    });
    return created.map(serializeTask);
  },

  async update(userId: string, id: string, patch: TaskPatch) {
    const employee = await employeeForUser(userId);
    const existing = await loadOwnTask(employee.id, id);
    if (existing.deletedAt) throw new AppError(409, "WEEKLY_TASK_DELETED", "Restore this task before editing it");

    const input = definedOnly(patch);
    if (input.weekStart !== undefined) input.weekStart = weekStartOf(input.weekStart);
    const before = serializeTask(existing);
    if (existing.parentId && input.weekStart !== undefined && input.weekStart !== before.weekStart) {
      throw new AppError(400, "WEEKLY_SUBTASK_WEEK", "Sub-tasks move together with their task");
    }
    const changes = diffFields(before, input);
    if (Object.keys(changes).length === 0) return before;

    const data: Prisma.WeeklyTaskUpdateInput = {};
    for (const key of ["title", "description", "category", "assignees", "status", "priority", "plannedHours", "actualHours", "remarks"] as const) {
      if (input[key] !== undefined) (data as Record<string, unknown>)[key] = input[key];
    }
    const todayKey = todayWorkDateKey(zoneOf(employee));
    const moved = input.weekStart !== undefined && input.weekStart !== before.weekStart;
    if (moved) {
      data.weekStart = data.workDate = workDateFromKey(input.weekStart!);
      // Moving a task into an already-closed week is reported as a late entry too.
      data.isLateEntry = existing.isLateEntry || isLateEntry(input.weekStart!, todayKey);
    }

    const parentTitle = existing.parentId
      ? (await prisma.weeklyTask.findUnique({ where: { id: existing.parentId }, select: { title: true } }))?.title
      : null;

    const updated = await prisma.$transaction(async (tx) => {
      const task = await tx.weeklyTask.update({ where: { id }, data });
      await writeLog(tx, task, userId, "UPDATED", changes, parentTitle);
      // Keep a task and its sub-tasks in agreement: down to its items, then up to the tasks above.
      if (changes.status) {
        await cascadeStatusDown(tx, task, existing.status, userId);
        await rollUpFrom(tx, task.parentId, userId);
      }
      if (moved) {
        for (const { row: child, parentTitle: childParent } of await descendants(tx, task)) {
          const next = await tx.weeklyTask.update({
            where: { id: child.id },
            data: {
              weekStart: data.weekStart as Date,
              workDate: data.weekStart as Date,
              isLateEntry: child.isLateEntry || isLateEntry(input.weekStart!, todayKey)
            }
          });
          await writeLog(tx, next, userId, "UPDATED", { weekStart: { from: before.weekStart, to: input.weekStart } }, childParent);
        }
      }
      return task;
    });
    return serializeTask(updated);
  },

  async remove(userId: string, id: string) {
    const employee = await employeeForUser(userId);
    const existing = await loadOwnTask(employee.id, id);
    if (existing.deletedAt) return serializeTask(existing);
    const deletedAt = new Date();
    const deleted = await prisma.$transaction(async (tx) => {
      const task = await tx.weeklyTask.update({ where: { id }, data: { deletedAt, deletedByUserId: userId } });
      const parentTitle = existing.parentId
        ? (await tx.weeklyTask.findUnique({ where: { id: existing.parentId }, select: { title: true } }))?.title
        : null;
      await writeLog(tx, task, userId, "DELETED", null, parentTitle);
      // Deleting an item takes its live sub-tasks with it (same timestamp, so restore can bring them back).
      for (const { row: child, parentTitle: childParent } of await descendants(tx, task, { deletedAt: null })) {
        const row = await tx.weeklyTask.update({ where: { id: child.id }, data: { deletedAt, deletedByUserId: userId } });
        await writeLog(tx, row, userId, "DELETED", null, childParent);
      }
      // Removing the last open sub-task can finish the task above.
      await rollUpFrom(tx, task.parentId, userId);
      return task;
    });
    return serializeTask(deleted);
  },

  async restore(userId: string, id: string) {
    const employee = await employeeForUser(userId);
    const existing = await loadOwnTask(employee.id, id);
    if (!existing.deletedAt) return serializeTask(existing);
    let parentTitle: string | null = null;
    if (existing.parentId) {
      const parent = await prisma.weeklyTask.findUnique({ where: { id: existing.parentId } });
      if (parent?.deletedAt) throw new AppError(409, "WEEKLY_PARENT_DELETED", "Restore the task this item belongs to first");
      parentTitle = parent?.title ?? null;
    }
    const restored = await prisma.$transaction(async (tx) => {
      const task = await tx.weeklyTask.update({ where: { id }, data: { deletedAt: null, deletedByUserId: null } });
      await writeLog(tx, task, userId, "RESTORED", null, parentTitle);
      for (const { row: child, parentTitle: childParent } of await descendants(tx, task, { deletedAt: existing.deletedAt })) {
        const row = await tx.weeklyTask.update({ where: { id: child.id }, data: { deletedAt: null, deletedByUserId: null } });
        await writeLog(tx, row, userId, "RESTORED", null, childParent);
      }
      await rollUpFrom(tx, task.parentId, userId);
      return task;
    });
    return serializeTask(restored);
  },

  /** Changes to tasks of the given week, newest first. */
  async myLogs(userId: string, input: { weekStart: string; page: number; pageSize: number }) {
    const employee = await employeeForUser(userId);
    const where: Prisma.WeeklyTaskLogWhereInput = {
      employeeId: employee.id,
      task: { weekStart: workDateFromKey(weekStartOf(input.weekStart)) }
    };
    return listLogs(where, input);
  },

  // -------------------------------------------------------------------------
  // Admin (read-only, office-scoped)
  // -------------------------------------------------------------------------

  async adminOverview(
    organizationId: string,
    scope: OfficeScope,
    input: Range & { officeId?: string; departmentId?: string }
  ) {
    const employeeWhere = adminEmployeeWhere(organizationId, scope, input);
    const taskWhere: Prisma.WeeklyTaskWhereInput = { employee: employeeWhere, ...weekRange(input), deletedAt: null };
    const topWhere = { ...taskWhere, parentId: null };

    const [totalEmployees, reportingEmployees, byStatus, hours, subByStatus, byWeek, late, deleted, byEmployee, meetingGroups] = await Promise.all([
      prisma.employee.count({ where: employeeWhere }),
      prisma.employee.count({
        where: { ...employeeWhere, weeklyTasks: { some: { ...weekRange(input), deletedAt: null } } }
      }),
      prisma.weeklyTask.groupBy({ by: ["status"], where: topWhere, _count: { _all: true } }),
      prisma.weeklyTask.aggregate({ where: taskWhere, _sum: { plannedHours: true, actualHours: true } }),
      prisma.weeklyTask.groupBy({ by: ["status"], where: { ...taskWhere, parentId: { not: null } }, _count: { _all: true } }),
      prisma.weeklyTask.groupBy({
        by: ["weekStart", "status"],
        where: topWhere,
        _count: { _all: true },
        orderBy: { weekStart: "asc" }
      }),
      prisma.weeklyTask.count({ where: { ...topWhere, isLateEntry: true } }),
      prisma.weeklyTask.count({ where: { employee: employeeWhere, ...weekRange(input), parentId: null, deletedAt: { not: null } } }),
      prisma.weeklyTask.groupBy({ by: ["employeeId", "status"], where: topWhere, _count: { _all: true } }),
      prisma.weeklyTaskReview.groupBy({
        by: ["status"],
        where: { employee: employeeWhere, ...weekRange(input) },
        _count: { _all: true }
      })
    ]);
    const meetings = zeroMeetings();
    for (const g of meetingGroups) meetings[g.status] = g._count._all;

    const totals = emptySummary();
    for (const g of byStatus) {
      totals.byStatus[g.status] = g._count._all;
      totals.total += g._count._all;
    }
    for (const g of subByStatus) {
      totals.subtasks.total += g._count._all;
      if (g.status === "DONE") totals.subtasks.done += g._count._all;
    }
    totals.plannedHours = num(hours._sum.plannedHours) ?? 0;
    totals.actualHours = num(hours._sum.actualHours) ?? 0;
    totals.lateEntries = late;
    finish(totals);

    const weeks = new Map<string, StatusCounts & { weekStart: string; weekNumber: number; total: number }>();
    for (const g of byWeek) {
      const key = formatWorkDateKey(g.weekStart);
      const row = weeks.get(key) ?? { weekStart: key, weekNumber: isoWeekOf(key).week, total: 0, ...zeroCounts() };
      row[g.status] += g._count._all;
      row.total += g._count._all;
      weeks.set(key, row);
    }

    // Per-office breakdown: map employees with tasks to their office.
    const employeeIds = [...new Set(byEmployee.map((g) => g.employeeId))];
    const offices = new Map<string, { officeId: string | null; officeName: string; employees: Set<string>; total: number; done: number }>();
    if (employeeIds.length) {
      const owners = await prisma.employee.findMany({
        where: { id: { in: employeeIds } },
        select: { id: true, officeId: true, office: { select: { name: true } } }
      });
      const officeOf = new Map(owners.map((o) => [o.id, o]));
      for (const g of byEmployee) {
        const owner = officeOf.get(g.employeeId);
        const key = owner?.officeId ?? "none";
        const row = offices.get(key) ?? {
          officeId: owner?.officeId ?? null,
          officeName: owner?.office?.name ?? "No office",
          employees: new Set<string>(),
          total: 0,
          done: 0
        };
        row.employees.add(g.employeeId);
        row.total += g._count._all;
        if (g.status === "DONE") row.done += g._count._all;
        offices.set(key, row);
      }
    }

    return {
      range: { from: input.from, to: input.to },
      employees: { total: totalEmployees, reporting: reportingEmployees, missing: Math.max(0, totalEmployees - reportingEmployees) },
      totals: { ...totals, deleted },
      /** Meeting reviews recorded in the period (one per employee per week). */
      meetings,
      weeks: [...weeks.values()],
      offices: [...offices.values()]
        .map((o) => ({
          officeId: o.officeId,
          officeName: o.officeName,
          employees: o.employees.size,
          total: o.total,
          done: o.done,
          completionRate: o.total ? Math.round((o.done / o.total) * 100) : 0
        }))
        .sort((a, b) => b.total - a.total)
    };
  },

  async adminEmployees(organizationId: string, scope: OfficeScope, input: AdminEmployeesQuery) {
    const where = adminEmployeeListWhere(organizationId, scope, input);
    const [employees, total] = await prisma.$transaction([
      prisma.employee.findMany({
        where,
        select: employeeSelect,
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        ...pagination(input)
      }),
      prisma.employee.count({ where })
    ]);
    const items = await employeeStats(employees, input);
    return { items, meta: pageMeta(input.page, input.pageSize, total) };
  },

  /** Meeting view: every in-scope employee's tasks and sub-tasks for the period, grouped by employee. */
  async adminTeamSheet(
    organizationId: string,
    scope: OfficeScope,
    input: Range & { officeId?: string; departmentId?: string; search?: string }
  ) {
    const rows = await prisma.weeklyTask.findMany({
      where: {
        employee: adminEmployeeWhere(organizationId, scope, input),
        ...weekRange(input),
        deletedAt: null
      },
      include: { employee: { select: employeeSelect } },
      orderBy: TASK_ORDER,
      take: 5000
    });
    const byEmployee = new Map<string, { employee: ReturnType<typeof serializeEmployee>; tasks: TaskNode[] }>();
    const rowsOf = new Map<string, SerializedTask[]>();
    for (const row of rows) {
      if (!byEmployee.has(row.employeeId)) byEmployee.set(row.employeeId, { employee: serializeEmployee(row.employee), tasks: [] });
      rowsOf.set(row.employeeId, [...(rowsOf.get(row.employeeId) ?? []), serializeTask(row)]);
    }
    for (const [employeeId, list] of rowsOf) {
      // Sub-tasks whose parent was deleted are dropped, as before.
      byEmployee.get(employeeId)!.tasks = nestRows(list).filter((t) => !t.parentId) as TaskNode[];
    }
    for (const [id, entry] of byEmployee) if (entry.tasks.length === 0) byEmployee.delete(id);
    const reviews = byEmployee.size
      ? await prisma.weeklyTaskReview.findMany({
          where: { employeeId: { in: [...byEmployee.keys()] }, ...weekRange(input) },
          include: reviewInclude,
          orderBy: { weekStart: "asc" }
        })
      : [];
    const reviewsOf = new Map<string, NonNullable<ReturnType<typeof serializeReview>>[]>();
    for (const r of reviews) {
      const list = reviewsOf.get(r.employeeId) ?? [];
      list.push(serializeReview(r, true)!);
      reviewsOf.set(r.employeeId, list);
    }
    return {
      range: { from: input.from, to: input.to },
      truncated: rows.length === 5000,
      employees: [...byEmployee.entries()]
        .map(([id, entry]) => ({ ...entry, reviews: reviewsOf.get(id) ?? [] }))
        .sort((a, b) => a.employee.fullName.localeCompare(b.employee.fullName))
    };
  },

  /** Unpaginated rows for CSV export (capped). */
  async adminExport(
    organizationId: string,
    scope: OfficeScope,
    input: Omit<AdminEmployeesQuery, "page" | "pageSize"> & { level: "employees" | "tasks" }
  ) {
    const where = adminEmployeeListWhere(organizationId, scope, input);
    if (input.level === "employees") {
      const employees = await prisma.employee.findMany({
        where,
        select: employeeSelect,
        orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
        take: 5000
      });
      const rows = await employeeStats(employees, input);
      return rows.map((r) => ({
        employeeCode: r.employee.employeeCode,
        name: r.employee.fullName,
        office: r.employee.office?.name ?? "",
        department: r.employee.department?.name ?? "",
        jobTitle: r.employee.jobTitle ?? "",
        total: r.stats.total,
        planned: r.stats.byStatus.PLANNED,
        inProgress: r.stats.byStatus.IN_PROGRESS,
        done: r.stats.byStatus.DONE,
        blocked: r.stats.byStatus.BLOCKED,
        subtasks: `${r.stats.subtasks.done}/${r.stats.subtasks.total}`,
        plannedHours: r.stats.plannedHours,
        actualHours: r.stats.actualHours,
        completionRate: r.stats.completionRate,
        lateEntries: r.stats.lateEntries,
        deleted: r.stats.deleted,
        meetingDone: r.meeting.DONE,
        meetingPartial: r.meeting.PARTIAL,
        meetingNotDone: r.meeting.NOT_DONE,
        lastActivityAt: r.lastActivityAt ?? ""
      }));
    }
    const tasks = await prisma.weeklyTask.findMany({
      where: { employee: where, ...weekRange(input), deletedAt: null },
      include: { employee: { select: employeeSelect }, parent: { select: { title: true } } },
      orderBy: TASK_ORDER,
      take: 20000
    });
    // Each task followed by its sub-tasks (depth first).
    type ExportNode = (typeof tasks)[number] & { subtasks: ExportNode[] };
    const ordered: Array<{ t: (typeof tasks)[number]; depth: number }> = [];
    const walk = (nodes: ExportNode[], depth: number) => {
      for (const n of nodes) {
        ordered.push({ t: n, depth });
        walk(n.subtasks, depth + 1);
      }
    };
    walk((nestRows(tasks) as ExportNode[]).filter((n) => !n.parentId), 0);
    return ordered.map(({ t, depth }) => {
      const s = serializeTask(t);
      return {
        employeeCode: t.employee.employeeCode,
        name: serializeEmployee(t.employee).fullName,
        office: t.employee.office?.name ?? "",
        department: t.employee.department?.name ?? "",
        week: weekLabel(s.weekStart),
        type: depth === 0 ? "Task" : depth === 1 ? "Sub-task" : "Sub-sub-task",
        parent: t.parent?.title ?? "",
        title: s.title,
        description: s.description,
        category: s.category ?? "",
        assignees: s.assignees ?? "",
        status: s.status,
        priority: s.priority,
        plannedHours: s.plannedHours ?? "",
        actualHours: s.actualHours ?? "",
        remarks: s.remarks ?? "",
        lateEntry: s.isLateEntry ? "yes" : "",
        createdAt: s.createdAt,
        updatedAt: s.updatedAt
      };
    });
  },

  async adminEmployeeTasks(
    organizationId: string,
    scope: OfficeScope,
    employeeId: string,
    input: Range & { includeDeleted?: boolean }
  ) {
    const employee = await loadScopedEmployee(organizationId, scope, employeeId);
    const [rows, reviews] = await Promise.all([
      prisma.weeklyTask.findMany({
        where: { employeeId, ...weekRange(input), ...(input.includeDeleted ? {} : { deletedAt: null }) },
        orderBy: TASK_ORDER
      }),
      prisma.weeklyTaskReview.findMany({
        where: { employeeId, ...weekRange(input) },
        include: reviewInclude,
        orderBy: { weekStart: "asc" }
      })
    ]);
    const items = rows.map(serializeTask);
    const deleted = input.includeDeleted
      ? items.filter((t) => t.deletedAt && !t.parentId).length
      : await prisma.weeklyTask.count({ where: { employeeId, ...weekRange(input), parentId: null, deletedAt: { not: null } } });
    return {
      employee: serializeEmployee(employee),
      items,
      summary: { ...summarize(items), deleted },
      reviews: reviews.map((r) => serializeReview(r, true)!)
    };
  },

  async adminSaveReview(organizationId: string, scope: OfficeScope, actorUserId: string, employeeId: string, input: ReviewInput) {
    const employee = await loadScopedEmployee(organizationId, scope, employeeId);
    return upsertReview(actorUserId, employee, input);
  },

  async adminClearReview(organizationId: string, scope: OfficeScope, employeeId: string, weekStartKey: string) {
    const employee = await loadScopedEmployee(organizationId, scope, employeeId);
    return clearReview(employee.id, weekStartKey);
  },

  async adminEmployeeLogs(
    organizationId: string,
    scope: OfficeScope,
    employeeId: string,
    input: Range & { action?: WeeklyTaskLogAction; page: number; pageSize: number }
  ) {
    const employee = await loadScopedEmployee(organizationId, scope, employeeId);
    const where: Prisma.WeeklyTaskLogWhereInput = {
      employeeId,
      ...(input.action ? { action: input.action } : {}),
      createdAt: dayBoundsUtc(input.from, input.to, zoneOf(employee))
    };
    const result = await listLogs(where, input);
    return { ...result, employee: serializeEmployee(employee) };
  }
};

// ---------------------------------------------------------------------------
// Admin helpers
// ---------------------------------------------------------------------------

function adminEmployeeWhere(
  organizationId: string,
  scope: OfficeScope,
  input: { officeId?: string; departmentId?: string; search?: string }
): Prisma.EmployeeWhereInput {
  const search = input.search?.trim();
  return {
    organizationId,
    status: "ACTIVE",
    ...employeeOfficeFilter(scope, input.officeId),
    ...(input.departmentId ? { departmentId: input.departmentId } : {}),
    ...(search
      ? {
          OR: [
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
            { employeeCode: { contains: search, mode: "insensitive" } },
            { jobTitle: { contains: search, mode: "insensitive" } }
          ]
        }
      : {})
  };
}

function adminEmployeeListWhere(
  organizationId: string,
  scope: OfficeScope,
  input: Range & {
    officeId?: string;
    departmentId?: string;
    search?: string;
    reporting: string;
    role?: "all" | "supervisors";
    status?: WeeklyTaskStatus;
    meeting?: WeeklyMeetingStatus | "PENDING";
  }
): Prisma.EmployeeWhereInput {
  const base = adminEmployeeWhere(organizationId, scope, input);
  const live = { ...weekRange(input), deletedAt: null };
  const and: Prisma.EmployeeWhereInput[] = [];
  if (input.status) and.push({ weeklyTasks: { some: { ...live, parentId: null, status: input.status } } });
  else if (input.reporting === "reported") and.push({ weeklyTasks: { some: live } });
  else if (input.reporting === "missing") and.push({ weeklyTasks: { none: live } });
  if (input.role === "supervisors") and.push({ directReports: { some: { status: "ACTIVE" } } });
  if (input.meeting === "PENDING") and.push({ weeklyTaskReviews: { none: weekRange(input) } });
  else if (input.meeting) and.push({ weeklyTaskReviews: { some: { ...weekRange(input), status: input.meeting } } });
  return and.length ? { ...base, AND: and } : base;
}

async function employeeStats(employees: EmployeeRow[], range: Range) {
  const ids = employees.map((e) => e.id);
  if (!ids.length) return [];
  const live = { employeeId: { in: ids }, ...weekRange(range), deletedAt: null };
  const [byStatus, subs, hours, late, deleted, lastActivity, meetingGroups] = await Promise.all([
    prisma.weeklyTask.groupBy({ by: ["employeeId", "status"], where: { ...live, parentId: null }, _count: { _all: true } }),
    prisma.weeklyTask.groupBy({ by: ["employeeId", "status"], where: { ...live, parentId: { not: null } }, _count: { _all: true } }),
    prisma.weeklyTask.groupBy({ by: ["employeeId"], where: live, _sum: { plannedHours: true, actualHours: true } }),
    prisma.weeklyTask.groupBy({ by: ["employeeId"], where: { ...live, parentId: null, isLateEntry: true }, _count: { _all: true } }),
    prisma.weeklyTask.groupBy({
      by: ["employeeId"],
      where: { employeeId: { in: ids }, ...weekRange(range), parentId: null, deletedAt: { not: null } },
      _count: { _all: true }
    }),
    prisma.weeklyTaskLog.groupBy({ by: ["employeeId"], where: { employeeId: { in: ids } }, _max: { createdAt: true } }),
    prisma.weeklyTaskReview.groupBy({
      by: ["employeeId", "status"],
      where: { employeeId: { in: ids }, ...weekRange(range) },
      _count: { _all: true }
    })
  ]);
  const meetingsById = new Map<string, MeetingCounts>();
  for (const g of meetingGroups) {
    const m = meetingsById.get(g.employeeId) ?? zeroMeetings();
    m[g.status] = g._count._all;
    meetingsById.set(g.employeeId, m);
  }

  const stats = new Map<string, Summary & { deleted: number }>();
  const statOf = (id: string) => {
    let s = stats.get(id);
    if (!s) {
      s = { ...emptySummary(), deleted: 0 };
      stats.set(id, s);
    }
    return s;
  };
  for (const g of byStatus) {
    const s = statOf(g.employeeId);
    s.byStatus[g.status] += g._count._all;
    s.total += g._count._all;
  }
  for (const g of subs) {
    const s = statOf(g.employeeId);
    s.subtasks.total += g._count._all;
    if (g.status === "DONE") s.subtasks.done += g._count._all;
  }
  for (const g of hours) {
    const s = statOf(g.employeeId);
    s.plannedHours = num(g._sum.plannedHours) ?? 0;
    s.actualHours = num(g._sum.actualHours) ?? 0;
  }
  for (const g of late) statOf(g.employeeId).lateEntries = g._count._all;
  for (const g of deleted) statOf(g.employeeId).deleted = g._count._all;
  const lastById = new Map(lastActivity.map((g) => [g.employeeId, g._max.createdAt]));

  return employees.map((e) => ({
    employee: serializeEmployee(e),
    stats: finish(statOf(e.id)) as Summary & { deleted: number },
    /** Meeting reviews in the period by outcome (week view: at most one). */
    meeting: meetingsById.get(e.id) ?? zeroMeetings(),
    lastActivityAt: lastById.get(e.id) ?? null
  }));
}

async function loadScopedEmployee(organizationId: string, scope: OfficeScope, employeeId: string) {
  const employee = await prisma.employee.findUnique({ where: { id: employeeId }, select: employeeSelect });
  if (!employee) throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertSameOrganization(employee.organizationId, organizationId, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertOfficeInScope(scope, employee.officeId, "You do not manage this employee's office");
  return employee;
}

async function listLogs(where: Prisma.WeeklyTaskLogWhereInput, input: { page: number; pageSize: number }) {
  const [rows, total] = await prisma.$transaction([
    prisma.weeklyTaskLog.findMany({
      where,
      include: { actor: { select: { id: true, email: true } } },
      orderBy: { createdAt: "desc" },
      ...pagination(input)
    }),
    prisma.weeklyTaskLog.count({ where })
  ]);
  return { items: rows.map(serializeLog), meta: pageMeta(input.page, input.pageSize, total) };
}
