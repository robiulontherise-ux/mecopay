// Mother Dashboard MFA: identity-scoped WebAuthn state and handlers.
// This module is injected into the existing Auth Worker bundle at deployment.
const MOTHER_MFA_RP_ID = 'mecopay.space';
const MOTHER_MFA_ORIGIN = 'https://mecopay.space';
const MOTHER_MFA_RP_NAME = 'MecoPay';
const MOTHER_MFA_TTL_SECONDS = 300;

function motherMfaJson(c, payload, status = 200) {
  const response = c.json(payload, status);
  response.headers.set('Cache-Control', 'no-store, max-age=0');
  response.headers.set('Pragma', 'no-cache');
  return response;
}
function motherMfaB64(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}
function motherMfaIdentity(sub) {
  if (typeof sub !== 'string') throw new Error('INVALID_MOTHER_IDENTITY');
  const match = /^(google|telegram|email):(.+)$/.exec(sub);
  if (!match) throw new Error('INVALID_MOTHER_IDENTITY');
  const provider = match[1];
  const stable = provider === 'email' ? match[2].trim().toLowerCase() : match[2];
  if (!stable || stable.length > 512) throw new Error('INVALID_MOTHER_IDENTITY');
  return { provider, stable, key: `${provider}:${stable}`, objectName: `mother:${provider}:${stable}` };
}
function motherMfaStub(env, identity) {
  if (!env.MOTHER_MFA) throw new Error('MOTHER_MFA_NOT_CONFIGURED');
  return env.MOTHER_MFA.get(env.MOTHER_MFA.idFromName(identity.objectName));
}
async function motherMfaState(env, identity, action, fields = {}) {
  const response = await motherMfaStub(env, identity).fetch('https://mother-mfa.internal/', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, ...fields }),
  });
  if (!response.ok) throw new Error('MOTHER_MFA_STORAGE_FAILED');
  return response.json();
}
async function motherMfaClaims(c) {
  const header = c.req.header('Authorization') || '';
  const bearer = /^Bearer\s+(.+)$/i.exec(header)?.[1] || ncCookie(c.req.raw, '__Host-mecopay_jwt') || ncCookie(c.req.raw, '__Host-mecopay_mfa_pre_auth');
  if (!bearer) throw new Error('UNAUTHENTICATED');
  const claims = await mobileVerifyJwt(bearer, c.env);
  if (claims.iss !== c.env.BETTER_AUTH_URL || claims.surface !== 'mother' || !['mother-dashboard', 'mother-mfa-preauth'].includes(claims.aud) || claims.domain !== 'mecopay.space') throw new Error('MOTHER_LOGIN_REQUIRED');
  const identity = motherMfaIdentity(claims.sub);
  return { claims, identity };
}
function motherMfaError(c, error) {
  const code = error instanceof Error ? error.message : 'MOTHER_MFA_FAILED';
  const status = code === 'UNAUTHENTICATED' || code === 'MOTHER_LOGIN_REQUIRED' ? 401 : code.startsWith('INVALID_') ? 400 : code === 'MFA_REQUIRED' ? 403 : 503;
  return motherMfaJson(c, { error: code }, status);
}
function motherMfaCredentialView(record) {
  if (!record) return null;
  return { id: record.id, role: record.role, deviceName: record.deviceName || null, createdAt: record.createdAt, lastUsedAt: record.lastUsedAt || null, revoked: !!record.revoked };
}
async function motherMfaStatus(c) {
  try { const { identity } = await motherMfaClaims(c); const state = (await motherMfaState(c.env, identity, 'read')).state; return motherMfaJson(c, { enabled: !!state.mfa_enabled, mfa_enabled: !!state.mfa_enabled, client: motherMfaCredentialView(state.client), nominee: motherMfaCredentialView(state.nominee) }); } catch (e) { return motherMfaError(c, e); }
}
async function motherMfaRegistrationOptions(c, role) {
  try {
    const { claims, identity } = await motherMfaClaims(c);
    const stored = (await motherMfaState(c.env, identity, 'read')).state;
    if (role === 'nominee' && (!stored.mfa_enabled || !stored.client || stored.client.revoked)) return motherMfaJson(c, { error: 'CLIENT_CREDENTIAL_REQUIRED' }, 409);
    const excludeCredentials = [stored.client, stored.nominee].filter(x => x && !x.revoked).map(x => ({ id: x.id, transports: x.transports || ['internal'] }));
    const options = await generateRegistrationOptions({ rpName: MOTHER_MFA_RP_NAME, rpID: MOTHER_MFA_RP_ID, userName: identity.key, userDisplayName: claims.name || claims.email || identity.key, userID: identity.key, timeout: 120000, attestationType: 'none', excludeCredentials, authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' } });
    await motherMfaState(c.env, identity, 'challenge', { challenge: options.challenge, type: role, expiresAt: Date.now() + MOTHER_MFA_TTL_SECONDS * 1000 });
    return motherMfaJson(c, options);
  } catch (e) { return motherMfaError(c, e); }
}
async function motherMfaRegistrationVerify(c, role) {
  try {
    const { claims, identity } = await motherMfaClaims(c); const body = await c.req.json().catch(() => ({}));
    const stored = (await motherMfaState(c.env, identity, 'read')).state; const challenge = stored.challenge;
    if (!challenge || stored.challengeType !== role || !stored.challengeExpiresAt || stored.challengeExpiresAt <= Date.now()) return motherMfaJson(c, { error: 'CHALLENGE_EXPIRED' }, 410);
    const verification = await verifyRegistrationResponse({ response: body.credential || body, expectedChallenge: challenge, expectedOrigin: MOTHER_MFA_ORIGIN, expectedRPID: MOTHER_MFA_RP_ID, requireUserVerification: true });
    if (!verification.verified || !verification.registrationInfo) return motherMfaJson(c, { error: 'REGISTRATION_NOT_VERIFIED' }, 400);
    const info = verification.registrationInfo; const credential = { id: info.credential.id, publicKey: motherMfaB64(info.credential.publicKey), counter: info.credential.counter, transports: body.credential?.response?.transports || body.response?.transports || ['internal'], role, deviceName: typeof body.deviceName === 'string' ? body.deviceName.slice(0, 120) : null, createdAt: Date.now(), lastUsedAt: null, revoked: false };
    await motherMfaState(c.env, identity, 'writeCredential', { role, credential, enabled: role === 'client' ? true : stored.mfa_enabled });
    return motherMfaJson(c, { ok: true, enabled: true, mfa_enabled: true, credential: motherMfaCredentialView(credential) });
  } catch (e) { return motherMfaError(c, e); }
}
async function motherMfaLoginOptions(c) {
  try { const { identity } = await motherMfaClaims(c); const stored = (await motherMfaState(c.env, identity, 'read')).state; if (!stored.mfa_enabled) return motherMfaJson(c, { error: 'MFA_NOT_ENABLED' }, 409); const allowCredentials = [stored.client, stored.nominee].filter(x => x && !x.revoked).map(x => ({ id: x.id, transports: x.transports || ['internal'] })); const options = await generateAuthenticationOptions({ rpID: MOTHER_MFA_RP_ID, allowCredentials, userVerification: 'required', timeout: 120000 }); await motherMfaState(c.env, identity, 'challenge', { challenge: options.challenge, type: 'login', expiresAt: Date.now() + MOTHER_MFA_TTL_SECONDS * 1000 }); return motherMfaJson(c, options); } catch (e) { return motherMfaError(c, e); }
}
async function motherMfaAssertion(c, action) {
  try {
    const { claims, identity } = await motherMfaClaims(c); const body = await c.req.json().catch(() => ({})); const stored = (await motherMfaState(c.env, identity, 'read')).state; const challenge = stored.challenge;
    if (!stored.mfa_enabled || !challenge || stored.challengeType !== 'login' || stored.challengeExpiresAt <= Date.now()) return motherMfaJson(c, { error: 'CHALLENGE_EXPIRED' }, 410);
    const credentialId = body.credential?.id || body.id; const credential = [stored.client, stored.nominee].find(x => x && !x.revoked && x.id === credentialId); if (!credential) return motherMfaJson(c, { error: 'CREDENTIAL_NOT_ALLOWED' }, 403);
    const verification = await verifyAuthenticationResponse({ response: body.credential || body, expectedChallenge: challenge, expectedOrigin: MOTHER_MFA_ORIGIN, expectedRPID: MOTHER_MFA_RP_ID, credential: { id: credential.id, publicKey: Uint8Array.from(atob(credential.publicKey.replace(/-/g, '+').replace(/_/g, '/') + '=='), x => x.charCodeAt(0)), counter: credential.counter }, requireUserVerification: true });
    if (!verification.verified) return motherMfaJson(c, { error: 'ASSERTION_NOT_VERIFIED' }, 401);
    if (action === 'disable') { await motherMfaState(c.env, identity, 'disable', { credentialId }); return motherMfaJson(c, { ok: true, enabled: false, mfa_enabled: false }); }
    await motherMfaState(c.env, identity, 'touch', { credentialId, counter: verification.authenticationInfo?.newCounter });
    if (claims.aud === 'mother-mfa-preauth') {
      const now = Math.floor(Date.now() / 1000);
      const finalClaims = { iss: c.env.BETTER_AUTH_URL, sub: claims.sub, aud: 'mother-dashboard', surface: 'mother', domain: 'mecopay.space', iat: now, exp: now + 7 * 24 * 60 * 60, jti: crypto.randomUUID(), ...(claims.name ? { name: claims.name } : {}), ...(claims.email ? { email: claims.email } : {}) };
      const token = await signAuthJwt(c.env.JWT_PRIVATE_KEY, finalClaims);
      const response = motherMfaJson(c, { ok: true, token, token_type: 'Bearer', expires_in: 7 * 24 * 60 * 60, enabled: true, mfa_enabled: true });
      response.headers.append('Set-Cookie', `__Host-mecopay_jwt=${token}; Max-Age=${7 * 24 * 60 * 60}; Path=/; Secure; HttpOnly; SameSite=Lax`);
      response.headers.append('Set-Cookie', '__Host-mecopay_mfa_pre_auth=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax');
      return response;
    }
    return motherMfaJson(c, { ok: true, enabled: true, mfa_enabled: true });
  } catch (e) { return motherMfaError(c, e); }
}
async function motherMfaRevoke(c) {
  try { const { claims, identity } = await motherMfaClaims(c); const body = await c.req.json().catch(() => ({})); const id = typeof body.credentialId === 'string' ? body.credentialId : ''; if (!id) return motherMfaJson(c, { error: 'INVALID_CREDENTIAL_ID' }, 400); const result = await motherMfaState(c.env, identity, 'revoke', { credentialId: id }); return motherMfaJson(c, result); } catch (e) { return motherMfaError(c, e); }
}

var MotherMFA = class {
  constructor(state) { this.state = state; }
  async fetch(request) {
    if (request.method !== 'POST') return Response.json({ error: 'METHOD_NOT_ALLOWED' }, { status: 405 });
    const body = await request.json().catch(() => ({}));
    const current = await this.state.storage.get('state') || { mfa_enabled: false, client: null, nominee: null, challenge: null, challengeType: null, challengeExpiresAt: 0 };
    if (body.action === 'read') return Response.json({ state: current });
    if (body.action === 'challenge') { current.challenge = body.challenge; current.challengeType = body.type; current.challengeExpiresAt = body.expiresAt; await this.state.storage.put('state', current); return Response.json({ ok: true }); }
    if (body.action === 'writeCredential') { current[body.role] = body.credential; if (body.enabled) current.mfa_enabled = true; current.challenge = null; current.challengeType = null; current.challengeExpiresAt = 0; await this.state.storage.put('state', current); return Response.json({ ok: true, state: current }); }
    if (body.action === 'touch') { for (const role of ['client', 'nominee']) if (current[role]?.id === body.credentialId) { current[role].lastUsedAt = Date.now(); if (Number.isInteger(body.counter)) current[role].counter = body.counter; } current.challenge = null; await this.state.storage.put('state', current); return Response.json({ ok: true }); }
    if (body.action === 'disable') { current.mfa_enabled = false; current.challenge = null; current.challengeType = null; current.challengeExpiresAt = 0; for (const role of ['client', 'nominee']) if (current[role]) current[role].revoked = true; await this.state.storage.put('state', current); return Response.json({ ok: true, enabled: false, mfa_enabled: false }); }
    if (body.action === 'revoke') { let found = false; for (const role of ['client', 'nominee']) if (current[role]?.id === body.credentialId) { current[role].revoked = true; found = true; } if (!found) return Response.json({ error: 'CREDENTIAL_NOT_FOUND' }, { status: 404 }); if (current.client?.revoked && current.nominee?.revoked) current.mfa_enabled = false; await this.state.storage.put('state', current); return Response.json({ ok: true, enabled: current.mfa_enabled, mfa_enabled: current.mfa_enabled }); }
    return Response.json({ error: 'UNKNOWN_ACTION' }, { status: 400 });
  }
};

app.get('/api/auth/mother/mfa/status', motherMfaStatus);
app.post('/api/auth/mother/mfa/client/options', c => motherMfaRegistrationOptions(c, 'client'));
app.post('/api/auth/mother/mfa/client/verify', c => motherMfaRegistrationVerify(c, 'client'));
app.post('/api/auth/mother/mfa/nominee/options', c => motherMfaRegistrationOptions(c, 'nominee'));
app.post('/api/auth/mother/mfa/nominee/verify', c => motherMfaRegistrationVerify(c, 'nominee'));
app.post('/api/auth/mother/mfa/login/options', motherMfaLoginOptions);
app.post('/api/auth/mother/mfa/login/verify', c => motherMfaAssertion(c, 'login'));
app.post('/api/auth/mother/mfa/credential/revoke', motherMfaRevoke);
app.post('/api/auth/mother/mfa/disable', c => motherMfaAssertion(c, 'disable'));
