import assert from 'node:assert/strict';
import test from 'node:test';
import {
  groupUnits,
  mediaSnapshot,
  mediaView,
  selectGrouped,
  shuffleGrouped,
} from '../src/utils/questionGroups.js';

const q = (id, extra = {}) => ({ _id: id, stem: id, options: ['a', 'b'], ...extra });
const group = (prefix, size) =>
  Array.from({ length: size }, (_, i) =>
    q(`${prefix}${i}`, { groupId: prefix, groupOrder: size - 1 - i }),
  );
// group() above assigns reversed orders on purpose: sorting must fix it.

test('groupUnits keeps members together in groupOrder', () => {
  const rows = [q('s1'), ...group('g', 3), q('s2')];
  const units = groupUnits(rows);
  const g = units.find((u) => u.length === 3);
  assert.deepEqual(g.map((r) => r.groupOrder), [0, 1, 2]);
  assert.equal(units.length, 3);
});

test('shuffleGrouped never splits or reorders a group', () => {
  const rows = [...group('g', 4), q('a'), q('b'), q('c')];
  for (let run = 0; run < 50; run += 1) {
    const out = shuffleGrouped(rows);
    const idx = out.map((r, i) => (r.groupId === 'g' ? i : -1)).filter((i) => i >= 0);
    assert.equal(idx.length, 4);
    assert.equal(Math.max(...idx) - Math.min(...idx), 3, 'group contiguous');
    assert.deepEqual(
      out.filter((r) => r.groupId === 'g').map((r) => r.groupOrder),
      [0, 1, 2, 3],
    );
  }
});

test('selectGrouped fills exactly without splitting groups', () => {
  const rows = [...group('g', 3), ...group('h', 2), q('a'), q('b'), q('c'), q('d')];
  for (let run = 0; run < 50; run += 1) {
    const out = selectGrouped(rows, 5);
    assert.equal(out.length, 5);
    for (const gid of ['g', 'h']) {
      const members = out.filter((r) => r.groupId === gid);
      assert.ok(members.length === 0 || members.length === (gid === 'g' ? 3 : 2));
      assert.deepEqual(members.map((r) => r.groupOrder), members.map((_, i) => i));
    }
  }
});

test('selectGrouped skips a group larger than the paper and returns all when count covers pool', () => {
  const rows = [...group('big', 6), q('a'), q('b')];
  assert.deepEqual(selectGrouped(rows, 2).map((r) => r._id).sort(), ['a', 'b']);
  assert.equal(selectGrouped(rows, 99).length, 8);
  assert.deepEqual(selectGrouped(rows, 0), []);
});

test('mediaSnapshot aligns option images with shuffled options', () => {
  const question = q('x', {
    options: ['a', 'b', 'c'],
    optionImageUrls: ['ia', null, 'ic'],
    stemImageUrl: ' stem.png ',
    passageText: 'Read this.',
    groupId: 'g1',
    groupOrder: 2,
  });
  const snap = mediaSnapshot(question, [2, 0, 1]);
  assert.deepEqual(snap.optionImageUrls, ['ic', 'ia', null]);
  assert.equal(snap.stemImageUrl, 'stem.png');
  assert.equal(snap.passageText, 'Read this.');
  assert.equal(snap.groupId, 'g1');
  assert.equal(snap.groupOrder, 2);
});

test('mediaView hides explanation image on a live paper, shows it in corrections', () => {
  const row = q('x', { explanationImageUrl: 'why.png', passageImageUrl: 'p.png' });
  assert.equal('explanationImageUrl' in mediaView(row), false);
  assert.equal(mediaView(row, { includeExplanation: true }).explanationImageUrl, 'why.png');
  assert.equal(mediaView(row).passageImageUrl, 'p.png');
});

test('mediaSnapshot reads org option-object images', () => {
  const question = {
    options: [{ text: 'a', imageUrl: 'ia' }, { text: 'b', imageUrl: null }],
  };
  assert.deepEqual(mediaSnapshot(question, [1, 0]).optionImageUrls, [null, 'ia']);
});
