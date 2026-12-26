/**
 * Exam integrity rules for organisation exams.
 *
 * Integrity is opt-in per exam and available on every plan: it is a sitting
 * rule the organisation chooses, not a plan entitlement, so nothing here is
 * checked against `planFeatures`. The defaults keep every existing exam
 * behaving exactly as before (`strictMode: false`).
 *
 * `disableCopy` is only enforced by the frontend while `strictMode` is on;
 * the flag is stored either way so turning strict mode on later keeps the
 * organisation's copy preference.
 */

export const FOCUS_LOSS_ACTIONS = Object.freeze(['warn', 'auto_submit']);

export const FOCUS_LOSS_EVENT_TYPES = Object.freeze([
  'visibility_hidden',
  'window_blur',
  'pagehide',
  'back_navigation',
]);

export const DEFAULT_INTEGRITY = Object.freeze({
  strictMode: false,
  disableCopy: true,
  maxFocusLoss: 3,
  focusLossAction: 'auto_submit',
  singleAttempt: false,
  allowRetakes: false,
});

/** Same-type events closer than this are one focus loss, not several. */
export const FOCUS_LOSS_DEDUPE_MS = 2_000;

/**
 * A complete integrity settings object: `input` fields win, then `base`
 * (the exam's current settings on a partial update), then the defaults.
 * Unknown keys are dropped, so a stored snapshot is always exactly these six.
 */
export const normalizeIntegrity = (input, base) => {
  // Callers pass Mongoose subdocuments (attempt.integrity) as well as plain
  // objects. Spreading a subdocument copies its internals, not its fields,
  // which silently reset strict mode to the defaults in the sitting view
  // and focus-loss evaluation. Unwrap to a plain object first.
  const plain = (value) => (value?.toObject ? value.toObject() : value) ?? {};
  const merged = { ...DEFAULT_INTEGRITY, ...plain(base), ...plain(input) };
  return {
    strictMode: Boolean(merged.strictMode),
    disableCopy: Boolean(merged.disableCopy),
    maxFocusLoss: Math.min(20, Math.max(0, Math.trunc(Number(merged.maxFocusLoss) || 0))),
    focusLossAction: FOCUS_LOSS_ACTIONS.includes(merged.focusLossAction)
      ? merged.focusLossAction
      : DEFAULT_INTEGRITY.focusLossAction,
    singleAttempt: Boolean(merged.singleAttempt),
    allowRetakes: Boolean(merged.allowRetakes),
  };
};

/**
 * How many sittings a student gets before a retake grant is needed.
 * `singleAttempt` without `allowRetakes` caps the exam at one sitting
 * whatever `attemptsAllowed` says; each retake grant adds one more.
 */
export const effectiveAttemptsAllowed = (exam, retakeGrants = 0) => {
  const integrity = normalizeIntegrity(exam?.integrity);
  const base =
    integrity.singleAttempt && !integrity.allowRetakes
      ? 1
      : Math.max(1, Math.trunc(Number(exam?.attemptsAllowed) || 1));
  return base + Math.max(0, Math.trunc(Number(retakeGrants) || 0));
};

/**
 * Decide what one reported focus-loss event does to an attempt.
 *
 * - A same-type event within `FOCUS_LOSS_DEDUPE_MS` of the last one is a
 *   burst (one tab switch firing twice), not a second loss: deduped, not
 *   logged, not counted.
 * - An `offline` event is logged but never counted. A student whose
 *   connection drops mid-paper has not necessarily left the exam, and the
 *   event only reaches the server when they are back.
 * - Otherwise the event counts. In strict mode a counted event warns, and
 *   once the count passes `maxFocusLoss` (so `maxFocusLoss: 3` tolerates
 *   three losses and acts on the fourth) `focusLossAction` decides:
 *   `auto_submit` ends the paper, `warn` keeps warning.
 * - Outside strict mode events are logged and counted for the organiser's
 *   record, but nothing is enforced.
 */
export const evaluateFocusLoss = ({ integrity, focusLossCount = 0, events = [], type, offline = false, now = new Date() }) => {
  const settings = normalizeIntegrity(integrity);
  const at = new Date(now).getTime();
  // Only a like-for-like report dedupes: a queued offline event arriving on
  // reconnect must not swallow a real focus loss moments later.
  const lastSameType = [...events]
    .reverse()
    .find((event) => event.type === type && Boolean(event.offline) === Boolean(offline));
  const deduped = Boolean(
    lastSameType && at - new Date(lastSameType.at).getTime() >= 0 && at - new Date(lastSameType.at).getTime() < FOCUS_LOSS_DEDUPE_MS,
  );
  const counted = !deduped && !offline;
  const nextCount = focusLossCount + (counted ? 1 : 0);

  let action = 'logged';
  if (counted && settings.strictMode) {
    action = nextCount > settings.maxFocusLoss && settings.focusLossAction === 'auto_submit'
      ? 'auto_submitted'
      : 'warning';
  }

  return {
    deduped,
    counted,
    focusLossCount: nextCount,
    maxFocusLoss: settings.maxFocusLoss,
    remainingFocusLoss: Math.max(0, settings.maxFocusLoss - nextCount),
    action,
  };
};
