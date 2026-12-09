# Mother MFA deployment notes

`mother-mfa.js` contains the maintainable `MotherMFA` Durable Object and the nine Mother-only WebAuthn routes. The live `authworker` bundle preserves the existing `OtpSecondaryStorageObject` and adds `MOTHER_MFA` with SQLite migration tag `v2-mother-mfa`.

Mother identity is derived only from the verified provider subject (`google:<sub>`, `telegram:<id>`, or `email:<lowercase-trimmed-email>`). The deterministic object name is `mother:<provider>:<stable-id>`, so logout never removes MFA state.

For login, `/api/auth/session-token` checks the same object after provider verification. Disabled or absent state follows the existing JWT/queue path. Enabled state returns `MFA_REQUIRED` with a five-minute pre-auth token; the browser calls `/login/options`, completes native `navigator.credentials.get()`, and posts the assertion to `/login/verify`. A successful assertion issues the unchanged Mother JWT claims and cookie, then clears the pre-auth cookie.

No-code, OTP, queue/provisioning, `motherread`, `motherwrite`, and client-site paths are outside this feature boundary.
