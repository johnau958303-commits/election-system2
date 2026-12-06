# Fix for: "Please verify your email address before logging in" after new account creation

## Problem
When creating a new account without restarting the server, the login screen shows "Please verify your email address before logging in". This happens because the old Node.js server process is still running with the old code that requires email verification.

## Root Cause
- The old server process (PID from previous run) is still running on port 3000
- The start script detects the existing server and doesn't load the new code
- The old code sends email verification codes and blocks login until verified
- New code sets `email_verified = 1` immediately on registration

## Solution: Restart the Server Properly

### Step 1: Stop the old server
Open Command Prompt (cmd.exe) and run:
```
cd C:\Users\user\OneDrive - Hong Kong Metropolitan University\桌面\3500
stop-public.cmd
```
or manually kill the node process:
```
taskkill /F /IM node.exe
```

### Step 2: Start the new server
```
start-public.cmd
```

### Step 3: Verify the fix
1. Visit `http://localhost:3000/register`
2. Create a new account
3. You should see: "Account created. You are now logged in."
4. No email verification page should appear

### Step 4: Test login
1. Go to the dashboard
2. You should be logged in immediately
3. No "email verified" prompt should appear

## Code Verification
The following code already handles immediate verification correctly:

### Registration (`server/routes/auth.js`, lines 117-143):
```javascript
// INSERT explicitly sets email_verified = 1
const info = db.prepare(`INSERT INTO users (...) VALUES (..., 1, ...)`).run(...);
return res.status(201).json({
    requiresVerification: false,
    message: 'Account created. You are now logged in.'
});
```

### Login fallback (`server/routes/auth.js`, lines 166-169):
```javascript
if (!row.email_verified) {
    db.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').run(row.id);
    row.email_verified = 1;
}
```

### Test confirmation
Run `npm test` - all 44 tests pass, including:
- Test 14: "registration verifies accounts immediately without a code"
- Test 735: `login.data.user.emailVerified === true`

## Why Restart is Required
The server's `initDb()` function runs `migrateSchema()` on startup, which:
1. Updates ALL existing accounts to `email_verified = 1`
2. Clears the `email_verifications` table
3. Without restart, the old process still has old database state and old route handlers