import { describe, expect, it } from "vitest";
import { buildEmployeeReportSnapshot, scheduleSummary, serviceLength, type RawSchedule, type SnapshotInput } from "./snapshot.js";

const schedule: RawSchedule = {
  name: "Standard",
  checkInTime: "08:30",
  checkOutTime: "17:30",
  lateGraceMinutes: 10,
  workingDays: [1, 2, 3, 4, 5],
  days: []
};

function ts(date: string, extra: Partial<SnapshotInput["timesheets"][number]> = {}): SnapshotInput["timesheets"][number] {
  return {
    workDate: date,
    actualCheckIn: new Date(`${date}T05:30:00.000Z`),
    actualCheckOut: new Date(`${date}T14:30:00.000Z`),
    workedMinutes: 540,
    lateMinutes: 0,
    earlyCheckoutMinutes: 0,
    overtimeMinutes: 0,
    isLate: false,
    isOpen: false,
    isMissingCheckout: false,
    timezone: "Africa/Addis_Ababa",
    lateReason: null,
    worksheetStatus: null,
    corrections: [],
    ...extra
  };
}

function base(overrides: Partial<SnapshotInput> = {}): SnapshotInput {
  // 2026-11-02 is a Monday; range covers Mon 2 .. Sun 8.
  return {
    generatedAt: new Date("2026-11-30T10:00:00.000Z"),
    from: "2026-11-02",
    to: "2026-11-08",
    organizationName: "Acme",
    remarks: null,
    employee: {
      employeeCode: "E001",
      firstName: "Abebe",
      middleName: null,
      lastName: "Kebede",
      email: "a@example.com",
      phone: null,
      jobTitle: "Engineer",
      status: "ACTIVE",
      employmentStartDate: "2023-07-15",
      department: "IT",
      office: "HQ",
      officeTimezone: "Africa/Addis_Ababa",
      supervisor: null,
      schedule
    },
    timesheets: [],
    leaveRequests: [],
    correctionRequests: [],
    holidayDates: [],
    annual: null,
    ...overrides
  };
}

describe("buildEmployeeReportSnapshot", () => {
  it("classifies present, late, leave, holiday, absent and off days", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        timesheets: [
          ts("2026-11-02"),
          ts("2026-11-03", { isLate: true, lateMinutes: 25, lateReason: { reasonType: "TRAFFIC", reasonDescription: null } })
        ],
        leaveRequests: [
          {
            type: "Sick",
            code: "SICK",
            tracksBalance: false,
            startDate: "2026-11-04",
            endDate: "2026-11-04",
            numberOfDays: 1,
            reason: "Flu",
            status: "APPROVED",
            decisionReason: null,
            days: [{ date: "2026-11-04", session: "FULL", dayFraction: 1 }]
          }
        ],
        holidayDates: ["2026-11-05"]
      })
    );
    const states = snap.worksheet.map((r) => r.state);
    expect(states).toEqual(["PRESENT", "LATE", "LEAVE", "HOLIDAY", "ABSENT", "OFF", "OFF"]);
    expect(snap.attendance).toMatchObject({
      workingDays: 5,
      presentDays: 2,
      absentDays: 1,
      lateDays: 1,
      lateMinutes: 25,
      holidayDays: 1,
      leaveDays: 1
    });
    // expected = 5 - 1 holiday - 1 leave = 3; minus 1 absent and 25/540 late -> 65.12%
    expect(snap.attendance.expectedDays).toBe(3);
    expect(snap.attendance.attendanceRate).toBeCloseTo(65.12, 2);
    expect(snap.worksheet[1].lateReason).toBe("TRAFFIC");
    expect(snap.worksheet[1].note).toBe("TRAFFIC");
    expect(snap.worksheet[0].checkIn).toBe("08:30");
    expect(snap.attendance.approvedLeaves).toHaveLength(1);
  });

  it("counts half-day leave fractions and keeps the day present when checked in", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        timesheets: [ts("2026-11-02")],
        leaveRequests: [
          {
            type: "Annual",
            code: "ANNUAL",
            tracksBalance: true,
            startDate: "2026-11-02",
            endDate: "2026-11-02",
            numberOfDays: 0.5,
            reason: "Appointment",
            status: "APPROVED",
            decisionReason: null,
            days: [{ date: "2026-11-02", session: "AFTERNOON", dayFraction: 0.5 }]
          }
        ]
      })
    );
    expect(snap.worksheet[0].state).toBe("PRESENT");
    expect(snap.attendance.leaveDays).toBe(0.5);
    expect(snap.leave.byType).toEqual([
      { type: "Annual", code: "ANNUAL", tracksBalance: true, takenInRange: 0.5, takenThisYear: 0.5 }
    ]);
  });

  it("ignores pending leave for day state but counts it in requestsInRange", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        leaveRequests: [
          {
            type: "Annual",
            code: "ANNUAL",
            tracksBalance: true,
            startDate: "2026-11-02",
            endDate: "2026-11-02",
            numberOfDays: 1,
            reason: "x",
            status: "PENDING",
            decisionReason: null,
            days: []
          }
        ]
      })
    );
    expect(snap.worksheet[0].state).toBe("ABSENT");
    expect(snap.leave.requestsInRange.pending).toBe(1);
  });

  it("merges admin edits and employee correction requests sorted by date", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        timesheets: [ts("2026-11-03", { corrections: [{ createdAt: new Date(), reason: "Forgot checkout" }] })],
        correctionRequests: [
          { workDate: "2026-11-02", session: "FULL", status: "APPROVED", employeeNote: "Phone died", adminNote: "OK" }
        ]
      })
    );
    expect(snap.attendance.corrections.map((c) => [c.date, c.kind])).toEqual([
      ["2026-11-02", "REQUEST"],
      ["2026-11-03", "ADMIN_EDIT"]
    ]);
  });
});

describe("attendance rate v2", () => {
  // Mon–Fri 08:00–16:00 (480 min) and Sat 08:00–12:00 (half day, weight 0.5).
  const halfSaturday: RawSchedule = {
    ...schedule,
    checkInTime: "08:00",
    checkOutTime: "16:00",
    workingDays: [1, 2, 3, 4, 5, 6],
    days: [
      ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, checkInTime: "08:00", checkOutTime: "16:00" })),
      { weekday: 6, checkInTime: "08:00", checkOutTime: "12:00" }
    ]
  };
  const week = ["2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06"];

  it("weights half days and only penalises absence and late minutes", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        employee: { ...base().employee, schedule: halfSaturday },
        // Present all weekdays, 60 min late once, missing checkout once (ignored), absent Saturday.
        timesheets: week.map((d, i) =>
          ts(d, {
            isLate: i === 0,
            lateMinutes: i === 0 ? 60 : 0,
            isMissingCheckout: i === 1,
            worksheetDescription: i === 2 ? "  Prepared IQA plans  " : null
          })
        )
      })
    );
    // expected = 5 + 0.5 = 5.5; penalty = 0.5 (Sat absent) + 60/480 = 0.625 -> 4.875 / 5.5 = 88.64%
    expect(snap.attendance.dayMinutes).toBe(480);
    expect(snap.attendance.expectedDays).toBe(5.5);
    expect(snap.attendance.absentWeight).toBe(0.5);
    expect(snap.attendance.attendanceRate).toBeCloseTo(88.64, 2);
    expect(snap.worksheet[2].description).toBe("Prepared IQA plans");
    expect(snap.worksheet[5].state).toBe("ABSENT");
  });

  it("gives 100% with perfect attendance and excludes approved leave from expected work", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        timesheets: week.slice(0, 4).map((d) => ts(d)),
        leaveRequests: [
          {
            type: "Annual",
            code: "ANNUAL",
            tracksBalance: true,
            startDate: "2026-11-06",
            endDate: "2026-11-06",
            numberOfDays: 1,
            reason: "Trip",
            status: "APPROVED",
            decisionReason: null,
            days: [{ date: "2026-11-06", session: "FULL", dayFraction: 1 }]
          }
        ]
      })
    );
    expect(snap.attendance.expectedDays).toBe(4);
    expect(snap.attendance.attendanceRate).toBe(100);
  });
});

describe("snapshot v3", () => {
  // Dawit's real schedule: Mon–Fri 08:00–17:00, Sat 09:00–12:00 (stored Saturday morning leave = 0.17).
  const normalTime: RawSchedule = {
    name: "Normal Time",
    checkInTime: "08:00",
    checkOutTime: "17:00",
    lateGraceMinutes: 15,
    workingDays: [1, 2, 3, 4, 5, 6],
    days: [
      ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, checkInTime: "08:00", checkOutTime: "17:00" })),
      { weekday: 6, checkInTime: "09:00", checkOutTime: "12:00" }
    ]
  };
  const leave = (days: { date: string; session: string; dayFraction: number }[]) => ({
    type: "Annual Leave",
    code: "ANNUAL",
    tracksBalance: true,
    startDate: days[0]!.date,
    endDate: days[days.length - 1]!.date,
    numberOfDays: days.reduce((n, d) => n + d.dayFraction, 0),
    reason: "Rest",
    status: "APPROVED",
    decisionReason: null,
    days
  });

  it("counts leave days as FULL = 1 and half sessions = 0.5 (not schedule fractions)", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        from: "2026-11-02",
        to: "2026-11-07",
        employee: { ...base().employee, schedule: normalTime },
        leaveRequests: [
          leave([
            { date: "2026-11-02", session: "FULL", dayFraction: 1 },
            { date: "2026-11-03", session: "FULL", dayFraction: 1 },
            { date: "2026-11-07", session: "MORNING", dayFraction: 0.17 }
          ])
        ],
        timesheets: [ts("2026-11-04"), ts("2026-11-05"), ts("2026-11-06")]
      })
    );
    expect(snap.attendance.leaveDays).toBe(2.5);
    expect(snap.attendance.leaveFullDays).toBe(2);
    expect(snap.attendance.leaveHalfDays).toBe(1);
    expect(snap.attendance.approvedLeaves[0]!.days).toBe(2.5);
    expect(snap.leave.byType[0]!.takenInRange).toBe(2.5);
    expect(snap.worksheet[5]!.leaveSession).toBe("MORNING");
    // Attendance % still uses the stored schedule-weighted fractions: nothing absent, nothing late.
    expect(snap.attendance.attendanceRate).toBe(100);
  });

  it("counts a full-day leave on the short Saturday as 0.5", () => {
    const snap = buildEmployeeReportSnapshot(
      base({
        from: "2026-11-02",
        to: "2026-11-07",
        employee: { ...base().employee, schedule: normalTime },
        leaveRequests: [
          leave([
            { date: "2026-11-06", session: "FULL", dayFraction: 1 },
            { date: "2026-11-07", session: "FULL", dayFraction: 0.5 }
          ])
        ],
        timesheets: [ts("2026-11-02"), ts("2026-11-03"), ts("2026-11-04"), ts("2026-11-05")]
      })
    );
    expect(snap.attendance.leaveDays).toBe(1.5);
    expect(snap.leave.byType[0]!.takenInRange).toBe(1.5);
  });

  it("measures early check-in from the schedule and overtime only on real checkouts", () => {
    const at = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00.000Z`);
    const day = (date: string, extra: Partial<SnapshotInput["timesheets"][number]>) =>
      ts(date, { scheduledCheckIn: at(date, "05:00"), scheduledCheckOut: at(date, "14:00"), ...extra });
    const snap = buildEmployeeReportSnapshot(
      base({
        timesheets: [
          // 63 min early, 19 min after end, employee checkout -> counts both.
          day("2026-11-02", { actualCheckIn: at("2026-11-02", "03:57"), actualCheckOut: at("2026-11-02", "14:19"), checkOutSource: "EMPLOYEE" }),
          // Missing checkout with a late system time -> early counts, overtime ignored.
          day("2026-11-03", { actualCheckIn: at("2026-11-03", "04:39"), actualCheckOut: at("2026-11-03", "17:36"), isMissingCheckout: true }),
          // System auto-checkout -> overtime ignored.
          day("2026-11-04", { actualCheckIn: at("2026-11-04", "05:10"), actualCheckOut: at("2026-11-04", "19:00"), checkOutSource: "SYSTEM" }),
          // Still open today.
          day("2026-11-05", { actualCheckIn: at("2026-11-05", "04:33"), actualCheckOut: null, isOpen: true })
        ]
      })
    );
    expect(snap.attendance.earlyCheckinMinutes).toBe(63 + 21 + 27);
    expect(snap.attendance.overtimeMinutes).toBe(19);
    expect(snap.worksheet[0]!.earlyCheckinMinutes).toBe(63);
    expect(snap.worksheet[1]!.overtimeMinutes).toBe(0);
  });

  it("is always prepared by the Workforce System", () => {
    expect(buildEmployeeReportSnapshot(base()).createdBy.name).toBe("Workforce System");
    expect(buildEmployeeReportSnapshot(base()).version).toBe(3);
  });
});

describe("helpers", () => {
  it("summarises schedules by grouping equal weekdays", () => {
    expect(scheduleSummary(schedule)).toBe("Mon–Fri 08:30–17:30");
    expect(
      scheduleSummary({
        ...schedule,
        days: [
          ...[1, 2, 3, 4, 5].map((weekday) => ({ weekday, checkInTime: null, checkOutTime: null })),
          { weekday: 6, checkInTime: "08:30", checkOutTime: "12:30" }
        ]
      })
    ).toBe("Mon–Fri 08:30–17:30 · Sat 08:30–12:30");
  });

  it("computes service length at range end", () => {
    expect(serviceLength("2023-07-15", "2026-11-08")).toMatchObject({ years: 3, months: 3 });
    expect(serviceLength("2027-01-01", "2026-11-08").years).toBe(0);
  });
});
