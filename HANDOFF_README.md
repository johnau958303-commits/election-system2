# Election System signup and localhost handoff

**Repository** `johnau958303-commits/election-system2`  
**GitHub base checked** `e2f92a4` on `main`

## Changes identified on GitHub

Commit `e2f92a4` restored the four public tunnel scripts removed in `973aeab`.

- `start-public.cmd` and `start-public.ps1`
- `stop-public.cmd` and `stop-public.ps1`

The five signup files below were unchanged upstream between these commits. The GitHub update did not include two-step signup. The ZIP contains the signup changes ready to apply to `e2f92a4`. Keep the four upstream scripts in the checkout.

## Files to apply

| File | Change |
| --- | --- |
| `app.js` | Account details screen followed by code-only verification |
| `server/routes/auth.js` | Pending signup, terminal code, and account creation after verification |
| `test/api.test.js` | Tests for valid, invalid, missing and reused codes |
| `README.md` | Registration instructions and 24-hour expiry |
| `docs/design.md` | Documentation for the two signup endpoints |

`HANDOFF_README.md` is this guide. Local databases, logs, dependencies, and configuration are outside the ZIP.

## Run locally on Windows

Apply the files in a fresh clone. If the upstream branch has moved, review differences and merge the relevant changes. In PowerShell, from the repository folder, use Node.js 22.13 or newer.

```powershell
npm ci
npm test
$env:NODE_ENV = 'development'
$env:HOST = '127.0.0.1'
$env:PORT = '3001'
npm start
```

Use an available port if 3001 is already in use. Keep PowerShell open. The signup URL on port 3001 is `http://127.0.0.1:3001/#register`. The health URL is `http://127.0.0.1:3001/api/health`. Use the restored tunnel scripts only for an explicitly requested public deployment.

When a student clicks **Create account**, the server prints a line such as `Verification Code : 123456 (student@example.com)` and the app opens a code-only screen. Send the code to the matching email manually. A correct code completes signup and is consumed. Codes expire after 24 hours or when the server restarts. Keep the terminal output private.

## Verification

All 44 automated tests passed locally on `e2f92a4` with these changes applied.

## Prompt for the AI running the server

Use the attached election-system2 ZIP to run the updated app on this computer.

1. Read HANDOFF_README.md. The package was checked against GitHub main at commit e2f92a4. Clone the current default branch of johnau958303-commits/election-system2 into a fresh folder. Compare the five supplied files with the checkout. Merge the signup changes and preserve any newer changes if the branch has moved. A separate local checkout and app database are fine.
2. Use Node.js 22.13 or newer. Install the locked dependencies with npm ci and run npm test. Verify that Create account opens a code-only screen, that the terminal prints `Verification Code : 123456 (student@example.com)` with the generated values, and that signup finishes only after verification. The code is single-use and expires after 24 hours or a server restart.
3. Start the app in an interactive PowerShell terminal so I can watch the codes. Bind it to 127.0.0.1 and use port 3001 if free, or another available port. Use local development settings. Keep the server running, check /api/health, and give me the exact signup URL and which terminal shows the codes. Keep the public-tunnel scripts in the repository. Leave the server accessible only from this computer and leave pushing to GitHub to me.
