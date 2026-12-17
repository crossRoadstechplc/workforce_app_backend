import { describe, expect, it } from "vitest";
import { dayBoundsUtc, diffFields, isLateEntry, isoWeekOf, rollUpStatus, weekEndOf, weekLabel, weekStartOf } from "./weekly-task.logic.js";
import {
  adminEmployeesQuerySchema,
  adminOverviewQuerySchema,
  createTaskSchema,
  myTasksQuerySchema,
  reviewSchema,
  updateTaskSchema
} from "./weekly-task.schemas.js";

describe("week math", () => {
  it("anchors weeks on Monday", () => {
    expect(weekStartOf("2026-12-11")).toBe("2026-12-07"); // Friday
    expect(weekStartOf("2026-12-07")).toBe("2026-12-07"); // Monday
    expect(weekStartOf("2026-12-13")).toBe("2026-12-07"); // Sunday
    expect(weekEndOf("2026-12-07")).toBe("2026-12-13");
  });

  it("handles year boundaries", () => {
    expect(weekStartOf("2027-01-01")).toBe("2026-12-28");
  });

  it("numbers weeks the ISO way", () => {
    expect(isoWeekOf("2026-12-14")).toEqual({ week: 51, year: 2026 });
    expect(isoWeekOf("2026-12-28")).toEqual({ week: 53, year: 2026 });
    expect(isoWeekOf("2027-01-04")).toEqual({ week: 1, year: 2027 });
    expect(weekLabel("2026-12-14")).toBe("Week 51 · Dec 14 – 20, 2026");
    expect(weekLabel("2026-11-30")).toBe("Week 49 · Nov 30 – Dec 6, 2026");
  });
});

describe("rollUpStatus", () => {
  it("finishes a task when every sub-task is done", () => {
    expect(rollUpStatus("PLANNED", ["DONE", "DONE"])).toBe("DONE");
    expect(rollUpStatus("BLOCKED", ["DONE"])).toBe("DONE");
  });
  it("reopens a done task that still has open sub-tasks", () => {
    expect(rollUpStatus("DONE", ["DONE", "PLANNED"])).toBe("IN_PROGRESS");
    expect(rollUpStatus("DONE", ["PLANNED"])).toBe("PLANNED");
  });
  it("marks a planned task in progress once its sub-tasks start", () => {
    expect(rollUpStatus("PLANNED", ["DONE", "PLANNED"])).toBe("IN_PROGRESS");
    expect(rollUpStatus("PLANNED", ["PLANNED"])).toBe("PLANNED");
  });
  it("keeps blocked / in progress and leaves tasks without sub-tasks alone", () => {
    expect(rollUpStatus("BLOCKED", ["DONE", "PLANNED"])).toBe("BLOCKED");
    expect(rollUpStatus("IN_PROGRESS", ["PLANNED"])).toBe("IN_PROGRESS");
    expect(rollUpStatus("DONE", [])).toBe("DONE");
  });
});

describe("isLateEntry", () => {
  it("is false within the same week", () => {
    expect(isLateEntry("2026-12-07", "2026-12-13")).toBe(false);
  });

  it("is false for future weeks", () => {
    expect(isLateEntry("2026-12-21", "2026-12-11")).toBe(false);
  });

  it("is true once the week has ended", () => {
    expect(isLateEntry("2026-12-07", "2026-12-14")).toBe(true);
  });
});

describe("diffFields", () => {
  const before = {
    weekStart: "2026-12-07",
    title: "Prepare report",
    description: "",
    category: null,
    status: "PLANNED",
    priority: "MEDIUM",
    plannedHours: 2,
    actualHours: null,
    remarks: null
  };

  it("records only changed tracked fields", () => {
    expect(diffFields(before, { status: "DONE", title: "Prepare report", actualHours: 2.5 })).toEqual({
      status: { from: "PLANNED", to: "DONE" },
      actualHours: { from: null, to: 2.5 }
    });
  });

  it("treats empty string and null as equal", () => {
    expect(diffFields(before, { category: "", remarks: null, description: "" })).toEqual({});
  });

  it("ignores fields that were not sent", () => {
    expect(diffFields(before, {})).toEqual({});
  });
});

describe("dayBoundsUtc", () => {
  it("converts local days to UTC instants", () => {
    const { gte, lt } = dayBoundsUtc("2026-12-07", "2026-12-07", "Africa/Addis_Ababa");
    expect(gte.toISOString()).toBe("2026-12-06T21:00:00.000Z");
    expect(lt.toISOString()).toBe("2026-12-07T21:00:00.000Z");
  });
});

describe("schemas", () => {
  it("does not reset fields on a partial edit", () => {
    const parsed = updateTaskSchema.parse({
      params: { id: "4f1c2a1e-8b6f-4a59-9c1a-2f0a8d6e1b11" },
      body: { actualHours: 3 }
    });
    expect(parsed.body.status).toBeUndefined();
    expect(parsed.body.priority).toBeUndefined();
    expect(parsed.body.description).toBeUndefined();
    expect(parsed.body.actualHours).toBe(3);
  });

  it("rejects inverted admin periods", () => {
    expect(() => adminOverviewQuerySchema.parse({ query: { from: "2026-12-10", to: "2026-12-01" } })).toThrow();
  });

  it("parses includeDeleted from query strings", () => {
    const parsed = myTasksQuerySchema.parse({ query: { weekStart: "2026-12-14", includeDeleted: "true" } });
    expect(parsed.query.includeDeleted).toBe(true);
  });

  it("accepts a task with sub-tasks", () => {
    const parsed = createTaskSchema.parse({
      body: { weekStart: "2026-12-14", title: "Ankuaru", priority: "HIGH", subtasks: [{ title: "Phase 1 planning" }] }
    });
    expect(parsed.body.subtasks?.[0]).toEqual({ title: "Phase 1 planning", status: "PLANNED" });
  });

  it("accepts three levels: task, sub-task, sub-sub-task", () => {
    const parsed = createTaskSchema.parse({
      body: {
        weekStart: "2026-12-14",
        title: "Website",
        subtasks: [{ title: "Design", subtasks: [{ title: "Wireframes" }, { title: "Colors", status: "DONE" }] }, { title: "Launch" }]
      }
    });
    expect(parsed.body.subtasks?.[0]?.subtasks).toEqual([
      { title: "Wireframes", status: "PLANNED" },
      { title: "Colors", status: "DONE" }
    ]);
    expect(parsed.body.subtasks?.[1]).toEqual({ title: "Launch", status: "PLANNED" });
  });

  it("refuses a sub-task list when adding under an existing item", () => {
    expect(() =>
      createTaskSchema.parse({
        body: {
          weekStart: "2026-12-14",
          title: "x",
          parentId: "4f1c2a1e-8b6f-4a59-9c1a-2f0a8d6e1b11",
          subtasks: [{ title: "y" }]
        }
      })
    ).toThrow();
  });
});

describe("meeting review schema", () => {
  const params = { employeeId: "4f1c2a1e-8b6f-4a59-9c1a-2f0a8d6e1b11" };

  it("accepts an outcome with notes and turns blank notes into null", () => {
    const parsed = reviewSchema.parse({
      params,
      body: { weekStart: "2026-10-02", status: "PARTIAL", generalNote: " Good progress ", privateNote: "  " }
    });
    expect(parsed.body).toEqual({ weekStart: "2026-10-02", status: "PARTIAL", generalNote: "Good progress", privateNote: null });
  });

  it("rejects unknown outcomes", () => {
    expect(() => reviewSchema.parse({ params, body: { weekStart: "2026-10-02", status: "MAYBE" } })).toThrow();
  });

  it("filters the employee table by meeting outcome or pending", () => {
    const base = { from: "2026-09-28", to: "2026-10-04" };
    expect(adminEmployeesQuerySchema.parse({ query: { ...base, meeting: "PENDING" } }).query.meeting).toBe("PENDING");
    expect(() => adminEmployeesQuerySchema.parse({ query: { ...base, meeting: "LATER" } })).toThrow();
  });
});
