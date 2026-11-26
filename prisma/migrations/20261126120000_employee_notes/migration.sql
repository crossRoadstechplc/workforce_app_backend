-- Private employee notes: visible only to the admin who wrote them.
-- ADDITIVE ONLY: one new table. Title and description are stored AES-256-GCM encrypted
-- (author user id bound as AAD); note_date stays plain for sorting.

-- CreateTable
CREATE TABLE "employee_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organization_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "author_user_id" UUID NOT NULL,
    "note_date" DATE NOT NULL,
    "title_encrypted" TEXT,
    "description_encrypted" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employee_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "employee_notes_employee_id_author_user_id_note_date_idx" ON "employee_notes"("employee_id", "author_user_id", "note_date");
CREATE INDEX "employee_notes_organization_id_idx" ON "employee_notes"("organization_id");

-- AddForeignKey
ALTER TABLE "employee_notes" ADD CONSTRAINT "employee_notes_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "employee_notes" ADD CONSTRAINT "employee_notes_employee_id_fkey" FOREIGN KEY ("employee_id") REFERENCES "employees"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "employee_notes" ADD CONSTRAINT "employee_notes_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
