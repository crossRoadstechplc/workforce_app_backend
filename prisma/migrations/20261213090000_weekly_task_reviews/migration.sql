-- Weekly meeting review per employee per week (direct supervisor or admin).
-- ADDITIVE ONLY: one enum, one table.

CREATE TYPE "WeeklyMeetingStatus" AS ENUM ('DONE', 'PARTIAL', 'NOT_DONE');

CREATE TABLE "weekly_task_reviews" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "week_start" DATE NOT NULL,
    "status" "WeeklyMeetingStatus" NOT NULL,
    "general_note" TEXT,
    "private_note" TEXT,
    "reviewed_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "weekly_task_reviews_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "weekly_task_reviews_employee_id_week_start_key" ON "weekly_task_reviews"("employee_id", "week_start");
CREATE INDEX "weekly_task_reviews_organization_id_week_start_idx" ON "weekly_task_reviews"("organization_id", "week_start");

ALTER TABLE "weekly_task_reviews" ADD CONSTRAINT "weekly_task_reviews_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "weekly_task_reviews" ADD CONSTRAINT "weekly_task_reviews_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "weekly_task_reviews" ADD CONSTRAINT "weekly_task_reviews_reviewed_by_user_id_fkey" FOREIGN KEY ("reviewed_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
