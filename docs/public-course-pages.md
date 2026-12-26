# Public course pages and library access (backend contract)

Shareable course shelf, e.g. `https://www.testflow.com.ng/library/mth-101`.
The frontend owns that route; this backend serves the data, crawler HTML,
OG image and sitemap. Canonical host comes from `PUBLIC_SITE_URL`
(falls back to `CLIENT_URL`); pick one host and redirect the other.

## Library access policy

Sign in to `/api/library` to read or download any published slide deck,
textbook or note, including items marked as paid. You do not need a
Student Pass. Downloads still use short-lived signed URLs, and only
administrators can create, edit, upload or delete books.

The public course shelf exposes metadata, not files. You can open published
paid items in the signed-in Library, but you cannot create a public share
link for them. To share an eligible published book or note, sign in and use
its `/api/library/.../share` endpoint. Anyone with a valid `/s/book/:token`
or `/s/note/:token` link can open it without signing in or buying a pass.
That includes downloading an available shared PDF at
`/s/book/:token/file?download=1`. Paid and unpublished items cannot be opened
through these public links.

### Configuration

| Flag | Default | Meaning |
| --- | --- | --- |
| `LIBRARY_STUDENT_NOTE_UPLOADS` | `true` | Students can submit notes as moderated drafts. |
| `LIBRARY_PUBLIC_COURSE_PAGES` | `true` | Enables the public course endpoints below. |

Remove `LIBRARY_SLIDES_FREE_READ`, `LIBRARY_NOTES_FREE_VIEW`, and
`LIBRARY_DOWNLOAD_REQUIRES_PASS` from your environment. The backend no longer
reads these variables. The legacy `library` billing entitlement remains in
billing responses for compatibility; the Library does not use it.

### Note moderation

`Note.status` is `draft | published | rejected`. Legacy notes without a
status count as published. Student `POST /api/library/notes`
forces `draft` + `all_students`; owners attach images/delete only while
unpublished; `GET /api/library/notes?mine=true` shows own submissions;
admins use `GET /api/library/notes?status=draft` and
`PATCH /api/library/notes/:id/status` `{ "status": "published" }`.
Draft/rejected notes are 404 to everyone except owner/admins, and
unpublishing clears any share token.

## Endpoints

The public course endpoints are rate limited and send
`Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=600`
(OG image: `max-age=3600, s-maxage=86400`). No response contains `fileKey`,
`shareToken`, uploader identity, draft items or file URLs. Paid items are
locked metadata only.

### `GET /api/public/library/courses/:slug`

Slug aliases normalise in the service: `mth-101`, `MTH101`, `mth 101` all
resolve; the response carries `course.canonicalSlug` so the frontend can
301/redirect aliases to `/library/mth-101`. Invalid slug: `400
INVALID_COURSE_SLUG`. Unknown course with no published material: `404
COURSE_NOT_FOUND`. An active subject with nothing yet returns 200 with zero
counts (demand capture). Published books render even without a subject row.

```json
{
  "course": {
    "code": "MTH101", "displayCode": "MTH 101", "slug": "mth-101",
    "canonicalSlug": "mth-101", "canonicalPath": "/library/mth-101",
    "canonicalUrl": "https://www.testflow.com.ng/library/mth-101",
    "title": "Elementary Mathematics I", "description": "",
    "level": "100", "department": null, "isGeneral": false, "hasSubject": true
  },
  "counts": { "slides": 1, "textbooks": 1, "notes": 1, "materials": 3, "questions": 20, "topics": 1 },
  "materials": {
    "slides": [ { "id": "676d90555000000000000001", "kind": "slides", "code": "MTH101", "title": "Introduction to Limits",
      "subtitle": "", "description": "", "color": "ink", "level": 100,
      "semester": "first", "pages": 40, "sizeKb": 1024, "edition": "",
      "author": "Ada Lovelace", "year": 2024, "topics": ["Limits"], "hasFile": true,
      "visibility": "all_students", "priceMinor": 0,
      "access": { "tier": "free", "read": "free", "download": "account",
                  "requiresAccountForRead": true, "locked": false },
      "updatedAt": "2026-12-26T10:00:00.000Z" } ],
    "textbooks": [ { "id": "676d90555000000000000002", "kind": "textbook", "code": "MTH101", "title": "Elementary Mathematics I",
      "subtitle": "", "description": "", "color": "ink", "level": 100,
      "semester": "first", "pages": 90, "sizeKb": 2048, "edition": "",
      "author": "Ada Lovelace", "year": 2024, "topics": ["Limits"], "hasFile": true,
      "visibility": "paid", "priceMinor": 50000,
      "access": { "tier": "paid", "read": "paid", "download": "paid",
                  "requiresAccountForRead": true, "locked": true },
      "updatedAt": "2026-12-26T10:00:00.000Z" } ],
    "notes": [ { "id": "676d90555000000000000003", "kind": "notes", "title": "Limits Revision Notes", "description": "",
      "subjectCode": "MTH101", "level": 100, "semester": "first",
      "imageCount": 4, "visibility": "all_students", "status": "published",
      "access": { "tier": "free", "read": "free", "download": "account",
                  "requiresAccountForRead": true, "locked": false },
      "createdAt": "2026-12-26T10:00:00.000Z", "updatedAt": "2026-12-26T10:00:00.000Z" } ]
  },
  "topics": [ { "name": "Limits", "questionCount": 20 } ],
  "relatedCourses": [ { "code": "MTH102", "displayCode": "MTH 102",
    "slug": "mth-102", "title": "Elementary Mathematics II", "level": "100", "department": null,
    "canonicalPath": "/library/mth-102" } ],
  "sampleQuestion": { "id": "676d90555000000000000004", "path": "/question/676d90555000000000000004" },
  "access": { "slidesFreeRead": true, "notesFreeView": true, "downloadRequiresPass": false },
  "requestMaterial": { "method": "POST",
    "endpoint": "/api/public/library/courses/mth-101/request-material" }
}
```

`sampleQuestion` is `null` when no shareable published question exists; it
is an id only, the answer stays behind the existing public-question flow.
Material lists are capped at 100 per kind; counts reflect the returned
published set for books/notes and the full published question count.

The top-level `access` booleans remain for compatibility and always have the
values shown above. For an item that the public shelf does not mark as paid,
`tier: "free"`, `read: "free"`, and `download: "account"` mean a signed-in
reader can read it and download any attached file without a pass. The `paid`
values and `locked: true` mean the public shelf exposes only metadata; they
do not block access in the signed-in Library. An item is marked as paid if it
has `visibility: "paid"` or a positive `priceMinor`.

### `POST /api/public/library/courses/:slug/request-material`

Demand capture, works for courses that do not exist yet. Rate limited
(10/hour/IP/course). Body (all optional, strict schema):

```json
{ "materialType": "any|slides|textbook|notes|questions|other",
  "topic": "", "message": "", "name": "", "email": "",
  "source": "course_page", "website": "" }
```

`website` is a honeypot: filled means silently dropped. Response `201`:
`{ "accepted": true, "request": { "id", "courseCode", "courseSlug",
"materialType", "topic", "message", "name", "email", "source", "status",
"createdAt", "updatedAt" } }`. Signed-in requests attach the user
server-side. A signed-in browser request must carry the usual CSRF token
header, like every other `/api` POST.

Admin queue: `GET /api/admin/library/material-requests?status=new&courseCode=MTH101&page=1&limit=20`
returns `{ requests, summary: [{courseCode,total}], total, page, pageCount }`;
`PATCH /api/admin/library/material-requests/:id` `{ "status":
"new|reviewed|fulfilled|dismissed" }`. MCP read tool:
`testflow_list_material_requests` (scope `library:read`).

### Crawler HTML and OG image

- `GET /api/public/library/courses/:slug/og.html`: indexable HTML with
  canonical, OG/Twitter tags (`og:locale en_NG`) and Course JSON-LD.
  Frontend middleware rewrites crawler user agents on `/library/:slug`
  here; humans get the React page.
- `GET /api/public/library/courses/:slug/og.png`: 1200x630 card rendered
  with the existing sharp/SVG share-card utils. No new dependency.

### Sitemap

`GET /api/public/sitemap.xml` is the canonical backend endpoint; the API
host also serves `GET /sitemap.xml` with the same handler. The frontend
rewrites its `/sitemap.xml` to `/api/public/sitemap.xml`. Entries: `/`,
`/library`, and every public course page (active subjects union
published-book codes) with `lastmod`.
