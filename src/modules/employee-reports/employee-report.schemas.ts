import { z } from "zod";

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const remarks = z.string().trim().max(2000).optional().nullable();
const range = { from: dateKey, to: dateKey, remarks };
const toAfterFrom = (v: { from: string; to: string }) => v.to >= v.from;
const rangeMessage = { message: "'to' must be on or after 'from'", path: ["to"] };

/** Max employees per bulk call; the admin portal sends larger selections in chunks of this size. */
export const BULK_CHUNK_MAX = 10;

export const createReportSchema = z.object({
  body: z.object({ employeeId: z.string().uuid(), ...range }).refine(toAfterFrom, rangeMessage)
});

export const bulkCreateReportSchema = z.object({
  body: z
    .object({ employeeIds: z.array(z.string().uuid()).min(1).max(BULK_CHUNK_MAX), ...range })
    .refine(toAfterFrom, rangeMessage)
});

export const listReportSchema = z.object({
  query: z.object({
    employeeId: z.string().uuid().optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(10)
  })
});

export const myReportListSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(20)
  })
});

export const reportIdSchema = z.object({ params: z.object({ id: z.string().uuid() }) });
