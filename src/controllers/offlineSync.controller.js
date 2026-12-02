import { asyncHandler } from '../middleware/asyncHandler.js';
import * as offline from '../services/offlineSync.service.js';

/** GET /api/subjects/:id/question-bank[?meta=true] */
export const questionBank = asyncHandler(async (req, res) => {
  res.json(await offline.questionBank(req.user._id, req.params.id, { meta: req.query.meta }));
});

/** POST /api/exam-sessions/offline — 201 when stored, 200 when it was already there. */
export const uploadOfflineAttempt = asyncHandler(async (req, res) => {
  const { session, duplicate } = await offline.uploadOfflineAttempt(req.user._id, req.body);
  res.status(duplicate ? 200 : 201).json({ session });
});

/** GET /api/sync/pull?since=<cursor> */
export const pull = asyncHandler(async (req, res) => {
  res.json(await offline.pull(req.user._id, req.query));
});
