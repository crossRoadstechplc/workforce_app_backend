-- Weekly task sheets (replaces the external Task Tracker hand-off for day-to-day task reporting).
-- ADDITIVE ONLY: three enums, two tables, two permissions. tt_* tables are untouched.

-- CreateEnum
CREATE TYPE "WeeklyTaskStatus" AS ENUM ('PLANNED', 'IN_PROGRESS', 'DONE', 'BLOCKED');
CREATE TYPE "WeeklyTaskPriority" AS ENUM ('LOW', 'MEDIUM', 'HIGH');
CREATE TYPE "WeeklyTaskLogAction" AS ENUM ('CREATED', 'UPDATED', 'DELETED', 'RESTORED');

-- CreateTable
CREATE TABLE "weekly_tasks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "work_date" DATE NOT NULL,
    "week_start" DATE NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "category" TEXT,
    "status" "WeeklyTaskStatus" NOT NULL DEFAULT 'PLANNED',
    "priority" "WeeklyTaskPriority" NOT NULL DEFAULT 'MEDIUM',
    "planned_hours" DECIMAL(5,2),
    "actual_hours" DECIMAL(5,2),
    "remarks" TEXT,
    "is_late_entry" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    "deleted_at" TIMESTAMPTZ(6),
    "deleted_by_user_id" UUID,

    CONSTRAINT "weekly_tasks_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "weekly_task_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "action" "WeeklyTaskLogAction" NOT NULL,
    "changes" JSONB,
    "snapshot" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "weekly_task_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "weekly_tasks_employee_id_week_start_idx" ON "weekly_tasks"("employee_id", "week_start");
CREATE INDEX "weekly_tasks_employee_id_work_date_idx" ON "weekly_tasks"("employee_id", "work_date");
CREATE INDEX "weekly_tasks_organization_id_work_date_idx" ON "weekly_tasks"("organization_id", "work_date");
CREATE INDEX "weekly_task_logs_employee_id_created_at_idx" ON "weekly_task_logs"("employee_id", "created_at");
CREATE INDEX "weekly_task_logs_organization_id_created_at_idx" ON "weekly_task_logs"("organization_id", "created_at");
CREATE INDEX "weekly_task_logs_task_id_idx" ON "weekly_task_logs"("task_id");

-- AddForeignKey
ALTER TABLE "weekly_tasks" ADD CONSTRAINT "weekly_tasks_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "weekly_tasks" ADD CONSTRAINT "weekly_tasks_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weekly_task_logs" ADD CONSTRAINT "weekly_task_logs_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "weekly_task_logs" ADD CONSTRAINT "weekly_task_logs_task_id_fkey" FOREIGN KEY ("task_id") REFERENCES "weekly_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weekly_task_logs" ADD CONSTRAINT "weekly_task_logs_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weekly_task_logs" ADD CONSTRAINT "weekly_task_logs_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Permissions
INSERT INTO "permissions" ("id", "code", "created_at")
VALUES
  (gen_random_uuid(), 'weekly_task.manage_own', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'weekly_task.view_all', CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "created_at")
SELECT r.id, p.id, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p.code = 'weekly_task.manage_own'
WHERE r.name IN ('EMPLOYEE', 'ORG_ADMIN', 'ADMIN')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "created_at")
SELECT r.id, p.id, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p.code = 'weekly_task.view_all'
WHERE r.name IN ('ORG_ADMIN', 'ADMIN', 'OFFICE_ADMIN')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
