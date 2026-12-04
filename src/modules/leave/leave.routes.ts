import { Router } from "express";
import { authenticate, requireNormalSession, requireOrgContext, requirePermission } from "../../middleware/authenticate.js";
import { validate } from "../../shared/validate.js";
import { adminLeave, adminLeaves, approveLeave, cancelLeave, createLeave, leaveTypes, myBalance, myLeave, myLeaves, myLeaveSummary, rejectLeave, updateLeave } from "./leave.controller.js";
import { adminLeaveListSchema, approveLeaveSchema, cancelLeaveSchema, createLeaveSchema, leaveIdSchema, listMyLeaveSchema, rejectLeaveSchema, updateLeaveSchema } from "./leave.schemas.js";

export const leaveRouter = Router();
leaveRouter.use(authenticate, requireNormalSession);
leaveRouter.get("/types", requirePermission("leave.view_own"), leaveTypes);
leaveRouter.post("/", requirePermission("leave.request"), validate(createLeaveSchema), createLeave);
leaveRouter.get("/", requirePermission("leave.view_own"), validate(listMyLeaveSchema), myLeaves);
leaveRouter.get("/summary", requirePermission("leave.view_own"), myLeaveSummary);
leaveRouter.get("/balance", requirePermission("leave.view_own"), myBalance);
leaveRouter.get("/:id", requirePermission("leave.view_own"), validate(leaveIdSchema), myLeave);
leaveRouter.patch("/:id", requirePermission("leave.request"), validate(updateLeaveSchema), updateLeave);
leaveRouter.post("/:id/cancel", requirePermission("leave.request"), validate(cancelLeaveSchema), cancelLeave);

export const adminLeaveRouter = Router();
adminLeaveRouter.use(authenticate, requireNormalSession, requireOrgContext);
adminLeaveRouter.get("/", requirePermission("leave.view_all"), validate(adminLeaveListSchema), adminLeaves);
adminLeaveRouter.get("/:id", requirePermission("leave.view_all"), validate(leaveIdSchema), adminLeave);
adminLeaveRouter.post("/:id/approve", requirePermission("leave.approve"), validate(approveLeaveSchema), approveLeave);
adminLeaveRouter.post("/:id/reject", requirePermission("leave.reject"), validate(rejectLeaveSchema), rejectLeave);
