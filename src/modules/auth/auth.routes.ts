import { Router } from "express";
import { authenticate } from "../../middleware/authenticate.js";
import { changePassword, createEmployeeHandoff, createEmployeeHandoffFromLogin, exchangeHandoff, listContexts, login, logout, me, refresh, selectContext, switchContext } from "./auth.controller.js";
export const authRouter = Router();
authRouter.post("/login", login);
authRouter.post("/select-context", selectContext);
authRouter.post("/refresh", refresh);
authRouter.post("/change-password", authenticate, changePassword);
authRouter.post("/switch-context", authenticate, switchContext);
authRouter.get("/contexts", authenticate, listContexts);
authRouter.post("/logout", authenticate, logout);
authRouter.get("/me", authenticate, me);
// "Employee view": the admin portal opens the employee web app in a new tab, already signed in.
authRouter.post("/handoff/employee", authenticate, createEmployeeHandoff);
authRouter.post("/handoff/employee/login", createEmployeeHandoffFromLogin);
authRouter.post("/handoff/exchange", exchangeHandoff);
