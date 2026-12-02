import { Router } from 'express';
import * as offline from '../controllers/offlineSync.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validate } from '../middleware/validate.js';
import { pullSchema } from '../validators/offlineSync.schema.js';

const router = Router();

router.get('/pull', authenticate, validate(pullSchema), offline.pull);

export default router;
