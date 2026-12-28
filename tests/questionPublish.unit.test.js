import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { listQuestionsSchema, bulkPublishQuestionsSchema } from '../src/validators/question.schema.js';

const STATUSES = ['draft', 'in_review', 'approved', 'published', 'rejected', 'archived'];
const OID = '507f1f77bcf86cd799439011';

describe('question list/publish schemas (unit)', () => {
  it('list schema accepts every lifecycle status', () => {
    for (const status of STATUSES) {
      const parsed = listQuestionsSchema.safeParse({ query: { status } });
      assert.equal(parsed.success, true, status);
      assert.equal(parsed.data.query.status, status);
    }
  });

  it('list schema rejects an unknown status and unknown keys', () => {
    assert.equal(listQuestionsSchema.safeParse({ query: { status: 'live' } }).success, false);
    assert.equal(listQuestionsSchema.safeParse({ query: { status: 'draft', evil: '1' } }).success, false);
  });

  it('bulk-publish schema requires 1 to 1000 valid ObjectIds', () => {
    assert.equal(bulkPublishQuestionsSchema.safeParse({ body: { ids: [OID] } }).success, true);
    assert.equal(bulkPublishQuestionsSchema.safeParse({ body: { ids: [] } }).success, false);
    assert.equal(bulkPublishQuestionsSchema.safeParse({ body: { ids: ['not-an-id'] } }).success, false);
    assert.equal(
      bulkPublishQuestionsSchema.safeParse({ body: { ids: Array.from({ length: 1001 }, () => OID) } }).success,
      false,
    );
    assert.equal(bulkPublishQuestionsSchema.safeParse({ body: { ids: [OID], isActive: true } }).success, false);
  });
});
