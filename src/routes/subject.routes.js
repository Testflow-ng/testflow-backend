import { Router } from 'express';
import * as subject from '../controllers/subject.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { sharedRateLimit } from '../middleware/rateLimit.js';
import * as offline from '../controllers/offlineSync.controller.js';
import { questionBankSchema } from '../validators/offlineSync.schema.js';
import {
  listSubjectsSchema,
  subjectCodeSchema,
  subjectIdSchema,
  createSubjectSchema,
  updateSubjectSchema,
} from '../validators/subject.schema.js';

const router = Router();

router.use(authenticate);

router.get('/', validate(listSubjectsSchema), subject.listSubjects);
router.post('/', authorize('admin'), validate(createSubjectSchema), subject.createSubject);

router.get('/:code', validate(subjectCodeSchema), subject.getSubject);
router.get('/:id/topics', validate(subjectIdSchema), subject.listTopics);
router.get('/:id/leaderboard', validate(subjectIdSchema), subject.getLeaderboard);
router.post('/:id/pin', validate(subjectIdSchema), subject.togglePin);
// Full banks carry the answer key, so they are capped per student per day;
// the cheap version check (?meta=true) is not.
const bankLimiter = sharedRateLimit({
  name: 'question-bank',
  windowMs: 24 * 60 * 60 * 1000,
  max: 30,
  key: (r) => String(r.user?._id),
});
const bankGate = (req, res, next) => (req.query.meta === 'true' ? next() : bankLimiter(req, res, next));
router.get('/:id/question-bank', bankGate, validate(questionBankSchema), offline.questionBank);
router.patch('/:id', authorize('admin'), validate(updateSubjectSchema), subject.updateSubject);
router.delete('/:id', authorize('admin'), validate(subjectIdSchema), subject.deleteSubject);

export default router;
