# Auth Session + MFA + Device Lock Implementation Guide

## Scope

This guide covers only the Auth Worker login/session layer and its frontend session gate. Do not change Gateway Worker, MotherRead, MotherWrite, Neon transactions, Queue payloads, `sub/accountId` lookup, Mother scope matching, or existing profile save/update flow.

The implementation name is **Auth Session Gate: MFA-Then-Device Lock**.

## Live-checked current paths

### Mother

Frontend calls:

```text
GET  /api/auth/get-session
POST /api/auth/session-token
```

Auth Worker MFA routes:

```text
GET  /api/auth/mother/mfa/status
POST /api/auth/mother/mfa/client/options
POST /api/auth/mother/mfa/client/verify
POST /api/auth/mother/mfa/nominee/options
POST /api/auth/mother/mfa/nominee/verify
POST /api/auth/mother/mfa/login/options
POST /api/auth/mother/mfa/login/verify
POST /api/auth/mother/mfa/credential/revoke
POST /api/auth/mother/mfa/disable
```

Current Mother MFA state already stores `mfa_enabled`, client credential and nominee credential in the identity-scoped MFA DO. Login accepts either active client or active nominee WebAuthn credential. MFA pre-auth is five minutes and the final Mother JWT is issued only after successful MFA.

### No-code

Frontend calls:

```text
GET  /api/auth/tenant/session
POST /api/auth/tenant/session-token
```

Login handlers:

```text
GET  /api/auth/tenant/callback/google
POST /api/auth/tenant/email/start
POST /api/auth/tenant/email/verify
POST /api/auth/tenant/telegram/request-link
POST /api/auth/tenant/telegram/verify
```

Current No-code Google, Email and Telegram flows issue the No-code JWT after provider/OTP/Telegram verification. A permanent No-code MFA/device gate is not currently present.

## Required scoped identity keys

```text
Mother:
mother|provider|accountId

No-code:
hostname|provider|accountId
```

Do not use one global DO. Do not use one DO per request. The same provider account gets one Mother DO plus one separate DO for each No-code hostname.

## Required final login order

```text
1. Verify provider/OTP/Telegram identity.
2. Resolve provider and accountId (and hostname for No-code).
3. Read the scoped permanent DO.
4. If mfa_enabled=true, issue only a five-minute pre-auth token.
5. Verify either active client or active nominee WebAuthn credential.
6. Check the current device/session state.
7. On a fresh fully verified login, atomically replace the old active session/device.
8. Issue the final JWT only after the previous steps succeed.
```

If `mfa_enabled=false`, skip step 5 but still perform the device registration/check before issuing the final JWT.

## Required session gate behavior

The following endpoints must perform the same scoped session/device check before returning a session or refreshed JWT:

```text
Mother:
/api/auth/get-session
/api/auth/session-token

No-code:
/api/auth/tenant/session
/api/auth/tenant/session-token
```

The gate must return a terminal 401 response for a wrong device or replaced session:

```json
{"error":"DEVICE_MISMATCH"}
```

or:

```json
{"error":"SESSION_REPLACED"}
```

The frontend must not retry these as transient failures. It must clear local auth state and route to the relevant login page.

## Permanent DO state

Keep only current state; do not retain unbounded login history:

```text
mfa_enabled
client credential
nominee credential
active_session_id
active_device_public_key (or device key identifier)
active_device_id
last_seen_at
current rate-window state
```

Five-minute challenges and rate-window counters may expire/delete as they do now. Do not call `deleteAll()` for normal expiry. Replace the active session/device atomically after a new verified login. MFA credentials remain until explicitly revoked or MFA is disabled.

## Device behavior

```text
Existing session + matching device:
  allow session/refresh.

Existing session + wrong device:
  return DEVICE_MISMATCH; do not replace the DO.

Fresh provider login + required MFA success on a new device:
  replace old active session/device; issue the new JWT.

Old device after replacement:
  return SESSION_REPLACED on its next session/refresh check.
```

A stolen old JWT must never be sufficient to replace the DO state. Replacement requires a fresh provider login and, when enabled, successful client/nominee MFA.

## Frontend files updated in this branch

```text
src/lib/authWorker.ts
src/mysite/lib/authWorker.ts
src/components/DashboardRoute.tsx
```

The frontend now treats `401/403`, `DEVICE_MISMATCH`, `SESSION_REPLACED`, `SESSION_REVOKED`, and context-invalid errors as terminal session failures. Mother dashboard routing fails closed instead of mounting the dashboard after an Auth Worker check failure. The No-code helper also stops retrying terminal session failures.

## Backend files to implement/deploy later

```text
cloudflare/authworker/mother-mfa.js
cloudflare/authworker/no-code-tenant-routes.js
cloudflare/authworker/login_pipeline_patch.py
cloudflare/authworker/deploy-telegram-login.py
```

Recommended implementation structure:

```text
shared scoped-session helper
  - derive Mother/No-code scope key
  - read/check/replace current DO state
  - never expose private device keys
  - return DEVICE_MISMATCH / SESSION_REPLACED

Mother session-token path
  - MFA gate first
  - device gate second
  - final JWT last

No-code Google/Email/Telegram paths
  - provider verification first
  - scoped MFA gate if enabled
  - device gate second
  - final No-code JWT last

Mother and No-code session/session-token paths
  - run the same gate before returning current/renewed session
```

Keep the existing five-minute Telegram/Email/Google temporary state, existing queue/provisioning payload, and existing Neon transaction unchanged.

## Verification checklist before deployment

- `node --check` passes for the transformed Worker bundle.
- Existing MFA client/nominee registration, revoke and disable routes remain unchanged.
- Mother MFA pre-auth cannot directly access dashboard APIs.
- No-code hostname is included in the session DO key and JWT domain check.
- New login replaces only current session/device state; MFA credentials remain.
- Old device receives `SESSION_REPLACED` on the next session refresh.
- Wrong device receives `DEVICE_MISMATCH` and cannot replace the DO.
- Five-minute rate/challenge expiry still deletes only temporary state.
- No Neon, Queue, Gateway, MotherRead or MotherWrite files are changed by this feature.
- Deploy only after the live Worker binding/DO namespace is confirmed; this frontend commit does not deploy the Worker.
