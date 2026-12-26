import test from 'node:test';
import assert from 'node:assert/strict';
import { assertTokenCreationAllowed } from '../src/services/apiToken.service.js';

const admin = { _id: 'admin-1', role: 'admin' };
const superAdmin = { _id: 'super-1', role: 'super_admin' };

test('normal admin can create own read+draft token', () => {
  const scopes = assertTokenCreationAllowed({
    scopes: ['subjects:read', 'library:draft', 'questions:draft'],
    actor: admin, ownerId: 'admin-1',
  });
  assert.deepEqual(scopes, ['subjects:read', 'library:draft', 'questions:draft']);
});

test('normal admin cannot grant publish/write scopes', () => {
  for (const scope of ['library:publish', 'questions:publish', 'subjects:write', 'reviews:write']) {
    assert.throws(
      () => assertTokenCreationAllowed({ scopes: [scope], actor: admin, ownerId: 'admin-1' }),
      (err) => err.statusCode === 403,
    );
  }
});

test('normal admin cannot create token for someone else', () => {
  assert.throws(
    () => assertTokenCreationAllowed({ scopes: ['library:read'], actor: admin, ownerId: 'other' }),
    (err) => err.statusCode === 403,
  );
});

test('super admin can grant publish scopes', () => {
  const scopes = assertTokenCreationAllowed({
    scopes: ['library:publish'], actor: superAdmin, ownerId: 'admin-1',
  });
  assert.deepEqual(scopes, ['library:publish']);
});
