import { Router, type IRouter } from "express";
import healthRouter from "./health";
import agentRouter from "./agent";
import travelRouter from "./travel";
import localRouter from "./local";
import modelRouter from "./model";

const router: IRouter = Router();

router.use(healthRouter);
router.use(agentRouter);
router.use(travelRouter);
router.use(localRouter);
router.use(modelRouter);

export default router;
