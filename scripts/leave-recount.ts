/**
 * Leave recount + annual-leave rebuild for every employee.
 *
 *   npx tsx scripts/leave-recount.ts                 DRY RUN: read-only transaction, writes nothing to the
 *                                                    database. Writes CSV files to ./leave-recount-out/
 *   npx tsx scripts/leave-recount.ts --apply         WRITES. Take a database backup first and review the dry run.
 *   ... --employee EMP-001                           Limit to one employee code (both modes).
 *
 * What it changes (only with --apply):
 *   1. leave_request_days.day_fraction / leave_requests.number_of_days → whole or half days
 *      (weekday FULL = 1, half = 0.5, short day such as Saturday = 0.5), from each employee's CURRENT schedule.
 *   2. Annual leave buckets, ledger and allocations are rebuilt by replaying leave in date order:
 *      16, 16, 17, 17, 18 … per year, oldest year used first, only two leave years open
 *      (a year's leftover expires when the grant two years later arrives). Manual adjustments are kept.
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/database/prisma.js";
import {
  addCalendarYearsUtc,
  remainingOf,
  round2,
  simulateAnnualLeave,
  todayInZone,
  ymd,
  type SimResult
} from "../src/modules/leave/annual-leave.policy.js";
import { annualLeaveService, loadReplayInput } from "../src/modules/leave/annual-leave.service.js";
import { leaveDayValue, type LeaveDaySession } from "../src/shared/schedule-day-fraction.js";

type Db = Prisma.TransactionClient;

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const onlyCode = args.includes("--employee") ? args[args.indexOf("--employee") + 1] : undefined;
const OUT_DIR = join(process.cwd(), "leave-recount-out");
/** The previous rule kept a year open one year longer; used only to report what the 2-year rule removes. */
const OLD_OPEN_YEARS = 3;

const csv = (cells: Array<string | number | null | undefined>) =>
  cells.map((c) => `"${String(c ?? "").replaceAll('"', '""')}"`).join(",");

async function loadEmployees(db: Db, where: Prisma.EmployeeWhereInput = onlyCode ? { employeeCode: onlyCode } : {}) {
  return db.employee.findMany({
    where,
    orderBy: { employeeCode: "asc" },
    include: {
      office: { select: { timezone: true } },
      schedule: { include: { days: true } },
      leaveRequests: {
        include: { days: { orderBy: { date: "asc" } }, leaveType: { select: { name: true } } },
        orderBy: { startDate: "asc" }
      },
      annualLeaveBuckets: { orderBy: { periodStart: "asc" } }
    }
  });
}
type EmployeeRow = Awaited<ReturnType<typeof loadEmployees>>[number];

/** New day values for one employee's requests (pure; nothing written). */
function recount(employee: EmployeeRow) {
  return employee.leaveRequests.map((request) => {
    const days = request.days.map((d) => ({
      id: d.id,
      date: d.date,
      session: d.session as LeaveDaySession,
      oldFraction: round2(Number(d.dayFraction)),
      newFraction: leaveDayValue(employee.schedule, d.date, d.session as LeaveDaySession)
    }));
    const oldDays = round2(Number(request.numberOfDays));
    const newDays = days.length ? round2(days.reduce((n, d) => n + d.newFraction, 0)) : oldDays;
    return { request, days, oldDays, newDays, changed: oldDays !== newDays || days.some((d) => d.oldFraction !== d.newFraction) };
  });
}

function availableOf(rows: Array<{ status: string; remaining: number }>) {
  return round2(rows.filter((b) => b.status === "OPEN").reduce((n, b) => n + Math.max(0, b.remaining), 0));
}

async function simulate(db: Db, employee: EmployeeRow, newDaysById: Map<string, number>) {
  const zone = employee.office?.timezone ?? employee.schedule?.timezone ?? "Africa/Addis_Ababa";
  const asOf = todayInZone(zone);
  const input = await loadReplayInput(db, employee.id);
  const requests = input.requests.map((r) => ({ ...r, days: newDaysById.get(r.id) ?? r.days }));
  return { asOf, result: simulateAnnualLeave({ hire: employee.employmentStartDate, asOf, requests, adjustments: input.adjustments }) };
}

function describeYears(result: SimResult) {
  return result.buckets
    .map(
      (b) =>
        `${ymd(b.periodStart)}: ${b.status === "OPEN" ? "open" : "expired"} granted ${b.granted} used ${b.used} pending ${b.pending}` +
        ` expired ${b.expired} remaining ${b.remaining} expires ${ymd(b.expiresOn)}`
    )
    .join(" | ");
}

async function dryRun() {
  mkdirSync(OUT_DIR, { recursive: true });
  const requestLines = [csv(["employee_code", "employee", "leave_type", "status", "start", "end", "old_days", "new_days", "changed_days"])];
  const balanceLines = [
    csv([
      "employee_code",
      "employee",
      "start_date",
      "old_available",
      "new_available",
      "difference",
      "removed_by_2_year_rule",
      "unallocated_requests",
      "years"
    ])
  ];
  let changedRequests = 0;

  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
      const employees = await loadEmployees(tx);
      for (const employee of employees) {
        const name = [employee.firstName, employee.lastName].join(" ");
        const recounted = recount(employee);
        for (const r of recounted.filter((x) => x.changed)) {
          changedRequests += 1;
          const changedDays = r.days
            .filter((d) => d.oldFraction !== d.newFraction)
            .map((d) => `${ymd(d.date)} ${d.session} ${d.oldFraction}→${d.newFraction}`)
            .join("; ");
          requestLines.push(
            csv([employee.employeeCode, name, r.request.leaveType.name, r.request.status, ymd(r.request.startDate), ymd(r.request.endDate), r.oldDays, r.newDays, changedDays])
          );
        }
        const { asOf, result } = await simulate(tx, employee, new Map(recounted.map((r) => [r.request.id, r.newDays])));
        const oldAvailable = availableOf(
          employee.annualLeaveBuckets.map((b) => ({
            status: b.status,
            remaining: remainingOf({
              grantedDays: Number(b.grantedDays),
              usedDays: Number(b.usedDays),
              pendingDays: Number(b.pendingDays),
              expiredDays: Number(b.expiredDays)
            })
          }))
        );
        const newAvailable = availableOf(result.buckets);
        const removedByRule = round2(
          result.buckets
            .filter((b) => b.status === "EXPIRED" && addCalendarYearsUtc(b.periodStart, OLD_OPEN_YEARS) > asOf)
            .reduce((n, b) => n + b.expired, 0)
        );
        balanceLines.push(
          csv([
            employee.employeeCode,
            name,
            ymd(employee.employmentStartDate),
            oldAvailable,
            newAvailable,
            round2(newAvailable - oldAvailable),
            removedByRule,
            result.unallocated.length,
            describeYears(result)
          ])
        );
      }
      console.log(`Employees: ${employees.length}. Leave requests that change: ${changedRequests}.`);
    },
    { timeout: 10 * 60_000, maxWait: 30_000 }
  );

  writeFileSync(join(OUT_DIR, "requests.csv"), requestLines.join("\n"), "utf8");
  writeFileSync(join(OUT_DIR, "balances.csv"), balanceLines.join("\n"), "utf8");
  console.log(`DRY RUN only, nothing was written to the database. Review:\n  ${join(OUT_DIR, "requests.csv")}\n  ${join(OUT_DIR, "balances.csv")}`);
}

async function apply() {
  const employees = await prisma.employee.findMany({
    where: onlyCode ? { employeeCode: onlyCode } : {},
    orderBy: { employeeCode: "asc" },
    select: { id: true, employeeCode: true }
  });
  let ok = 0;
  let failed = 0;
  for (const listed of employees) {
    try {
      await prisma.$transaction(
        async (tx) => {
          const [employee] = await loadEmployees(tx, { id: listed.id });
          if (!employee) return;
          for (const r of recount(employee).filter((x) => x.changed)) {
            for (const d of r.days.filter((x) => x.oldFraction !== x.newFraction)) {
              await tx.leaveRequestDay.update({ where: { id: d.id }, data: { dayFraction: d.newFraction } });
            }
            if (r.oldDays !== r.newDays) {
              await tx.leaveRequest.update({ where: { id: r.request.id }, data: { numberOfDays: r.newDays } });
            }
          }
          await annualLeaveService.rebuild(tx, employee.id);
        },
        { timeout: 60_000 }
      );
      ok += 1;
      console.log(`ok ${listed.employeeCode}`);
    } catch (error) {
      failed += 1;
      console.error(`fail ${listed.employeeCode}`, error);
    }
  }
  console.log(`Leave recount applied. ok=${ok} failed=${failed}`);
}

(APPLY ? apply() : dryRun())
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
