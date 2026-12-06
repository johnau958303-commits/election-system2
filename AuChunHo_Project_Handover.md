# AuChunHo_Project_Handover

> Handover prepared: 2026-11-14
> Prepared by: **Au Chun Ho — Member 2, Database & Seed Data**
> Repository: https://github.com/johnau958303-commits/election-system2
> Branch: `main` @ `7a3a21f`
> Sources: repository contents, commit history, CI results, and the handover conversation.
> Items marked **[TO CONFIRM]** still need a human decision or cannot be proven from the repository.

---

## 1. My contribution

### 1.1 Role (confirmed)

I am **Au Chun Ho**, **Member 2** in `TEAM_DIVISION.txt`.

| Item | Detail |
|---|---|
| Module | Database & Seed Data |
| Files owned | `server/db.js`, `server/seed.js` |
| Workload share | 12% (per `TEAM_DIVISION.txt`) |
| Boundaries | No changes to other members' route, auth, helper or frontend files; other modules read and write through the exports of `db.js` |

Caveat for the group leader: Git records every commit under one identity
(`johnau958303-commits`), so the ownership below comes from `TEAM_DIVISION.txt`
and my confirmation, **not** from Git authorship metadata.

### 1.2 What I completed

**`server/db.js` — schema, connection, migrations, time and transactions**

- Defined the full SQLite schema (`SCHEMA`) for nine tables:
  `users`, `sessions`, `email_verifications`, `elections`, `candidates`,
  `voter_roll`, `votes`, `result_entries`, `audit_log`.
- Added referential integrity: foreign keys with `ON DELETE CASCADE` / `SET NULL`,
  and `CHECK` constraints for roles, stage values, `entry_mode`, `round_mode`,
  `voter_mode`, candidate status, result outcome, and boolean flags.
- Enforced core election rules at the storage layer:
  - `votes UNIQUE (election_id, round, voter_id)` — one vote per round per voter.
  - `voter_roll` unique per election by `external_id`, `lower(email)`, and `code_hash`.
  - `result_entries UNIQUE (election_id, round, candidate_id)` — one frozen row per candidate per round.
  - Partial unique indexes for `users.email`, `users.google_sub`,
    `candidates(election_id, user_id)`, and `candidates(election_id, member_id)`.
- Connection setup: singleton `DatabaseSync`, `WAL` journal mode,
  `foreign_keys = ON`, `busy_timeout = 5000`, and automatic creation of the data directory.
- Additive migration path: `addColumns()` inspects `PRAGMA table_info` and adds
  missing columns (`users`, `candidates`, `elections`, `votes`), then creates
  the newer partial indexes defensively.
- Deterministic time support: `now()` honours `ELECTION_NOW` for tests;
  `nowIso()`; `toIso()` converts date-only values to Hong Kong time (+08:00) and
  supports `endOfDay` for closing dates.
- `transaction(fn)` wraps work in `BEGIN IMMEDIATE` with `COMMIT` / `ROLLBACK`.
- Exports used by every other module: `DB_PATH`, `initDb`, `getDb`, `closeDb`,
  `now`, `nowIso`, `toIso`, `transaction`.

**`server/seed.js` — demonstration data and reset tooling**

- Six demo elections covering different lifecycle states:
  `student-council` (Voting open), `arts` (First round), `neighbourhood`
  (Nominations open), `sports` (Draft), `activities` and `library`
  (Results published).
- Demo candidates (`DEMO_CANDIDATES`, `EXTRA_CANDIDATES`), seeded users with
  hashed passwords, and frozen `result_entries` for the published elections.
- `hktIso()` builds relative dates in Hong Kong time so seeded windows stay
  valid regardless of when the demo runs.
- `seedIfEmpty()` is idempotent: it skips seeding when any user or election exists.
- `resetDatabase()` closes the connection, deletes `.db`, `-wal` and `-shm`,
  re-initialises the database, and reseeds.
- CLI entry point supports `npm run seed` and `npm run reset`
  (`node server/seed.js --reset`).

Specific parts written personally: **[TO CONFIRM — add if useful for the assessor,
for example "schema design and migrations", "seed datasets", "time helpers"]**.

### 1.3 Work still in progress / known limits of my module

- **Migrations are additive only.** There is no version table, no ordering, and
  no rollback. A destructive change (rename, type change, drop) still needs manual work.
- **Index creation is best-effort.** `migrateSchema()` catches index errors and
  only logs `Could not create database index`. On a legacy database with
  duplicate emails, the partial unique index would silently not exist.
- **No migration/seed regression test.** Seeding is exercised indirectly by the
  API tests, and `db.js` has no dedicated test file.
- **Seed data contains a hard-coded demo administrator credential.** It is
  development-only and documented, but should never reach a production dataset.
- **No backup-restore verification** for the schema.

### 1.4 Work completed by other members

| Member | Module | Main files |
|---|---|---|
| 1 | System Bootstrap & Deployment | `server.js`, `server/app.js`, start/stop scripts, `package.json` |
| 3 | Authentication & Security | `server/auth.js`, `server/routes/auth.js` |
| 4 | Election Domain & Public API | `server/helpers.js`, `server/routes/elections.js` |
| 5 | Nomination & Voting Workflow | `server/routes/nominations.js`, `server/routes/votes.js` |
| 6 | Admin Backend & Election Lifecycle | `server/routes/admin.js` |
| 7 | Frontend Core Framework | `index.html`, core sections of `app.js` |
| 8 | Student & Public Pages | public/student sections of `app.js` |
| 9 | Admin UI, Testing & QA | admin sections of `app.js`, `test/api.test.js` |

Unassigned by `TEAM_DIVISION.txt` but present in the repository:
`server/google.js`, `server/mailer.js`, `server/voter-codes.js`, `scripts/`,
`docs/`, `.github/`. The group leader should confirm who owns these.

---

## 2. Project understanding

### 2.1 Purpose, users, scope

A small, self-contained election platform for a school, club, or organization.
It covers registration with email verification, nominations and review,
per-election voter rolls with one-time codes, single- and two-round voting,
counting, publishing, and an administrator console.

Users: visitor, voter, candidate, election administrator, election committee,
IT support, external auditor.

In scope: scheduling, registration, Google sign-in (optional), nominations,
eligibility including CSV rolls, voting, counting, ties, multi-seat publishing,
frozen results, public results, and admin reporting.

Out of scope: national or statutory elections, paper ballots, biometrics,
payment, and multi-tenant organization management.

### 2.2 Features, journeys, business rules

Features: email-verified accounts, optional Google login, role-based access,
election setup, nominations with portfolio/member ID/photo, review workflow,
voter rolls with resend/revoke, open or roll-based voting, one vote per round,
two rounds when more than eight candidates are approved, live count, turnout,
tie detection, frozen snapshots, multi-seat publish, audit log, health endpoint.

Journeys: register/login, submit a nomination, vote, review nominations,
count and publish, advance finalists.

Business rules:

1. One vote per voter per round.
2. Only approved candidates appear on the ballot.
3. The top four advance in two-round elections; second-round votes must target
   an advanced candidate.
4. Results stay hidden until published.
5. Elected count must not exceed seats; a boundary tie is reported, not broken
   arbitrarily.
6. Administrators cannot nominate or vote.
7. Nomination editing locks after the deadline, approval, or rejection.
8. `eligible_group` is descriptive; voter-roll mode enforces eligibility against
   the roll.
9. Self-registration grants account-level eligibility; production must verify
   the electoral roll.

### 2.3 Key decisions and reasons

| Decision | Reason |
|---|---|
| Node.js + Express 5 + built-in `node:sqlite` + vanilla SPA | No external database, no build step, portable demo |
| Hybrid incremental process | Plan-driven for vote integrity, agile for UI, matching the course guidance |
| Round mode derived from approved-candidate count (>8 → two rounds) | One rule, no extra administrator input |
| One-time codes hashed with HMAC, bound to account and round | Administrators never see plaintext codes; replay is blocked |
| Frozen `result_entries` written in a transaction | Published results cannot drift |
| Seats respected; boundary tie reported | Avoids arbitrary winners |
| Additive startup migrations | Simple upgrades with no migration tool; limitation documented |
| `DEMO_MODE` blocked in production | Prevents demo credentials reaching production |
| Append-only administrator audit log | Traceability without exposing ballots |

### 2.4 Rejected, deferred, replaced

- Rejected / out of scope: national elections, paper ballots, biometrics,
  payment, multi-tenancy.
- Deferred: browser E2E tests, load tests, accessibility audit, penetration
  test, versioned migrations, frontend module split, ballot anonymisation.
- Deferred then delivered: per-election voter roll and administrator audit log
  (moved to `Done` at `7a3a21f`).
- Replaced: earlier documentation claims that there was no voter roll, no audit
  log and no migrations were corrected at `7a3a21f`.

---

## 3. Current implementation

### 3.1 Implemented vs prototype

Implemented: full API, persistent SQLite storage, sessions, email verification,
optional Google OAuth, nomination workflow, voter rolls, voting, counting,
publishing, audit log, health endpoint, backup script, operations runbook,
42 automated tests, and CI.

Prototype-grade: the frontend is one ~2,400-line script with no automated tests;
ballots are linkable to voters; rate limiting is in-process only; the public demo
depends on a temporary tunnel; there are no versioned migrations or E2E tests.

### 3.2 Technologies

Node.js 22.13+ (verified locally on Node 24.13.1 / npm 11.8.0), Express 5,
`node:sqlite` (`DatabaseSync`, WAL mode), a vanilla HTML/CSS/JavaScript SPA,
scrypt password hashing, HTTP-only session cookies, optional Google OAuth with
PKCE, optional Resend email, GitHub Actions CI (Node 22.x and 24.x), and
PowerShell scripts with a Cloudflare Quick Tunnel for the public demo.

### 3.3 Components

`server.js` (entry), `server/app.js` (factory, middleware, mounting, startup
guards), `server/db.js` (schema, connection, migrations, time, transactions),
`server/auth.js` (hashing, sessions, guards, validation), `server/google.js`
(OAuth), `server/helpers.js` (serialization, counting, audit), `server/routes/*`
(auth, elections, nominations, votes, admin), `server/mailer.js`,
`server/voter-codes.js`, `server/seed.js`, `app.js` + `index.html` (SPA),
`scripts/check.js`, and `scripts/backup.js`.

### 3.4 Database structure (my module)

Nine tables, all defined in `server/db.js`:

| Table | Purpose | Key constraints |
|---|---|---|
| `users` | Accounts, roles, eligibility | `username` unique NOCASE; `email` unique (partial, lower-case); `google_sub` unique (partial); role/flag `CHECK`s |
| `sessions` | Login sessions | PK session ID; FK user with cascade delete; index on user |
| `email_verifications` | Email codes | 1:1 with user; code hash, expiry, attempts |
| `elections` | Election setup and lifecycle | unique `slug`; `entry_mode`, `round_mode`, `voter_mode`, `published` `CHECK`s |
| `candidates` | Nominations and approved candidates | FK election/user; status `CHECK`; unique per election for user and member ID (partial) |
| `voter_roll` | Per-election electorate with one-time codes | unique `(election, external_id)`, `(election, lower(email))`, `(election, code_hash)` |
| `votes` | Cast ballots | **`UNIQUE (election_id, round, voter_id)`**; optional FK to a roll entry |
| `result_entries` | Frozen published results | unique `(election, round, candidate)`; outcome `CHECK` |
| `audit_log` | Administrator action history | append-only; index `(election_id, created_at)` |

Runtime pragmas: WAL journal mode, foreign keys on, 5-second busy timeout.
Additive migrations cover later columns (`users.email_verified`,
`users.auth_provider`, `users.google_sub`, `candidates.member_id`,
`candidates.portfolio`, `candidates.review_note`, `candidates.reviewed_at`,
`candidates.reviewed_by`, `elections.voter_mode`, `votes.voter_roll_id`).

### 3.5 Interfaces relevant to my module

- `initDb()` / `getDb()` / `closeDb()` — one shared connection; every route module imports these.
- `transaction(fn)` — used by publishing and other multi-write operations.
- `now()` / `nowIso()` / `toIso()` — used by routes and tests; `ELECTION_NOW` makes tests deterministic.
- `seedIfEmpty()` — called from `server/app.js` in non-production when `AUTO_SEED !== 'false'`.
- `resetDatabase()` / `node server/seed.js --reset` — rebuilds demo data; the
  server must be stopped because it deletes the database and WAL files.

### 3.6 Dependencies on other members

`db.js` is a shared dependency: route modules, auth, helpers and tests all import
it, so schema changes need coordination with Members 3–6 and 9. `seed.js` depends
on `auth.js` for password hashing and on the schema in `db.js`. `server/app.js`
(Member 1) decides whether seeding runs at startup.

### 3.7 Setup and execution

```powershell
npm install
npm start            # http://localhost:3000
npm run dev          # watch mode
npm run seed         # seed only if the database is empty
npm run reset        # delete and rebuild demo data
npm test
npm run test:coverage
npm run check
npm run backup [path]
```

`DB_PATH` selects the database file (default `data/election.db`). In development
the app seeds demo data unless `AUTO_SEED=false`. A demo administrator and demo
voters are created by `seed.js`; their credentials are documented in `README.md`
and are not repeated in this handover.

Environment variables: `PORT`, `HOST`, `DB_PATH`, `NODE_ENV`, `DEMO_MODE`,
`AUTO_SEED`, `TRUST_PROXY`, `ELECTION_NOW`, `PUBLIC_BASE_URL`, Google variables,
`EMAIL_MODE`, `EMAIL_TIMEOUT_MS`, `RESEND_API_KEY`, `MAIL_FROM`,
`VOTER_CODE_SECRET`, `EMAIL_CODE_SECRET`. The app reads the process environment
directly; `.env` is not auto-loaded.

---

## 4. Files and versions

All at commit **`7a3a21f`** unless stated. Code is unchanged since `b31af21`;
only documentation changed at `7a3a21f`.

| Path | Purpose | Version | Owner | Inspected? | Send to leader? |
|---|---|---|---|---|---|
| `README.md` | Overview, features, scripts, config | `7a3a21f` | Unassigned | Yes (most sections) | Optional |
| `TEAM_DIVISION.txt` | Nine-module split | `7a3a21f` | Group | Partially | **Yes** |
| `package.json` | Scripts, dependencies, Node engine | `7a3a21f` | Member 1 | Yes | Optional |
| `package-lock.json` | Dependency lockfile | `7a3a21f` | Member 1 | No | Optional |
| `.env.example` | Environment template (no secrets) | `7a3a21f` | Unassigned | Yes | Optional |
| `.gitignore` | Ignores modules, data, logs, `.env`, PDFs | `7a3a21f` | Unassigned | Yes | No |
| `.github/workflows/ci.yml` | CI pipeline | `7a3a21f` | Member 9 | Yes | Optional |
| `.github/dependabot.yml` | Dependency update config | `7a3a21f` | Unassigned | No | No |
| `docs/requirements.md` | SRS and traceability | `7a3a21f` (rewritten) | Unassigned | Yes (full) | **Yes** |
| `docs/architecture.md` | 4+1 views, patterns, risks | `7a3a21f` (edited) | Unassigned | Partially | **Yes** |
| `docs/design.md` | Data model, modules, API | `7a3a21f` (edited) | Unassigned | Partially | **Yes** |
| `docs/system-models.md` | Context, use-case, class, sequence, state models | `7a3a21f` | Unassigned | Partially | **Yes** |
| `docs/test-plan.md` | T-01–T-30, checklist, coverage | `7a3a21f` (rewritten) | Member 9 | Yes (full) | **Yes** |
| `docs/process-and-agile.md` | Process, backlog, sprints, risks | `7a3a21f` (edited) | Unassigned | Yes (full) | **Yes** |
| `docs/threat-model.md` | Assets, threats, mitigations | `7a3a21f` | Unassigned | Partially | **Yes** |
| `docs/operations.md` | Deploy, backup, maintenance | `7a3a21f` | Unassigned | Partially | **Yes** |
| **`server/db.js`** | **Schema, connection, migrations, time, transactions** | **`7a3a21f`** | **Au Chun Ho (Member 2)** | **Yes (full)** | **Yes — my deliverable** |
| **`server/seed.js`** | **Demo data and seed/reset CLI** | **`7a3a21f`** | **Au Chun Ho (Member 2)** | **Yes (structure and key functions)** | **Yes — my deliverable** |
| `server.js` | Process entry point | `7a3a21f` | Member 1 | Partially | No |
| `server/app.js` | App factory, guards, mounting | `7a3a21f` | Member 1 | Partially | No |
| `server/auth.js` | Hashing, sessions, rate limits | `7a3a21f` | Member 3 | Partially | No |
| `server/routes/auth.js` | Register/login/Google/demo | `7a3a21f` | Member 3 | Partially | No |
| `server/helpers.js` | Serialization, counting, audit | `7a3a21f` | Member 4 | Partially | No |
| `server/routes/elections.js` | Public election APIs | `7a3a21f` | Member 4 | No | No |
| `server/routes/nominations.js` | Nomination APIs | `7a3a21f` | Member 5 | No | No |
| `server/routes/votes.js` | Voting APIs | `7a3a21f` | Member 5 | No | No |
| `server/routes/admin.js` | Admin lifecycle, rolls, audit | `7a3a21f` | Member 6 | Partially | No |
| `server/google.js` | OAuth | `7a3a21f` | Unassigned | No | No |
| `server/mailer.js` | Email delivery | `7a3a21f` | Unassigned | No | No |
| `server/voter-codes.js` | One-time code hashing | `7a3a21f` | Unassigned | No | No |
| `app.js` | Browser SPA | `7a3a21f` | Members 7–9 | No (search only) | No |
| `index.html` | SPA shell | `7a3a21f` | Member 7 | No | No |
| `test/api.test.js` | 30 API integration tests | `7a3a21f` | Member 9 | Partially | No |
| `test/unit.test.js` | 12 unit tests | `7a3a21f` | Member 9 | Partially | No |
| `scripts/check.js` | Syntax check | `7a3a21f` | Member 1 | Partially | No |
| `scripts/backup.js` | `VACUUM INTO` snapshot | `7a3a21f` | Unassigned | Partially | No |
| `start-public.ps1` / `.cmd` | App plus Cloudflare Quick Tunnel | `7a3a21f` | Member 1 | Partially | No |
| `stop-public.ps1` / `.cmd` | Stop public session and server | `7a3a21f` | Member 1 | No | No |
| `AuChunHo_Project_Handover.md` | This handover document | uncommitted/working copy | Au Chun Ho | Yes | **Yes** |

### Latest authoritative version

- **Authoritative:** `main` @ `7a3a21f`; CI on this SHA: **success**.
- **Outdated alternatives:**
  - `b31af21` — same code, stale documentation (81.5% coverage, only T-01–T-15,
    "no voter roll / no audit log / no migrations").
  - `3f8defd`, `4b95312` — older code.
  - Remote Dependabot branches (`checkout-7`, `setup-node-7`,
    `google-auth-library-11.3.4`) — unmerged, not authoritative.
  - Any older local zip or export.

---

## 5. Testing and problems

### 5.1 Tests run in this session

Environment: Windows, Node 24.13.1, npm 11.8.0.

| Action | Command | Result |
|---|---|---|
| Full suite | `npm test` | 42 tests, 42 pass, 0 fail, ≈4.0 s |
| Full suite again | `npm test` | 42 tests, 42 pass, 0 fail, ≈1.5 s |
| Coverage | `npm run test:coverage` | 78.82% lines / 65.93% branches / 83.33% functions |
| CI on `7a3a21f` | GitHub Actions | success |
| Git sync | `git fetch` / `git status` | `main` = `origin/main`, 0 ahead / 0 behind |

Coverage of my module: **`server/db.js` 95.36% lines**, **`server/seed.js`
93.43% lines**. Tests exercising my work include API 10 (data persisted to
SQLite on disk), the `toIso` unit test, and every API test that relies on
`DB_PATH`, seeding and transactions.

### 5.2 Not tested

Browser end-to-end flows, Google OAuth with live credentials, real Resend email,
Cloudflare tunnel scripts, load/stress/soak tests, accessibility, penetration
testing, parallel-process duplicate votes, and database restore from backup.
These were verified as **absent**, not as working.

### 5.3 Known problems

1. **Documentation drift (fixed at `7a3a21f`)** — the docs incorrectly stated
   there was no voter roll, no audit log and no migrations, and had stale
   coverage and test counts. Fix verified by re-reading the files, running
   42/42 tests, and confirming CI success.
2. **Coverage below the 80% exit target** — 78.82%; now documented as an open
   item rather than claimed as met.
3. **Git history cannot evidence per-member contribution** — one identity for
   all commits, while `TEAM_DIVISION.txt` lists nine members.

### 5.4 Suspected issues (unconfirmed)

- **Silent index failure:** `migrateSchema()` catches errors when creating
  partial unique indexes and only warns (`server/db.js`). On a legacy database
  with duplicates, a uniqueness rule could be missing without blocking startup.
  Not reproduced; would need a deliberately dirty database.
- **No versioned migrations:** the additive-only strategy means renames and
  drops are manual.
- **Ballot linkability:** `votes` stores `voter_id` with the candidate. This is
  defined in my schema and documented as a known limitation; no exploit was tried.
- **Hard-coded demo credential in seed data:** development-only, but must never
  be used against production data.
- **Rate limiting is in-process only** (Member 3's module, but relevant to the
  shared schema).

### 5.5 Fixes attempted and verification

- Documentation alignment at `7a3a21f`: six files updated; diff re-read;
  Markdown tables validated; `npm test` 42/42; CI success. **Verified.**
- No schema or seed code was changed during this handover.
- Earlier commits `3f8defd` and `b31af21` claim fixes for election rounds,
  publishing, voter-roll edge cases, security and audit logging; their specifics
  were not independently re-verified in this session.

### 5.6 Unresolved questions and next actions

1. Add a versioned migration mechanism (`PRAGMA user_version` or a migrations
   table), or formally accept additive-only migrations.
2. Fail loudly rather than silently when a uniqueness index cannot be created.
3. Add a dedicated test for `seedIfEmpty()` idempotency and `resetDatabase()`.
4. Decide whether ballot privacy is fixed or remains documented future work.
5. Confirm owners for `google.js`, `mailer.js`, `voter-codes.js`, `docs/` and `scripts/`.
6. Merge or close the Dependabot pull requests.

---

## 6. AI involvement

### 6.1 How AI was used in this conversation

- Read and analysed the repository: file inventory, line counts, `db.js` in
  full, `seed.js` structure, schema, routes, guards, scripts, test names and Git
  history.
- Extracted text from the seven lecture PDFs (Sommerville chapters 2–8) with a
  small Node/zlib script because the PDFs were not directly readable; the text
  was used only to cross-check topic coverage.
- Identified documentation/code inconsistencies and proposed fixes.
- Edited six documentation files (requirements, architecture, design, test plan,
  process plan, README) and pushed commit `7a3a21f`.
- Ran `npm test` and `npm run test:coverage`, checked Markdown tables, and
  confirmed CI status via the public GitHub API.
- No application code, schema, seed data or configuration was modified.

### 6.2 Reviewed, changed or tested by me

- Confirmed my identity as Member 2 and ownership of `server/db.js` and
  `server/seed.js`.
- **[TO CONFIRM]** Whether I reviewed the documentation diff line by line before
  it was committed.
- The automated verification (42/42 tests, coverage numbers, CI success) was run
  in this session; raw results are recorded in §5.1.

### 6.3 Awaiting verification

- Accuracy of the module description in §1.2 against my actual contribution.
- Whether FR-29 (audit log) should be `Must` or `Should`.
- Whether the 80% coverage target should stay.
- Ownership of the unassigned files listed in §1.4.
- AI involvement in the three earlier commits: unknown; no claim is made.

---

## 7. Handover checklist

### 7.1 Files to send

Send the repository URL plus this document, or a zip at `7a3a21f` excluding
ignored paths:

1. `AuChunHo_Project_Handover.md` (this document)
2. `README.md`
3. `TEAM_DIVISION.txt`
4. `docs/` — all eight Markdown files
5. `package.json`, `package-lock.json`, `.env.example`
6. `server/db.js`, `server/seed.js` — **my deliverables**
7. The rest of `server/` for integration context
8. `app.js`, `index.html`, `server.js`
9. `test/api.test.js`, `test/unit.test.js`
10. `scripts/check.js`, `scripts/backup.js`
11. `start-public.ps1` / `.cmd`, `stop-public.ps1` / `.cmd`
12. `.github/workflows/ci.yml`, `.github/dependabot.yml`

Do **not** send: `node_modules/`, `data/` (runtime database), `.env` (secrets),
`*.log`, and lecture PDFs (course material, ignored by Git).

### 7.2 Missing files and unavailable information

| Item | Status | Note |
|---|---|---|
| Member names ↔ modules | **Partially resolved** | My slot (2) is confirmed; other names are still missing |
| Per-member contribution log | **Missing** | Git has one identity |
| Sprint, stand-up, retrospective records | **Missing** | No records in the repository |
| Task board or issues | **Missing** | None referenced |
| Screenshots or demo video | **Missing** | Not in the repository |
| Slides or final report | **Missing** | Not in the repository |
| CI logs | Online only | Public API confirmed success; local `gh` is unauthenticated |
| Google and Resend secrets | Not available by design | Optional integrations |
| Demo database `data/election.db` | Not shared | Regenerate with `npm run seed` or `npm run reset` |
| Standalone migration notes | **Missing** | Migration logic lives only in `db.js` |

### 7.3 Access limitations

- The GitHub API was reachable unauthenticated; run status was confirmed, but job
  logs were not downloaded.
- The local `gh` CLI was not authenticated.
- PDFs were not natively readable by the model; text was extracted programmatically.
- The application was not started in a browser during this session; behavioural
  evidence comes from tests and code inspection.
- I cannot verify who physically typed which line; ownership follows
  `TEAM_DIVISION.txt` plus member confirmation.

### 7.4 How to continue my work

1. Clone the repository, check out `main` @ `7a3a21f`, run `npm install` and
   `npm test` (expect 42/42).
2. Read `server/db.js` in order: `SCHEMA` → `addColumns` → `migrateSchema` →
   `initDb` → `now`/`toIso` → `transaction` → exports.
3. Read `server/seed.js` in order: demo constants → `hktIso` → `seedIfEmpty` →
   `resetDatabase` → CLI block.
4. To change the schema: add the column to `SCHEMA` **and** to `migrateSchema`
   for existing databases, update the ER diagram in `docs/design.md`, then run
   the tests.
5. To add demo data: extend the election and candidate constants, keep relative
   dates via `hktIso()`, and keep `seedIfEmpty()` idempotent.
6. To test a reset: stop the server, run `npm run reset`, then start the server.
