import { neon } from '@neondatabase/serverless';

interface Env {
  HYPERDRIVE: { connectionString: string };
  kyc: R2Bucket;
  BETTER_AUTH_URL?: string;
  ALLOWED_ORIGIN?: string;
}

type Claims = Record<string, unknown> & { sub: string; exp: number; iat: number; iss?: string; aud?: string; surface?: string };
type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>;
type Profile = Record<string, unknown> & {
  id: string;
  nid_front_key?: string | null;
  nid_back_key?: string | null;
  selfie_key?: string | null;
  profile_image_key?: string | null;
};
type Identity = { userId: string; email: string | null; profile: Profile | null };

const COOKIE = '__Host-mecopay_jwt';
const AUTH_JWT_KID = 'authworker-es256-1';
const AUTH_JWT_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEGwAvwUqZUWi8pk4ELHSOHL3iNp/A
llaQbGmGcXZNqIkLJyYNqEPkWCy6RJULJXjZMUNDQVuRtbNbDF1szdItKA==
-----END PUBLIC KEY-----`;
let verificationKeyPromise: Promise<CryptoKey> | undefined;

function json(body: unknown, status = 200, extra: HeadersInit = {}) {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  new Headers(extra).forEach((value, key) => headers.set(key, value));
  return new Response(JSON.stringify(body), { status, headers });
}
function b64uBytes(value: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length % 4 === 1) throw new Error('INVALID_TOKEN');
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function pemBytes(pem: string) { return b64uBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')); }
async function verificationKey() {
  verificationKeyPromise ||= crypto.subtle.importKey('spki', pemBytes(AUTH_JWT_PUBLIC_KEY_PEM), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  return verificationKeyPromise;
}
function decodeJson<T>(part: string): T { return JSON.parse(new TextDecoder().decode(b64uBytes(part))) as T; }
async function verifyJwt(token: string, env: Env): Promise<Claims> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0].length > 2048 || parts[1].length > 8192 || parts[2].length > 2048) throw new Error('INVALID_TOKEN');
  const header = decodeJson<Record<string, unknown>>(parts[0]);
  const payload = decodeJson<Claims>(parts[1]);
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'ES256' || header.typ !== 'JWT' || header.kid !== AUTH_JWT_KID || typeof payload.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number' || payload.exp <= now || typeof payload.iat !== 'number' || payload.iat > now + 300) throw new Error('INVALID_TOKEN');
  if (!env.BETTER_AUTH_URL || payload.iss !== env.BETTER_AUTH_URL || payload.aud !== 'mother-dashboard' || payload.surface !== 'mother') throw new Error('INVALID_TOKEN_CONTEXT');
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await verificationKey(), b64uBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!valid) throw new Error('INVALID_TOKEN');
  return payload;
}
function cookieToken(request: Request) {
  const auth = request.headers.get('authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return request.headers.get('cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
}
function originHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get('origin');
  const allowed = env.ALLOWED_ORIGIN || new URL(request.url).origin;
  const headers: Record<string, string> = { vary: 'Origin' };
  if (origin === allowed) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
  }
  return headers;
}
function parseSubject(sub: string) {
  const [provider, ...rest] = sub.split(':');
  const accountId = rest.join(':');
  if (!provider || !accountId || !['email', 'google', 'telegram'].includes(provider)) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  return { provider, accountId };
}
async function readIdentityAndProfile(sql: Sql, claims: Claims): Promise<Identity> {
  const { provider, accountId } = parseSubject(claims.sub);
  const rows = await sql`select u.id as user_id, u.email as user_email,
      p.id as profile_id, p.name, p.email, p.phone, p.phone_type,
      p.verification_status, p.rejection_reason, p.nid_number,
      p.nid_front_key, p.nid_back_key, p.selfie_key, p.profile_image_key,
      p.website_url, p.social_fb, p.social_insta, p.social_li, p.social_yt
    from mecopay_auth.account a
    join mecopay_auth."user" u on u.id = a."userId"
    left join mecopay_heart.profiles p on p.id = u.id
    where a."providerId" = ${provider} and a."accountId" = ${accountId} limit 1`;
  if (!rows[0]?.user_id) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  const row = rows[0];
  const profile: Profile | null = row.profile_id ? {
    id: String(row.profile_id), name: row.name, email: row.email, phone: row.phone, phone_type: row.phone_type,
    verification_status: row.verification_status, rejection_reason: row.rejection_reason, nid_number: row.nid_number,
    nid_front_key: row.nid_front_key, nid_back_key: row.nid_back_key, selfie_key: row.selfie_key,
    profile_image_key: row.profile_image_key, website_url: row.website_url, social_fb: row.social_fb,
    social_insta: row.social_insta, social_li: row.social_li, social_yt: row.social_yt,
  } : null;
  return { userId: String(row.user_id), email: row.user_email || null, profile };
}
async function getIdentity(env: Env, claims: Claims) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  return readIdentityAndProfile(sql, claims);
}
async function session(request: Request, env: Env, claims: Claims) {
  const identity = await getIdentity(env, claims);
  if (claims.client_id && String(claims.client_id) !== identity.userId) return json({ error: 'FORBIDDEN' }, 403, originHeaders(request, env));
  return json(identity.profile, 200, originHeaders(request, env));
}
async function media(request: Request, env: Env, claims: Claims) {
  const identity = await getIdentity(env, claims);
  if (claims.client_id && String(claims.client_id) !== identity.userId) return new Response('Forbidden', { status: 403, headers: originHeaders(request, env) });
  if (!identity.profile || String(identity.profile.id) !== identity.userId) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const kind = new URL(request.url).searchParams.get('kind');
  const key = kind === 'nid_front' ? identity.profile.nid_front_key : kind === 'nid_back' ? identity.profile.nid_back_key : kind === 'selfie' ? identity.profile.selfie_key : kind === 'profile_image' ? identity.profile.profile_image_key : null;
  if (!key) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const object = await env.kyc.get(String(key));
  if (!object) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const headers = new Headers(originHeaders(request, env));
  headers.set('cache-control', 'private, no-store');
  headers.set('content-type', object.httpMetadata?.contentType || 'application/octet-stream');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(object.body, { headers });
}

export default {
  async fetch(request: Request, env: Env) {
    const headers = originHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...headers, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-allow-headers': 'authorization, content-type' } });
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/api/mother-read/health') return json({ ok: true, service: 'motherread1servicegulomain' }, 200, headers);
    if (!url.pathname.startsWith('/api/mother-read/')) return json({ error: 'NOT_FOUND' }, 404, headers);
    if (request.method !== 'GET') return json({ error: 'METHOD_NOT_ALLOWED' }, 405, headers);
    let claims: Claims;
    try { claims = await verifyJwt(cookieToken(request), env); } catch { return json({ error: 'UNAUTHENTICATED' }, 401, headers); }
    try {
      if (url.pathname === '/api/mother-read/session') return await session(request, env, claims);
      if (url.pathname === '/api/mother-read/media') return await media(request, env, claims);
      return json({ error: 'NOT_FOUND' }, 404, headers);
    } catch (error) {
      console.error('[motherread1servicegulomain]', error instanceof Error ? error.message : 'READ_FAILED');
      return json({ error: 'READ_FAILED' }, 500, headers);
    }
  },
};
