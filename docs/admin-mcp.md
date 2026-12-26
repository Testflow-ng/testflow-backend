# TestFlow admin MCP

Stateless Streamable HTTP MCP endpoint for the TestFlow manager agent.

- Endpoint: `POST /mcp` (production: `https://api.testflow.com.ng/mcp`)
- Auth: `Authorization: Bearer tf_mcp_...` on every request
- Tokens: any admin creates/lists/revokes their own read + draft token via
  `POST/GET/DELETE /api/admin/api-tokens`. Publish/write scopes
  (`library:publish`, `questions:publish`, `subjects:write`, `reviews:write`)
  remain super-admin only, enforced server-side.
  Plaintext is shown once; only a SHA-256 hash is stored.
- Scopes decide which tools a token can see and call. Draft scopes cannot publish.
- Write tools require `idempotencyKey` and are recorded in `AdminAction`.
- No permanent delete tool. Publish/rollback and signed direct-to-R2 uploads are
  staged next; generated questions and books land as drafts for review.

## Tools v1

Read: status, subjects, subject, topics, question search/get, library
books/book/notes (notes filterable by moderation status), material-request
demand queue, question flags, feedback, dashboard stats, admin actions,
question import batch.

Draft writes: subject draft (inactive), book draft (unpublished), book
metadata update (cannot publish), question draft batch (status draft,
inactive, deduped, source tracked).

## Safety rules

- Library book writes are admin-only. A Student Pass buys reading, never publishing.
- Student notes land as moderated drafts; only admins publish them
  (`PATCH /api/library/notes/:id/status`). See docs/public-course-pages.md.
- MCP responses never include `fileKey`, share tokens, password or token hashes.
- Generated questions publish only after human review.
