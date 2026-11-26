import { Router } from "express";
import { authenticate, requireNormalSession, requireOrgContext, requirePermission } from "../../middleware/authenticate.js";
import {
  changeEmployeeStatus,
  createAdminEmergencyContact,
  createEmployee,
  createEmployeeNote,
  createMyEmergencyContact,
  deleteAdminEmergencyContact,
  deleteEmployeeNote,
  deleteMyEmergencyContact,
  getEmployee,
  listEmployeeNotes,
  listEmployees,
  listMyEmergencyContacts,
  resetEmployeePassword,
  updateAdminEmergencyContact,
  updateEmployee,
  updateEmployeeNote,
  updateMyEmergencyContact
} from "./employee.controller.js";
import { createEmployeeInvite } from "../invites/invite.controller.js";
import { adjustEmployeeLeaveBalance, employeeLeaveBalance } from "../leave/leave.controller.js";
import { validate } from "../../shared/validate.js";
import { adjustLeaveBalanceSchema, employeeLeaveBalanceSchema } from "../leave/leave.schemas.js";

export const employeeRouter = Router();
employeeRouter.use(authenticate, requireNormalSession);
employeeRouter.get("/me/emergency-contacts", listMyEmergencyContacts);
employeeRouter.post("/me/emergency-contacts", createMyEmergencyContact);
employeeRouter.patch("/me/emergency-contacts/:contactId", updateMyEmergencyContact);
employeeRouter.delete("/me/emergency-contacts/:contactId", deleteMyEmergencyContact);

export const employeeAdminRouter = Router();
employeeAdminRouter.use(authenticate, requireNormalSession, requireOrgContext);
employeeAdminRouter.post("/", requirePermission("employee.create"), createEmployee);
employeeAdminRouter.post("/invites", requirePermission("employee.create"), createEmployeeInvite);
employeeAdminRouter.get("/", requirePermission("employee.view"), listEmployees);
employeeAdminRouter.get("/:employeeId/leave-balance", requirePermission("leave.view_all"), validate(employeeLeaveBalanceSchema), employeeLeaveBalance);
employeeAdminRouter.post("/:employeeId/leave-balance/adjust", requirePermission("leave.approve"), validate(adjustLeaveBalanceSchema), adjustEmployeeLeaveBalance);
employeeAdminRouter.post("/:employeeId/emergency-contacts", requirePermission("employee.update"), createAdminEmergencyContact);
employeeAdminRouter.patch("/:employeeId/emergency-contacts/:contactId", requirePermission("employee.update"), updateAdminEmergencyContact);
employeeAdminRouter.delete("/:employeeId/emergency-contacts/:contactId", requirePermission("employee.update"), deleteAdminEmergencyContact);
employeeAdminRouter.get("/:employeeId/notes", requirePermission("employee.view"), listEmployeeNotes);
employeeAdminRouter.post("/:employeeId/notes", requirePermission("employee.view"), createEmployeeNote);
employeeAdminRouter.patch("/:employeeId/notes/:noteId", requirePermission("employee.view"), updateEmployeeNote);
employeeAdminRouter.delete("/:employeeId/notes/:noteId", requirePermission("employee.view"), deleteEmployeeNote);
employeeAdminRouter.get("/:employeeId", requirePermission("employee.view"), getEmployee);
employeeAdminRouter.patch("/:employeeId", requirePermission("employee.update"), updateEmployee);
employeeAdminRouter.patch("/:employeeId/status", requirePermission("employee.deactivate"), changeEmployeeStatus);
employeeAdminRouter.post("/:employeeId/reset-password", requirePermission("employee.update"), resetEmployeePassword);
