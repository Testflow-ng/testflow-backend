import { Router } from 'express';
import * as session from '../controllers/examSession.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireVerified } from '../middleware/requireVerified.js';
import { validate } from '../middleware/validate.js';
import * as offline from '../controllers/offlineSync.controller.js';
import { offlineAttemptSchema } from '../validators/offlineSync.schema.js';
import {
  startSessionSchema,
  listSessionsSchema,
  sessionIdSchema,
  answerSchema,
} from '../validators/examSession.schema.js';

const router = Router();

router.use(authenticate);

router.get('/', validate(listSessionsSchema), session.listSessions);
router.get('/stats', session.getStats); // must precede '/:id'
// Starting an exam requires a verified email (integrity of graded attempts).
router.post('/', requireVerified, validate(startSessionSchema), session.startSession);
// A paper sat offline, re-marked by the server. Before '/:id'.
router.post('/offline', requireVerified, validate(offlineAttemptSchema), offline.uploadOfflineAttempt);
router.get('/:id', validate(sessionIdSchema), session.getSession);
router.patch('/:id/answer', validate(answerSchema), session.saveAnswer);
router.post('/:id/strike', validate(sessionIdSchema), session.recordStrike);
router.post('/:id/submit', validate(sessionIdSchema), session.submitSession);
router.get('/:id/result', validate(sessionIdSchema), session.getResult);
// Minting the link is a POST because it writes the token the first time and is not idempotent in
// the HTTP sense: the answer is the token, which is stable once it exists.
router.post('/:id/share', validate(sessionIdSchema), session.shareSession);

export default router;
