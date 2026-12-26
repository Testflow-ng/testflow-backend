# Student Library access

Sign in to browse, read or download any published material in the student
Library, including slides, textbooks and notes marked as paid. You do not
need a Student Pass. This contract supersedes the earlier Library paywall
instructions and does not change access rules for the organization Library.

## Signed-in access

All `/api/library` endpoints still require authentication. Treat `401` as a
sign-in prompt. Do not check `GET /api/billing/entitlement` or show a Pass
upsell when someone opens the reader, downloads a file or shares an eligible
item. The legacy `library` entitlement remains in billing responses for
compatibility. Other Pass perks are unchanged.

| Action | Endpoint | Result |
| --- | --- | --- |
| Browse books or notes | `GET /api/library/books` or `GET /api/library/notes` | Returns shelf metadata. |
| Read a book or slide deck | `GET /api/library/books/:id/pages` or `GET /api/library/books/:id/file` | Returns page blocks or an inline PDF, respectively. |
| Download a PDF | `GET /api/library/books/:id/download` | Returns a short-lived signed URL. If there is no downloadable PDF, the API returns `403 DOWNLOAD_NOT_AVAILABLE`. |
| Read a note | `GET /api/library/notes/:id` | Returns note details with short-lived image URLs. |
| Download a note | `GET /api/library/notes/:id/download` | Returns a signed URL for the first image. If there is no image, the API returns `404 NOTE_NO_IMAGE`. |
| Share a published item that is not marked as paid | `GET /api/library/books/:id/share` or `GET /api/library/notes/:id/share` | Returns `token` and `shareUrl`. Paid items return `403 SHARE_NOT_ALLOWED`; unpublished items cannot be shared. |

Bookmarks, reading progress and Continue reading still work without a pass.
Book writes stay admin-only. Draft and rejected notes are visible to their
owner and administrators only; students can attach images to or delete their
own notes while unpublished, but only administrators can publish them.

## Public access

Share the `shareUrl`, not a signed download URL. Anyone with a valid public
share link can read the shared item without signing in or buying a pass.
For shared books with a PDF, `GET /s/book/:token/file?download=1` downloads it
without a pass. Paid and unpublished items are not available through `/s`.

The [public course shelf](../public-course-pages.md) exposes metadata only.
For entries marked as paid, direct readers to the signed-in Library instead
of showing a Pass upsell or a public share button.
