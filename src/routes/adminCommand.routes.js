import { Router } from "express";
import * as command from "../controllers/adminCommand.controller.js";
import { authenticate } from "../middleware/authenticate.js";
import { authorize } from "../middleware/authorize.js";

const router = Router();

// Platform-wide reporting: admin (and super_admin, via authorize) only.
// Read-only; there are no mutations in the command centre.
router.use(authenticate, authorize("admin"));

router.get("/overview", command.getOverview);
router.get("/trends", command.getTrends);
router.get("/finance", command.getFinance);
router.get("/finance/transactions", command.listTransactions);
router.get("/finance/transactions.csv", command.exportTransactionsCsv);
router.get("/organizations", command.listOrganizations);
router.get("/organizations/:id", command.getOrganization);
router.get("/domains", command.listDomains);
router.get("/users", command.listUsers);
router.get("/users/:id", command.getUser);
router.get("/exams", command.getExams);
router.get("/subscriptions", command.getSubscriptions);
router.get("/activity", command.listActivity);
router.get("/everybody", command.getEverybody);
router.get("/system", command.getSystem);

export default router;
