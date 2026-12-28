import { shuffle } from './shuffle.js';

/**
 * Image / passage / group support shared by platform and org questions.
 *
 * A passage question set is several question rows sharing a `groupId`, each
 * carrying the same passage (text and/or image) and a `groupOrder`. Sampling
 * and shuffling must treat the set as one unit: members are never split
 * across papers and never reordered within the set, because later members
 * routinely depend on the passage and on earlier members.
 */

const cleanUrl = (value) => {
  const url = typeof value === 'string' ? value.trim() : '';
  return url || null;
};

/** Mongoose field definitions for the media/passage/group columns. */
export const questionMediaFields = () => ({
  stemImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  explanationImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  passageText: { type: String, trim: true, maxlength: 20000, default: null },
  passageImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  groupId: { type: String, trim: true, maxlength: 80, default: null, index: true },
  groupOrder: { type: Number, min: 0, max: 999, default: 0 },
});

/** Snapshot fields copied onto an attempt paper (option images pre-aligned). */
export const snapshotMediaFields = () => ({
  stemImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  optionImageUrls: { type: [String], default: [] },
  explanationImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  passageText: { type: String, trim: true, maxlength: 20000, default: null },
  passageImageUrl: { type: String, trim: true, maxlength: 2048, default: null },
  groupId: { type: String, trim: true, maxlength: 80, default: null },
  groupOrder: { type: Number, min: 0, max: 999, default: 0 },
});

/**
 * Media/passage values to snapshot from a bank question. `optionOrder` is the
 * list of original option indexes in their shuffled positions, so option
 * images stay glued to their option text. Org questions carry images inside
 * each option object instead of the parallel array; both shapes work.
 */
export const mediaSnapshot = (question, optionOrder = null) => {
  const parallel = Array.isArray(question.optionImageUrls) ? question.optionImageUrls : [];
  const fromOptions = (question.options ?? []).map((option) =>
    option && typeof option === 'object' ? cleanUrl(option.imageUrl) : null,
  );
  const aligned = (question.options ?? []).map((_, i) => cleanUrl(parallel[i]) ?? fromOptions[i] ?? null);
  return {
    stemImageUrl: cleanUrl(question.stemImageUrl),
    optionImageUrls: optionOrder ? optionOrder.map((i) => aligned[i] ?? null) : aligned,
    explanationImageUrl: cleanUrl(question.explanationImageUrl),
    passageText: question.passageText?.trim() ? question.passageText : null,
    passageImageUrl: cleanUrl(question.passageImageUrl),
    groupId: question.groupId?.trim() ? question.groupId.trim() : null,
    groupOrder: Number.isFinite(question.groupOrder) ? question.groupOrder : 0,
  };
};

/**
 * Student-facing media fields from a snapshot row. The explanation image is
 * answer-key data and is only included when `includeExplanation` is set
 * (corrections/results), never on a live paper.
 */
export const mediaView = (question, { includeExplanation = false } = {}) => {
  const view = {
    stemImageUrl: cleanUrl(question.stemImageUrl),
    optionImageUrls: (question.options ?? []).map((option, i) =>
      cleanUrl(question.optionImageUrls?.[i]) ??
      (option && typeof option === 'object' ? cleanUrl(option.imageUrl) : null),
    ),
    passageText: question.passageText?.trim() ? question.passageText : null,
    passageImageUrl: cleanUrl(question.passageImageUrl),
    groupId: question.groupId?.trim() ? question.groupId.trim() : null,
    groupOrder: Number.isFinite(question.groupOrder) ? question.groupOrder : 0,
  };
  if (includeExplanation) view.explanationImageUrl = cleanUrl(question.explanationImageUrl);
  return view;
};

const memberSort = (a, b) =>
  (a.groupOrder ?? 0) - (b.groupOrder ?? 0) ||
  String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
  String(a._id ?? a.id ?? '').localeCompare(String(b._id ?? b.id ?? ''));

/** Split rows into sampling units: one per group (members in groupOrder), one per single. */
export const groupUnits = (rows) => {
  const units = [];
  const byGroup = new Map();
  for (const row of rows) {
    const groupId = row.groupId?.trim() ? row.groupId.trim() : null;
    if (!groupId) {
      units.push([row]);
    } else if (byGroup.has(groupId)) {
      byGroup.get(groupId).push(row);
    } else {
      const unit = [row];
      byGroup.set(groupId, unit);
      units.push(unit);
    }
  }
  for (const unit of byGroup.values()) unit.sort(memberSort);
  return units;
};

/** Shuffle whole units; group members stay together and in groupOrder. */
export const shuffleGrouped = (rows, shuffleFn = shuffle) =>
  shuffleFn(groupUnits(rows)).flat();

/**
 * Pick `count` rows without splitting a group. Units are considered in
 * shuffled order; a small DP finds an exact fill when one exists (so a paper
 * is not short just because a big group was drawn first), otherwise the
 * largest fill that does not exceed `count`.
 */
export const selectGrouped = (rows, count, shuffleFn = shuffle) => {
  if (count <= 0) return [];
  if (rows.length <= count) return shuffleGrouped(rows, shuffleFn);
  const units = shuffleFn(groupUnits(rows)).filter((unit) => unit.length <= count);
  // reachable[k] = index of the last unit used to reach exactly k rows.
  const reachable = new Array(count + 1).fill(-1);
  const prev = new Array(count + 1).fill(-1);
  reachable[0] = -2;
  units.forEach((unit, unitIndex) => {
    for (let k = count - unit.length; k >= 0; k -= 1) {
      if (reachable[k] !== -1 && reachable[k + unit.length] === -1) {
        reachable[k + unit.length] = unitIndex;
        prev[k + unit.length] = k;
      }
    }
  });
  let total = count;
  while (total > 0 && reachable[total] === -1) total -= 1;
  const chosen = [];
  for (let k = total; k > 0; k = prev[k]) chosen.push(units[reachable[k]]);
  return chosen.reverse().flat();
};
