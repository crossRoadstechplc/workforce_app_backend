import { prisma } from "../../database/prisma.js";
import { AppError } from "../../shared/errors/app-error.js";
import type { AuditContext } from "../../shared/audit.js";
import { decryptText, encryptText } from "../../shared/crypto.js";
import { pageMeta, pagination } from "../../shared/pagination.js";
import { assertSameOrganization } from "../../shared/tenancy.js";
import { assertOfficeInScope, type OfficeScope } from "../../shared/office-scope.js";
import { formatWorkDateKey, todayWorkDateKey, workDateFromKey } from "../../shared/work-date.js";

/**
 * Private employee notes. A note is visible ONLY to the admin who wrote it:
 * every query filters by authorUserId, and title/description are encrypted with the
 * author's user id bound as AAD. Audit logs record ids and dates only, never content.
 */

const DEFAULT_TIMEZONE = "Africa/Addis_Ababa";

export type EmployeeNoteInput = {
  title?: string | null;
  description: string;
  noteDate?: string;
};

type NoteRow = {
  id: string;
  employeeId: string;
  authorUserId: string;
  noteDate: Date;
  titleEncrypted: string | null;
  descriptionEncrypted: string;
  createdAt: Date;
  updatedAt: Date;
};

function aadFor(authorUserId: string, employeeId: string) {
  return `employee-note:${authorUserId}:${employeeId}`;
}

function encryptOptional(value: string | null | undefined, aad: string) {
  const trimmed = value?.trim();
  return trimmed ? encryptText(trimmed, aad) : null;
}

function mapNote(row: NoteRow) {
  const aad = aadFor(row.authorUserId, row.employeeId);
  return {
    id: row.id,
    employeeId: row.employeeId,
    noteDate: formatWorkDateKey(row.noteDate),
    title: row.titleEncrypted ? decryptText(row.titleEncrypted, aad) : null,
    description: decryptText(row.descriptionEncrypted, aad),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt
  };
}

async function requireEmployeeInScope(organizationId: string, employeeId: string, scope: OfficeScope) {
  const employee = await prisma.employee.findUnique({
    where: { id: employeeId },
    select: { id: true, organizationId: true, officeId: true, office: { select: { timezone: true } } }
  });
  if (!employee) throw new AppError(404, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertSameOrganization(employee.organizationId, organizationId, "EMPLOYEE_NOT_FOUND", "Employee not found");
  assertOfficeInScope(scope, employee.officeId, "You do not manage this employee's office");
  return employee;
}

/** Only the author can load their own note; anyone else gets 404 (no existence leak). */
async function requireOwnNote(employeeId: string, noteId: string, authorUserId: string) {
  const note = await prisma.employeeNote.findFirst({ where: { id: noteId, employeeId, authorUserId } });
  if (!note) throw new AppError(404, "EMPLOYEE_NOTE_NOT_FOUND", "Note not found");
  return note;
}

async function logAudit(action: string, noteId: string, employeeId: string, noteDate: Date, audit: AuditContext) {
  await prisma.auditLog.create({
    data: {
      actorUserId: audit.actorUserId,
      action,
      entityType: "EmployeeNote",
      entityId: noteId,
      newValues: { employeeId, noteDate: formatWorkDateKey(noteDate) },
      ipAddress: audit.ipAddress,
      userAgent: audit.userAgent
    }
  });
}

export const employeeNoteService = {
  async list(
    organizationId: string,
    employeeId: string,
    authorUserId: string,
    input: { page: number; pageSize: number },
    scope: OfficeScope
  ) {
    await requireEmployeeInScope(organizationId, employeeId, scope);
    const where = { employeeId, authorUserId };
    const [items, total] = await prisma.$transaction([
      prisma.employeeNote.findMany({
        where,
        orderBy: [{ noteDate: "desc" }, { createdAt: "desc" }],
        ...pagination(input)
      }),
      prisma.employeeNote.count({ where })
    ]);
    return { items: items.map(mapNote), meta: pageMeta(input.page, input.pageSize, total) };
  },

  /**
   * The author's own notes dated within [from, to] (YYYY-MM-DD, inclusive), oldest first.
   * Callers must have already checked org/office scope. Used by the admin copy of employee reports.
   */
  async listForAuthorInRange(employeeId: string, authorUserId: string, from: string, to: string) {
    const rows = await prisma.employeeNote.findMany({
      where: { employeeId, authorUserId, noteDate: { gte: workDateFromKey(from), lte: workDateFromKey(to) } },
      orderBy: [{ noteDate: "asc" }, { createdAt: "asc" }],
      take: 200
    });
    return rows.map(mapNote);
  },

  async create(organizationId: string, employeeId: string, input: EmployeeNoteInput, audit: AuditContext, scope: OfficeScope) {
    const employee = await requireEmployeeInScope(organizationId, employeeId, scope);
    const authorUserId = audit.actorUserId;
    const aad = aadFor(authorUserId, employeeId);
    const noteDate = workDateFromKey(input.noteDate ?? todayWorkDateKey(employee.office?.timezone ?? DEFAULT_TIMEZONE));
    const created = await prisma.employeeNote.create({
      data: {
        organizationId,
        employeeId,
        authorUserId,
        noteDate,
        titleEncrypted: encryptOptional(input.title, aad),
        descriptionEncrypted: encryptText(input.description.trim(), aad)
      }
    });
    await logAudit("EMPLOYEE_NOTE_CREATED", created.id, employeeId, created.noteDate, audit);
    return mapNote(created);
  },

  async update(
    organizationId: string,
    employeeId: string,
    noteId: string,
    input: Partial<EmployeeNoteInput>,
    audit: AuditContext,
    scope: OfficeScope
  ) {
    await requireEmployeeInScope(organizationId, employeeId, scope);
    const authorUserId = audit.actorUserId;
    await requireOwnNote(employeeId, noteId, authorUserId);
    const aad = aadFor(authorUserId, employeeId);
    const updated = await prisma.employeeNote.update({
      where: { id: noteId },
      data: {
        ...(input.noteDate !== undefined ? { noteDate: workDateFromKey(input.noteDate) } : {}),
        ...(input.title !== undefined ? { titleEncrypted: encryptOptional(input.title, aad) } : {}),
        ...(input.description !== undefined ? { descriptionEncrypted: encryptText(input.description.trim(), aad) } : {})
      }
    });
    await logAudit("EMPLOYEE_NOTE_UPDATED", noteId, employeeId, updated.noteDate, audit);
    return mapNote(updated);
  },

  async remove(organizationId: string, employeeId: string, noteId: string, audit: AuditContext, scope: OfficeScope) {
    await requireEmployeeInScope(organizationId, employeeId, scope);
    const current = await requireOwnNote(employeeId, noteId, audit.actorUserId);
    await prisma.employeeNote.delete({ where: { id: noteId } });
    await logAudit("EMPLOYEE_NOTE_DELETED", noteId, employeeId, current.noteDate, audit);
    return { id: noteId, deleted: true };
  }
};
