# Election Management & Voting System

A small, self-contained election platform for a school, club or organization. It provides two-step registration with an emailed six-digit verification code, optional Google Sign-In, candidate nominations, per-election voter rolls used as an email allowlist, single-round and two-round voting, live counting, result publishing, and an administrator console.

The server is Node.js + Express 5, persistence is SQLite through the built-in `node:sqlite` module, and the browser client is a vanilla HTML/CSS/JavaScript single-page application.

## Features

- Two-step registration: account details, then a code-only verification screen
- Six-digit verification codes sent by email (Gmail SMTP or Resend), with a console fallback for local demos
- Codes are single-use, allow five attempts, and expire after 24 hours or a server restart
- Optional Google Sign-In with verified-email account linking
- Role-based access control for voters and administrators (administrators cannot apply as candidates or vote)
- Election setup with nomination, voting, and result dates
- Candidate nominations with portfolio, member-ID, and photo fields
- Administrator review console with approve, reject, return-for-changes, and notes
- Administrator-entered candidates
- Single-round and two-round elections, decided by the number of approved candidates (more than eight uses two rounds, with the top four advancing)
- Per-election open voting or a voter roll used as an email allowlist
- Voter-roll entries can be revoked and work once per round per account
- One vote per eligible voter per round, enforced by a database constraint
- Live counting, turnout, tie detection, and frozen result snapshots
- Multi-seat result publishing
- Administrator audit log for election, review, stage and publishing actions
- Public election information, candidate profiles, and published results
- Health endpoint for hosting checks
- Backup script and an operations runbook
- Automated unit and API integration tests
- GitHub Actions CI for Node.js 22 and 24

## Requirements

- Node.js 22.13 or newer (tested with Node.js 24)
- npm 10 or newer

## Quick start

```powershell
copy .env.example .env   # optional: fill in Gmail SMTP values
npm ci
npm start
```

Open <http://localhost:3000>.

The database is created automatically at `data/election.db` when the app starts. In development, an empty database is seeded with demonstration elections. Use `npm run reset` to rebuild it.

### Demo accounts

Demo accounts are created automatically in development when the database is seeded (`NODE_ENV` is not `production` and `AUTO_SEED` is not `false`).

| Username | Password | Role | Email |
|---|---|---|---|
| `admin` | `Admin1234!` | Administrator | `admin@school.example` |
| `student` | `Student1234!` | Student voter | `student@school.example` |

Administrators cannot vote or apply as candidates. These passwords are public: change them before any real use, or set `NODE_ENV=production` to skip demo seeding.

After voters enter their details and select **Create account**, the website opens a code-only verification screen. The server emails a six-digit code **and** prints a line such as `Verification Code : 123456 (student@example.com)` in the terminal for local demos. The account is created only after the correct code is entered. Codes are single-use, allow five attempts, and expire after 24 hours or a server restart. Rate limits apply: one request per email per minute, five code emails per hour, and 30 registrations per IP per hour. Keep the terminal output private. Demo elections use open voting by default. Administrators can switch an election to voter-roll mode and import a CSV with `external_id,full_name,email`; only accounts using those email addresses may vote.

The **Admin demo** button is shown only when `DEMO_MODE=true`. Normal administrator login works without it.

```powershell
$env:DEMO_MODE = 'true'
npm start
```

### Email

Verification codes are delivered by email when `EMAIL_MODE` is `smtp` or `resend`. Without credentials the app falls back to `console` mode, which prints the code to the terminal (and to `%LOCALAPPDATA%\ElectionSystem\logs\server.out.log` when started with `start-public.cmd`).

**Gmail SMTP** works without a custom domain and can send to any recipient:

```env
EMAIL_MODE=smtp
SMTP_SERVICE=gmail
SMTP_USER=your-email@gmail.com
SMTP_PASS=your-16-char-app-password
MAIL_FROM="Election System <your-email@gmail.com>"
```

Generate the app password at <https://myaccount.google.com/apppasswords> after enabling 2-Step Verification.

**Resend** requires a verified domain before it can send to arbitrary recipients:

```env
EMAIL_MODE=resend
RESEND_API_KEY=re_your_api_key
MAIL_FROM="Election System <noreply@your-domain.example>"
```

Copy [`.env.example`](.env.example) to `.env` and fill in your own values. `.env` is git-ignored and loaded at startup; existing shell variables take precedence.

### Google Sign-In

Google login requires a fixed HTTPS origin. Temporary Cloudflare Quick Tunnel URLs are not suitable.

1. Create an OAuth client in Google Cloud.
2. Add `<origin>/api/auth/google/callback` as an authorized redirect URI.
3. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `PUBLIC_BASE_URL` (or `GOOGLE_REDIRECT_URI`).
4. Restart the server. The Google button appears automatically when configured.

Google accounts must have a verified email address. An existing local account with the same verified email is linked; an unverified local account is linked and its local password is reset.

## Share a temporary public link

`start-public.cmd` starts the server and a Cloudflare Quick Tunnel, prints a `https://<random>.trycloudflare.com` URL, and copies it to the clipboard. `stop-public.cmd` stops both. Server and tunnel logs go to `%LOCALAPPDATA%\ElectionSystem\logs\`.

Quick Tunnel URLs are temporary and are not suitable for Google Sign-In, which requires a fixed HTTPS origin. Keep the terminal output private because it also contains verification codes when email delivery is not configured.

## Scripts

| Command | Purpose |
|---|---|
| `npm start` | Start the server on port 3000 |
| `npm run dev` | Start with Node.js watch mode |
| `npm run seed` | Seed an empty database |
| `npm run reset` | Delete and rebuild the database with demo data |
| `npm test` | Run all unit and API tests |
| `npm run test:coverage` | Run tests with Node.js code coverage |
| `npm run check` | Syntax-check every JavaScript file |
| `npm run backup` | Write a consistent SQLite snapshot with `VACUUM INTO` |

## Configuration

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Bind address |
| `DB_PATH` | `data/election.db` | SQLite database file |
| `NODE_ENV` | unset | `production` disables auto-seeding, forces `Secure` cookies and HSTS, and requires a code secret |
| `DEMO_MODE` | `false` | Enables the administrator demo endpoint and button |
| `AUTO_SEED` | unset | Set to `false` to disable automatic seeding in development |
| `TRUST_PROXY` | unset | Trusted proxy hops or Express trust value, e.g. `1` behind a tunnel |
| `ELECTION_NOW` | unset | Overrides the current time for deterministic tests |
| `PUBLIC_BASE_URL` | unset | Fixed HTTPS origin used for Google OAuth callbacks |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | unset | Google OAuth credentials; hides Google login when unset |
| `GOOGLE_REDIRECT_URI` | derived | Overrides the Google callback URL |
| `EMAIL_MODE` | `console` fallback | Mail delivery: `smtp`, `resend`, `console`, or `test`; falls back to `console` when credentials are missing |
| `EMAIL_TIMEOUT_MS` | `10000` | Timeout for the optional SMTP or Resend delivery request |
| `MAIL_FROM` | derived/unset | Optional sender name and address |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` | `587` / `false` | Optional SMTP server host, port, and TLS flag |
| `SMTP_USER` / `SMTP_PASS` / `SMTP_SERVICE` | unset | SMTP credentials and optional nodemailer service name, e.g. `gmail` |
| `RESEND_API_KEY` | unset | Optional Resend API key |
| `EMAIL_CODE_SECRET` | falls back | Secret used to hash signup codes; falls back to `VOTER_CODE_SECRET`, then `SESSION_SECRET`. One of the three is required in production |
| `VOTER_CODE_SECRET` | unset | Legacy fallback secret, also used by the voter-code helper that only the unit tests exercise |
| `SESSION_SECRET` | unset | Alternative fallback secret for signup-code hashing |
| `DISABLE_RATE_LIMIT` | `false` | Set to `true` to disable the in-memory rate limits (used by tests) |

## Voter rolls (email allowlist)

1. Open an election in the administrator console and choose **Voter roll (email allowlist)** in the setup form, or import a roll.
2. Import a CSV with the columns `external_id,full_name,email`. The importer accepts quoted fields and a header row.
3. Only accounts whose email address matches a roll entry may vote in that election; no codes or emails are involved.
4. The voter registers or signs in with the same email address; the roll entry links to the account on its first vote.
5. The entry allows one vote per round by that account.
6. Administrators can remove an entry from the roll or clear the roll entirely (before any votes are cast).

Open elections do not use the roll. Any verified voter account may vote once per round.

## Project structure

```text
.
|-- app.js                  Browser SPA: routing, pages, API calls, events
|-- index.html              Page shell, layout, and CSS
|-- server.js               HTTP entry point
|-- .env.example            Email and server settings template
|-- start-public.cmd/.ps1   Start the app and a Cloudflare Quick Tunnel
|-- stop-public.cmd/.ps1    Stop the tunnel and the server
|-- server/
|   |-- app.js              Express app, middleware, router mounting
|   |-- auth.js             Password hashing, sessions, guards, origin check
|   |-- google.js           Google OAuth client, PKCE and account linking
|   |-- mailer.js           Email delivery (SMTP, Resend) with console/test fallback
|   |-- voter-codes.js      Reserved helpers; only exercised by the unit tests
|   |-- db.js               SQLite schema, connections, time helpers, transactions
|   |-- helpers.js          Serialization, eligibility, counting, status logic
|   |-- seed.js             Demo data and database rebuild
|   `-- routes/
|       |-- auth.js         Registration, verification, Google login, sessions
|       |-- elections.js    Public election and result APIs
|       |-- nominations.js  Nomination submission and editing
|       |-- votes.js        Vote casting and personal vote lookup
|       `-- admin.js        Lifecycle, candidates, voter rolls, counting, publishing
|-- test/
|   |-- api.test.js         API integration tests
|   `-- unit.test.js        Unit tests for pure helpers
|-- scripts/                Syntax check and database backup utilities
|-- docs/                   Requirements, models, architecture, design, testing, operations, threat model
|-- .github/                CI workflow and Dependabot configuration
`-- data/                   SQLite database (created at runtime)
```

## Architecture summary

The system uses a layered, client-server architecture:

1. **Browser SPA** - renders pages and calls JSON APIs.
2. **Express application** - validates requests, enforces authentication and authorization, and coordinates domain logic.
3. **Domain helpers** - serialize elections and candidates, count votes, derive election status, and freeze results.
4. **SQLite repository** - stores users, sessions, elections, candidates, voter rolls, votes, and result entries.

The frontend follows an MVC-like split: `state` and API loading act as the model, `paint()`/page functions render the view, and the global event handlers act as controllers.

More detail is in [docs/architecture.md](docs/architecture.md).

## Testing

```powershell
npm test
npm run test:coverage
```

The suite covers two-step signup with valid, invalid, missing and reused codes, duplicate email/username handling, login throttling, session guards, election setup, role enforcement, nomination review, open voting, voter-roll email matching and revocation, voting restrictions, duplicate prevention, ties, two-round advancement, multi-seat publishing, stage transitions and date-independent stage jumps, candidate deletion, draft visibility, SQLite persistence, security headers, picture URL hardening, audit-log access, the production demo guard, and the health endpoint. It currently runs 49 automated tests (34 API integration plus 15 unit tests).

## Security notes

This project is suitable for coursework and controlled demonstrations. Before using it for a real election:

- Set `NODE_ENV=production`. The server refuses to start if `DEMO_MODE=true` in production.
- Set `NODE_ENV=production` and a long random `EMAIL_CODE_SECRET` (or `SESSION_SECRET`). Configure `EMAIL_MODE` plus either Gmail SMTP or Resend, and the Google OAuth variables if used.
- Serve the app over HTTPS and set `TRUST_PROXY=1` when it runs behind a trusted reverse proxy or tunnel.
- The in-memory rate limits (login, registration, verification, nominations) are per process; use a shared limiter if running multiple instances.
- Pending signups and their codes are held in memory: a server restart invalidates every unfinished registration. Use a database or Redis if multi-instance deployments are needed.
- Keep `.env` out of version control. If a Gmail app password or Resend key is exposed, revoke and regenerate it immediately.
- Security headers (CSP, HSTS in production, frame and MIME protections) and `Cache-Control: no-store` on API responses are set by default.
- Use voter-roll mode (email allowlist) for elections that need an official eligibility list. Open voting makes every verified account eligible automatically.
- Administrator actions and result publication are audit-logged and visible in the election management page.
- Run `npm run backup` before maintenance and store snapshots on encrypted, off-host storage.
- Review the vote-storage model if ballot secrecy from database administrators is required.
- Add CSRF tokens if the app is embedded in a broader site or if third-party cookies are allowed.

## Deployment

Google OAuth requires a fixed HTTPS callback URL. Use a named Cloudflare Tunnel or another stable deployment; temporary Quick Tunnel URLs are not suitable for Google Sign-In. Set `PUBLIC_BASE_URL` (or `GOOGLE_REDIRECT_URI`) to the fixed HTTPS origin and register `/api/auth/google/callback` in Google Cloud. Set `NODE_ENV=production`, provide a persistent disk for `data/election.db`, and set `TRUST_PROXY=1` if a tunnel or reverse proxy terminates TLS. Configure `EMAIL_MODE` and the matching SMTP or Resend credentials so verification codes reach users by email. Use `/api/health` for readiness checks and `npm run backup` for snapshots. Run `npm run seed` once if an empty database is acceptable. See [docs/operations.md](docs/operations.md) for the runbook.

## Documentation

- [Requirements specification](docs/requirements.md)
- [System models](docs/system-models.md)
- [Architecture](docs/architecture.md)
- [Design and implementation](docs/design.md)
- [Test plan](docs/test-plan.md)
- [Process and agile plan](docs/process-and-agile.md)
- [Operations runbook](docs/operations.md)
- [Threat model](docs/threat-model.md)

## Repository

<https://github.com/johnau958303-commits/election-system2>
