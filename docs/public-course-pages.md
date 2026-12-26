# Public course pages and library access (backend contract)

Shareable course shelf, e.g. `https://www.testflow.com.ng/library/mth-101`.
The frontend owns that route; this backend serves the data, crawler HTML,
OG image and sitemap. Canonical host comes from `PUBLIC_SITE_URL`
(falls back to `CLIENT_URL`); pick one host and redirect the other.

## Library access policy

Configured in `src/config/libraryAccess.js`, flags in `.env.example`:

| Flag | Default | Meaning |
| --- | --- | --- |
| `LIBRARY_SLIDES_FREE_READ` | `true` | Published free slides read inline with an account. |
| `LIBRARY_NOTES_FREE_VIEW` | `true` | Published `all_students` notes free to view with an account. |
| `LIBRARY_STUDENT_NOTE_UPLOADS` | `true` | Students upload notes as moderated drafts. |
| `LIBRARY_DOWNLOAD_REQUIRES_PASS` | `true` | Downloads keep the Student Pass gate (`false` = any account). |
| `LIBRARY_PUBLIC_COURSE_PAGES` | `true` | Public course endpoints below. |

Textbooks keep the pass gate. `visibility: 'paid'` items stay locked and
unshareable. No pricing changed. Book create/update/delete/upload remain
admin-only in router and service.

Notes moderation: `Note.status` is `draft | published | rejected`
(existing notes count as published). Student `POST /api/library/notes`
forces `draft` + `all_students`; owners attach images/delete only while
unpublished; `GET /api/library/notes?mine=true` shows own submissions;
admins use `GET /api/library/notes?status=draft` and
`PATCH /api/library/notes/:id/status` `{ "status": "published" }`.
Draft/rejected notes are 404 to everyone except owner/admins, and
unpublishing clears any share token.

## Endpoints

All public endpoints are rate limited and send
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
  "counts": { "slides": 2, "textbooks": 1, "notes": 3, "materials": 6, "questions": 120, "topics": 8 },
  "materials": {
    "slides": [ { "id": "...", "kind": "slides", "code": "MTH101", "title": "...",
      "subtitle": "", "description": "", "color": "ink", "level": 100,
      "semester": "first", "pages": 40, "sizeKb": 1024, "edition": "",
      "author": "...", "year": 2024, "topics": ["Limits"], "hasFile": true,
      "visibility": "all_students", "priceMinor": 0,
      "access": { "tier": "free", "read": "free", "download": "pass",
                  "requiresAccountForRead": true, "locked": false },
      "updatedAt": "..." } ],
    "textbooks": [ "same shape, kind: textbook, access.tier: pass|paid" ],
    "notes": [ { "id": "...", "kind": "notes", "title": "...", "description": "",
      "subjectCode": "MTH101", "level": 100, "semester": "first",
      "imageCount": 4, "visibility": "all_students", "status": "published",
      "access": { "tier": "free", "read": "free", "download": "pass",
                  "requiresAccountForRead": true, "locked": false },
      "createdAt": "...", "updatedAt": "..." } ]
  },
  "topics": [ { "name": "Limits", "questionCount": 20 } ],
  "relatedCourses": [ { "code": "MTH102", "displayCode": "MTH 102",
    "slug": "mth-102", "title": "...", "level": "100", "department": null,
    "canonicalPath": "/library/mth-102" } ],
  "sampleQuestion": { "id": "...", "path": "/question/..." },
  "access": { "slidesFreeRead": true, "notesFreeView": true, "downloadRequiresPass": true },
  "requestMaterial": { "method": "POST",
    "endpoint": "/api/public/library/courses/mth-101/request-material" }
}
```

`sampleQuestion` is `null` when no shareable published question exists; it
is an id only, the answer stays behind the existing public-question flow.
Material lists are capped at 100 per kind; counts reflect the returned
published set for books/notes and the full published question count.

Access vocabulary: `free` (read with an account), `pass` (Student Pass),
`paid` (paid visibility, locked), `account` (download without a pass, only
when `LIBRARY_DOWNLOAD_REQUIRES_PASS=false`).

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
