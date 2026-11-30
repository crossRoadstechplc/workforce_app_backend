import type { RequestHandler } from "express";
import { auditContextFromRequest } from "../../shared/audit.js";
import { getOfficeScope } from "../../shared/office-scope.js";
import { requireOrganizationId } from "../../shared/tenancy.js";
import { employeeReportService } from "./employee-report.service.js";

type Validated = { body?: any; query?: any; params?: any };
const v = (req: unknown) => ((req as { validated?: Validated }).validated ?? {}) as Validated;

export const createReport: RequestHandler = async (req, res, next) => {
  try {
    const { employeeId, from, to, remarks } = v(req).body;
    const data = await employeeReportService.create(
      requireOrganizationId(req.auth),
      employeeId,
      { from, to, remarks },
      auditContextFromRequest(req),
      getOfficeScope(req.auth)
    );
    res.status(data.deduplicated ? 200 : 201).json({ data });
  } catch (e) {
    next(e);
  }
};

/** Admin-only draft: nothing is stored and the employee is not notified. */
export const previewReport: RequestHandler = async (req, res, next) => {
  try {
    const { employeeId, from, to, remarks } = v(req).body;
    const data = await employeeReportService.preview(
      requireOrganizationId(req.auth),
      employeeId,
      { from, to, remarks },
      req.auth!.userId,
      getOfficeScope(req.auth)
    );
    res.json({ data });
  } catch (e) {
    next(e);
  }
};

export const bulkCreateReports: RequestHandler = async (req, res, next) => {
  try {
    const { employeeIds, from, to, remarks } = v(req).body;
    const results = await employeeReportService.createMany(
      requireOrganizationId(req.auth),
      employeeIds,
      { from, to, remarks },
      auditContextFromRequest(req),
      getOfficeScope(req.auth)
    );
    res.json({ data: { results } });
  } catch (e) {
    next(e);
  }
};

export const listReports: RequestHandler = async (req, res, next) => {
  try {
    res.json({ data: await employeeReportService.list(requireOrganizationId(req.auth), v(req).query, getOfficeScope(req.auth)) });
  } catch (e) {
    next(e);
  }
};

export const getReport: RequestHandler = async (req, res, next) => {
  try {
    const data = await employeeReportService.getForAdmin(
      requireOrganizationId(req.auth),
      v(req).params.id,
      req.auth!.userId,
      getOfficeScope(req.auth)
    );
    res.json({ data });
  } catch (e) {
    next(e);
  }
};

export const deleteReport: RequestHandler = async (req, res, next) => {
  try {
    const data = await employeeReportService.remove(
      requireOrganizationId(req.auth),
      v(req).params.id,
      auditContextFromRequest(req),
      getOfficeScope(req.auth)
    );
    res.json({ data });
  } catch (e) {
    next(e);
  }
};

export const listMyReports: RequestHandler = async (req, res, next) => {
  try {
    res.json({ data: await employeeReportService.listMine(req.auth!.userId, v(req).query) });
  } catch (e) {
    next(e);
  }
};

export const getMyReport: RequestHandler = async (req, res, next) => {
  try {
    res.json({ data: await employeeReportService.getMine(req.auth!.userId, v(req).params.id) });
  } catch (e) {
    next(e);
  }
};
