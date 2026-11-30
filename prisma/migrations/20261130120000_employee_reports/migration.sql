-- Per-employee reports (date-range snapshot rendered to PDF on the client).
-- ADDITIVE ONLY: one new enum value, one new table, two permissions.

-- New notification type
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'EMPLOYEE_REPORT_ISSUED';

-- CreateTable
CREATE TABLE "employee_reports" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "number" SERIAL NOT NULL,
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "created_by_user_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "remarks" TEXT,
    "snapshot" JSONB NOT NULL,
    "viewed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_reports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "employee_reports_number_key" ON "employee_reports"("number");
CREATE INDEX "employee_reports_employee_id_created_at_idx" ON "employee_reports"("employee_id", "created_at");
CREATE INDEX "employee_reports_organization_id_created_at_idx" ON "employee_reports"("organization_id", "created_at");

-- AddForeignKey
ALTER TABLE "employee_reports" ADD CONSTRAINT "employee_reports_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_reports" ADD CONSTRAINT "employee_reports_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "employee_reports" ADD CONSTRAINT "employee_reports_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Permissions
INSERT INTO "permissions" ("id", "code", "created_at")
VALUES
  (gen_random_uuid(), 'employee_report.manage', CURRENT_TIMESTAMP),
  (gen_random_uuid(), 'employee_report.view_own', CURRENT_TIMESTAMP)
ON CONFLICT ("code") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "created_at")
SELECT r.id, p.id, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p.code = 'employee_report.manage'
WHERE r.name IN ('ORG_ADMIN', 'ADMIN', 'OFFICE_ADMIN')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;

INSERT INTO "role_permissions" ("role_id", "permission_id", "created_at")
SELECT r.id, p.id, CURRENT_TIMESTAMP
FROM "roles" r
JOIN "permissions" p ON p.code = 'employee_report.view_own'
WHERE r.name IN ('EMPLOYEE', 'ORG_ADMIN', 'ADMIN')
ON CONFLICT ("role_id", "permission_id") DO NOTHING;
