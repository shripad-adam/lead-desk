# Lead Desk — Incident Reports

This document records the investigation, root cause, fix, and verification for each of the six reported incidents in **Lead Desk** (`v1.4.0`).

---

## Incident 1: Leads Missing from Morning Summary

- **Original reported problem:** "Leads that come in late at night are missing from the next morning's summary."
- **Files and functions investigated:**
  - `server/lib/digest.js` (`digestWindow`, `runDigest`)
  - `server/app.js` (`POST /api/internal/digest`)
  - `README.md` (production environment details)
- **Investigation process:**
  Inspected how `digestWindow(now)` computes the `start` and `end` boundaries for the previous calendar day in IST (`Asia/Kolkata`, UTC+05:30). Checked how those boundaries are converted to ISO-8601 UTC strings and compared against `leads.created_at` (stored via `strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`).
- **Actual root cause:**
  In `server/lib/digest.js`, the `start` timestamp omitted the explicit `+05:30` timezone offset:
  ```js
  const start = new Date(`${ymd}T00:00:00`);
  const end = new Date(`${ymd}T23:59:59.999+05:30`);
  ```
  The comment assumed local midnight equals IST midnight because Lambda is deployed in `ap-south-1` (Mumbai). However, when the server process runs in UTC (the standard runtime default on AWS Lambda regardless of region), `new Date(`${ymd}T00:00:00`)` parses as `00:00:00.000Z` (**05:30 AM IST**) rather than `00:00:00.000+05:30` (**18:30:00.000Z** of the prior UTC day).
- **Technical explanation:**
  Any lead arriving between **00:00:00 IST and 05:29:59.999 IST** has a UTC `created_at` timestamp between `18:30:00.000Z` and `23:59:59.999Z` on the previous UTC day. Comparing those strings against `${ymd}T00:00:00.000Z` excluded them from the summary.
- **Changes implemented:**
  - Added a reusable `istDayWindow(date)` helper in `server/lib/digest.js` that always specifies `+05:30` explicitly on both `start` (`${ymd}T00:00:00.000+05:30`) and `end` (`${ymd}T23:59:59.999+05:30`).
  - Updated `digestWindow(now)` to delegate to `istDayWindow(new Date(now.getTime() - 24 * 60 * 60 * 1000))`.
- **Files modified:**
  - `server/lib/digest.js`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 1: digestWindow covers full IST day regardless of server local timezone`
  - `BUG 1: runDigest includes late-night/early-IST leads (00:00-05:29 IST) and excludes out-of-window leads`
- **Test results:**
  - Before fix (`TZ=UTC`): **Failed** (`start` was `2026-12-22T00:00:00.000Z` instead of `2026-12-21T18:30:00.000Z`; `Midnight Start` and `Late Night` leads were omitted).
  - After fix (`TZ=UTC` and default local timezone): **Passed**.
- **Remaining limitations:**
  - `POST /api/internal/digest` currently has no authentication/secret check on the endpoint itself; restricting internal routes at the API gateway or with a shared secret is recommended for production hardening.

---

## Incident 2: Leads Today Counter Resets to Zero in Production

- **Original reported problem:** "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."
- **Files and functions investigated:**
  - `server/app.js` (`leadsToday`, `counterDay`, `POST /api/leads`, `GET /api/stats`)
  - `server/db.js` (`openDb`)
  - `server/index.js`
  - `README.md` (production Lambda architecture)
- **Investigation process:**
  Checked where the `leadsToday` value returned by `GET /api/stats` comes from and how it is updated when new leads arrive.
- **Actual root cause:**
  `leadsToday` and `counterDay` were stored in **in-memory JavaScript variables** inside `createApp`:
  ```js
  let leadsToday = 0;
  let counterDay = clock().toDateString();
  ```
  Additionally, `clock().toDateString()` relied on the server's local timezone instead of IST.
- **Technical explanation:**
  In local development, a single long-running Node.js process serves all requests, so the in-memory counter appears consistent until the server restarts. In production, AWS Lambda runs multiple concurrent container instances, freezes idle instances, and shuts them down. Each cold start resets `leadsToday` to `0`, and load-balanced requests hit different instances with inconsistent counts.
- **Changes implemented:**
  - Removed the in-memory `leadsToday` and `counterDay` variables from `server/app.js`.
  - Updated `GET /api/stats` to query SQLite directly for the count of leads whose `created_at` falls within `istDayWindow(clock())`.
  - Added an index on `leads(created_at DESC)` in `server/migrations/005_indexes.sql` to keep the range count fast.
- **Files modified:**
  - `server/app.js`
  - `server/migrations/005_indexes.sql`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 2: leadsToday counter persists across app restarts and separate instances`
- **Test results:**
  - Before fix: **Failed** (new server instance returned `0` instead of `2` for leads already persisted in SQLite).
  - After fix: **Passed** (returns `2`, respecting IST day boundaries across restarts/instances).
- **Remaining limitations:**
  - In production, persistence across Lambda instances depends on using the hosted/shared SQLite database described in `README.md`. A local file-based SQLite database on Lambda's ephemeral `/tmp` filesystem is **not** safe for distributed multi-instance deployments; ensure `DB_PATH`/connection config points to the persistent hosted database in production.

---

## Incident 3: Leads List Takes Several Seconds to Load

- **Original reported problem:** "The leads list takes several seconds to load now that we have a few hundred leads."
- **Files and functions investigated:**
  - `server/app.js` (`GET /api/leads`)
  - `server/migrations/001_init.sql`, `002_notes.sql`
  - `web/src/LeadList.jsx`
  - `README.md` (hosted SQLite ~10 ms round-trip note)
- **Investigation process:**
  Examined the SQL queries issued by `GET /api/leads` and the existing database schema/indexes.
- **Actual root cause:**
  **N+1 query pattern** in `GET /api/leads`, compounded by missing indexes on foreign keys and sort/filter columns:
  - 1 query fetched all rows from `leads`.
  - For each lead, a separate query looked up `users.name` by `owner_id`.
  - For each lead, a separate query ran `SELECT COUNT(*) FROM notes WHERE lead_id = ?`.
- **Technical explanation:**
  With 400 seeded leads, `GET /api/leads` executed up to **801 SQL queries** per page load (1 + 400 owner lookups + 400 note counts). On a hosted SQLite service with ~10 ms network round-trip latency per query, 801 queries take approximately **8 seconds**.
- **Changes implemented:**
  - Replaced the N+1 loop in `GET /api/leads` with a single SQL query using `LEFT JOIN users ON users.id = leads.owner_id` and a grouped `LEFT JOIN` subquery counting notes per `lead_id` (`COALESCE(note_counts.notes_count, 0) AS notes_count`).
  - Added migration `server/migrations/005_indexes.sql` creating:
    - `idx_notes_lead_id` on `notes(lead_id)`
    - `idx_leads_created_at` on `leads(created_at DESC)`
    - `idx_leads_team_owner` on `leads(team, owner_id)`
  - Preserved the exact existing API response contract (array of lead objects with `owner_name` and `notes_count`).
- **Files modified:**
  - `server/app.js`
  - `server/migrations/005_indexes.sql`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 3: GET /api/leads uses a constant number of SQL queries regardless of lead count`
- **Test results:**
  - Before fix: **Failed** (`Expected <= 3 SQL queries, got 202` for 100 leads).
  - After fix: **Passed** (2 SQL queries total: 1 for `currentUser` lookup + 1 for the entire leads list with owner names and note counts).
- **Remaining limitations:**
  - `GET /api/leads` currently returns all scoped leads without pagination. As the table grows into the tens of thousands of leads, adding cursor- or offset-based pagination (`?limit=&offset=`) to both the API and `LeadList.jsx` is recommended.

---

## Incident 4: Sales Managers Can See Other Teams' Leads

- **Original reported problem:** "A sales manager says she can see leads that belong to the Accounts team."
- **Files and functions investigated:**
  - `server/lib/access.js` (`leadScope`)
  - `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`)
- **Investigation process:**
  Audited role-based and team-based access checks across `leadScope()` and every lead-related backend route.
- **Actual root cause:**
  Three authorization gaps existed:
  1. In `server/lib/access.js`, `leadScope(user)` granted unrestricted scope (`1 = 1`) to both `'admin'` and `'manager'`, instead of restricting managers to `leads.team = user.team`.
  2. `GET /api/leads/:id` fetched leads solely by `id` without applying `leadScope(req.user)`.
  3. `POST /api/leads/:id/notes` checked lead existence solely by `id` without applying `leadScope(req.user)`.
  4. Missing/invalid user, role, or team values did not fail closed.
- **Technical explanation:**
  Any manager could list all teams' leads, and any authenticated user (manager or member) could read or post notes on another team's leads by requesting `/api/leads/:id` or `/api/leads/:id/notes` directly.
- **Changes implemented:**
  - Updated `leadScope(user)` in `server/lib/access.js` so:
    - `admin` sees all leads (`1 = 1`).
    - `manager` sees only leads in their team (`leads.team = ?`).
    - `member` sees only leads in their team that are assigned to them or unassigned (`leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`).
    - Missing user, missing `team` (for non-admins), or unknown roles fail closed (`1 = 0`).
  - Applied `leadScope(req.user)` to the SQL `WHERE` clause in both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404 Lead not found` for out-of-scope leads so existence of other teams' leads is not leaked.
- **Files modified:**
  - `server/lib/access.js`
  - `server/app.js`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 4: managers only see their own team leads in list, detail, and notes endpoints`
- **Test results:**
  - Before fix: **Failed** (sales manager received `2` leads instead of `1`).
  - After fix: **Passed** (admin sees both; each manager sees only their own team; cross-team `GET /api/leads/:id` and `POST /api/leads/:id/notes` return `404`; same-team access continues to work).
- **Remaining limitations:**
  - Authentication relies on the `x-user-id` header as designed for this demo app (no login/session/JWT system). In a real deployment, identity must come from a verified server-side session or signed token.

---

## Incident 5: Lead Notes Become Empty After Database Migration

- **Original reported problem:** "After the latest database migration, the notes on every lead show up empty."
- **Files and functions investigated:**
  - `server/migrations/002_notes.sql`
  - `server/migrations/003_notes_content.sql`
  - `server/app.js` (`GET /api/leads/:id`, `POST /api/leads/:id/notes`)
  - `server/seed.js`
  - `data/lead-desk.db` (inspected read-only before migrating)
- **Investigation process:**
  Compared the schema migration history with the `notes` rows in `data/lead-desk.db`. Found that all 399 existing note rows had non-null `body` text and `content = NULL`.
- **Actual root cause:**
  In `server/migrations/003_notes_content.sql` (already applied in production):
  ```sql
  ALTER TABLE notes ADD COLUMN content TEXT;
  UPDATE notes SET content = body WHERE content IS NOT NULL;
  ```
  The `WHERE` clause was inverted (`IS NOT NULL` instead of `IS NULL`). Immediately after `ALTER TABLE`, every row has `content = NULL`, so the `UPDATE` matched zero rows and left `content` empty for all existing notes.
  Additionally, `server/seed.js` inserted only into `body` and omitted `content`, leaving newly seeded notes with `content = NULL` as well.
- **Technical explanation:**
  Because `GET /api/leads/:id` selects `notes.content AS text`, every note whose `content` remained `NULL` displayed blank in the UI.
- **Changes implemented:**
  - Left `server/migrations/003_notes_content.sql` **untouched** (as required by `README.md`, since migrations `001`–`003` have already been applied in production and are recorded in `schema_migrations`).
  - Added a new forward migration `server/migrations/004_backfill_notes_content.sql`:
    ```sql
    UPDATE notes SET content = body WHERE content IS NULL;
    ```
  - Updated `server/seed.js` to populate both `body` and `content` when seeding new databases.
- **Files modified / added:**
  - `server/migrations/004_backfill_notes_content.sql` (new)
  - `server/seed.js`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 5: migrating from 003 state preserves existing notes in content column`
- **Test results:**
  - Before fix: **Failed** (`note.content` was `null` instead of `'Original note body before migration 003'`).
  - After fix: **Passed** (both test DB and local `data/lead-desk.db` now have `399/399` notes with non-null `content`, `null_content: 0`).
- **Remaining limitations:**
  - The legacy `body` column is retained for backwards compatibility until a future release drops it.

---

## Incident 6: Duplicate Leads and Duplicate Thank-You Messages

- **Original reported problem:** "Some people get our thank-you message twice, and their lead shows up twice in the list."
- **Files and functions investigated:**
  - `server/app.js` (`POST /api/leads`)
  - `server/migrations/001_init.sql` (`leads.submission_id`)
  - `server/lib/mailer.js`
  - `web/src/EnquiryForm.jsx`
- **Investigation process:**
  Traced the full enquiry submission flow from the React form through `POST /api/leads`, `mailer.send`, and SQLite insertion.
- **Actual root cause:**
  Three compounding defects:
  1. `leads.submission_id` had **no `UNIQUE` constraint** in the database schema, even though the frontend already sends a UUID `submission_id` per form submission.
  2. `POST /api/leads` **never checked** for an existing `submission_id`, and it called `await mailer.send(...)` **before** inserting the lead into the database. Two concurrent requests with the same `submission_id` both awaited the async mailer and both inserted rows.
  3. `web/src/EnquiryForm.jsx` did **not disable the Send button** or guard against in-flight submits, making double-taps on slow mobile connections send duplicate requests with the same `submission_id`.
- **Technical explanation:**
  Without a unique database constraint and insert-before-email ordering, both sequential retries and concurrent double-taps create duplicate rows in `leads` and duplicate thank-you messages in `outbox`.
- **Changes implemented:**
  - Added migration `server/migrations/006_unique_submission_id.sql` creating a partial unique index:
    ```sql
    CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
      ON leads(submission_id)
      WHERE submission_id IS NOT NULL;
    ```
  - Updated `POST /api/leads` in `server/app.js` to:
    1. Normalize `submission_id` (trim non-empty strings, otherwise `null`).
    2. Insert into `leads` **first** using `INSERT OR IGNORE INTO leads ...`.
    3. If `result.changes === 0` for a non-null `submission_id`, return `200 OK` with `{ id: existing.id, duplicate: true }` **without** sending another thank-you email.
    4. Only call `await mailer.send(...)` and return `201 Created` when the row was actually inserted.
  - Updated `web/src/EnquiryForm.jsx` with a `submitting` state and `inFlight` ref guard to disable the submit button while a request is in progress (while keeping the same `submissionId` if an error occurs so safe retries remain idempotent).
- **Files modified / added:**
  - `server/migrations/006_unique_submission_id.sql` (new)
  - `server/app.js`
  - `web/src/EnquiryForm.jsx`
- **Tests added (`test/regressions.test.js`):**
  - `BUG 6: repeated and concurrent POST /api/leads with same submission_id create only one lead and one email`
- **Test results:**
  - Before fix: **Failed** (concurrent requests returned `[201, 201]` instead of `[200, 201]`).
  - After fix: **Passed** (concurrent and sequential duplicate requests return `201` once and `200` for duplicates, with exactly `1` row in `leads` and `1` email in `outbox`).
- **Remaining limitations:**
  - If an existing production database already contains duplicate non-null `submission_id` values, those duplicates must be reconciled/deduplicated before applying `006_unique_submission_id.sql`.
  - If `mailer.send` throws after the lead is inserted, the lead is saved without a sent email; a durable outbox/retry worker is recommended for guaranteed at-least-once delivery.
