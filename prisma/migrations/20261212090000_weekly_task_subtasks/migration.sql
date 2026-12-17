-- Weekly task sheets become week-level projects with sub-tasks (meeting agenda style).
-- ADDITIVE ONLY: three nullable/defaulted columns, one index, one self-referencing FK.

ALTER TABLE "weekly_tasks" ADD COLUMN "parent_id" UUID;
ALTER TABLE "weekly_tasks" ADD COLUMN "assignees" TEXT;
ALTER TABLE "weekly_tasks" ADD COLUMN "sort_order" INTEGER NOT NULL DEFAULT 0;

CREATE INDEX "weekly_tasks_parent_id_idx" ON "weekly_tasks"("parent_id");

ALTER TABLE "weekly_tasks" ADD CONSTRAINT "weekly_tasks_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "weekly_tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE;
