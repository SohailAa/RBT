# EBA Field

Expo app for the RBT pilot. The workspace includes Today, assigned caseload,
server-confirmed active sessions, skill trials, frequency counts and ABC
observations. The existing clinical web app handles MFA enrollment and account
recovery. Set up a synthetic RBT account with MFA, client assignments and an
appointment in a dedicated rehearsal environment.

```sh
cd apps/mobile
npm ci
EXPO_PUBLIC_EBA_API_URL=https://staging.example.com npm start
npm run typecheck
npm run export:ios
npm run export:android
```

Use Node 24.3 or later in the 24 series. The client requires a configured HTTPS
origin for release builds. Enable `EBA_ENABLE_NATIVE=1` only on the approved
PostgreSQL API. SecureStore holds the rotating refresh credential. Access tokens,
clinical content and unsent requests stay in memory. A failed save can be retried
with the same request ID while the session is open.

Bundle exports are development checks. Signed test builds and device acceptance
still require the clinic’s Apple and Google accounts and an approved synthetic
environment. Verify platform screen protection, screen-reader use, large text,
disconnect and retry behavior, clinic-local scheduling and session transfers
between web and mobile before distributing a pilot build.
