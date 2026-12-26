# TestFlow admin MCP

Stateless Streamable HTTP MCP endpoint for the TestFlow manager agent.

- Endpoint: `POST /mcp` (production: `https://api.testflow.com.ng/mcp`)
- Auth: `Authorization: Bearer tf_mcp_...` on every request
- Tokens: any admin creates/lists/revokes their own read + draft token via
  `POST/GET/DELETE /api/admin/api-tokens` or the `testflow_*_api_token` MCP
  tools. Every write/delete/publish/money scope is elevated: only a super
  admin may grant it. Plaintext is shown once; only a SHA-256 hash is stored,
  and token plaintext is never written to the audit log.
- Scopes decide which tools a token can see and call. Draft scopes cannot publish.
- Write tools require `idempotencyKey` and are recorded in `AdminAction`.
  Destructive and money tools also require `confirm: true`.
- Super-admin routes (admin roster, org suspension, email diagnostics,
  training export, user deletion) keep their role check on top of scopes.

## Scopes

Read/draft (normal admin may grant own token): `subjects:read`,
`library:read`, `library:draft`, `questions:read`, `questions:draft`,
`reviews:read`, `reports:read`, `audit:read`, `users:read`,
`settings:read`, `ads:read`, `orgs:read`, `notifications:read`,
`email:read`, `tokens:read`.

Elevated (super admin grants): `subjects:write`, `subjects:delete`,
`library:publish`, `library:delete`, `questions:publish`,
`questions:delete`, `reviews:write`, `users:write`, `users:delete`,
`settings:write`, `ads:write`, `orgs:write`, `billing:write`,
`notifications:write`, `email:write`, `tokens:write`, `system:write`.

A full manager token needs every scope above, granted by a super admin.

## Tools

101 tools. `tools/list` only advertises tools inside the token scopes.

- Read: status, subjects, topics, question search/get, library
  books/notes, material requests, flags, feedback, stats, admin actions,
  import batches, students, settings, verification queue, organisations,
  ads campaigns/payments/settings/jobs, house ads, announcements,
  email status, API tokens, dashboard/activity/rankings/analytics/exports.
- Library writes: book draft, metadata update, signed PDF upload
  (`testflow_create_book_upload` then PUT bytes to the returned URL, then
  `testflow_complete_book_upload` with optional SHA-256/size check and
  optional publish), base64 PDF upload for small files (about 3.5 MB),
  publish/unpublish, delete book, note create/image upload/moderate/delete.
  Replacing a published book file or publishing needs `library:publish`;
  deletion needs `library:delete` and `confirm: true`.
- Subjects/questions: create/update/delete subjects; create/bulk-create/
  update/delete/bulk-delete/bulk-toggle questions; draft question batches.
- Reviews: feedback reply/status, question flag resolution,
  material-request status, verification processing.
- Admin actions mirror the admin HTTP routes with arguments
  `{ params, query, body }`: users, settings, organisations, ads
  moderation/refunds/house ads, billing refunds/entitlements,
  announcement broadcast, email test, retention sweep, token management.

## Safety rules

- Library book writes are admin-only. A Student Pass buys reading, never publishing.
- Student notes land as moderated drafts; only admins publish them.
- MCP responses never include `fileKey`, share tokens, password or token hashes.
- Generated questions publish only after human review; direct question
  creation needs the publish scope.
- Upload staging keys are scoped to one book and verified (PDF header,
  size, checksum) before the book points at the file.
