import { neon } from '@neondatabase/serverless';

interface Env {
  HYPERDRIVE: { connectionString: string };
  kyc: R2Bucket;
  BRAND_MEDIA: R2Bucket;
  BETTER_AUTH_URL?: string;
  ALLOWED_ORIGIN?: string;
  BRAND_MEDIA_PUBLIC_BASE_URL?: string;
}

type Claims = Record<string, unknown> & { sub: string; exp: number; iat: number; iss?: string; aud?: string; surface?: string };
type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>) & { unsafe: (query: string, values?: unknown[]) => Promise<any[]> };
type Profile = Record<string, unknown> & {
  id: string;
  profile_image_key?: string | null;
  [key: string]: unknown;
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
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function pemBytes(pem: string) { return b64uBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')); }
function verificationKey() {
  if (!verificationKeyPromise) {
    verificationKeyPromise = crypto.subtle.importKey('spki', pemBytes(AUTH_JWT_PUBLIC_KEY_PEM), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }
  return verificationKeyPromise;
}
async function verifyJwt(token: string, env: Env): Promise<Claims> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('INVALID_TOKEN');
  const header = JSON.parse(new TextDecoder().decode(b64uBytes(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64uBytes(parts[1]))) as Claims;
  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'ES256' || header.typ !== 'JWT' || header.kid !== AUTH_JWT_KID || typeof payload.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number' || payload.exp <= now || typeof payload.iat !== 'number' || payload.iat > now + 300) throw new Error('INVALID_TOKEN');
  if (!env.BETTER_AUTH_URL || payload.iss !== env.BETTER_AUTH_URL) throw new Error('INVALID_TOKEN_ISSUER');
  if (payload.aud !== 'mother-dashboard') throw new Error('INVALID_TOKEN_AUDIENCE');
  if (payload.surface !== 'mother') throw new Error('INVALID_TOKEN_SURFACE');
  const key = await verificationKey();
  const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, b64uBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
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
function clientIdFromClaims(claims: Claims) {
  return typeof claims.client_id === 'string' && claims.client_id.trim() ? claims.client_id.trim() : null;
}
function identityFromSubject(sub: string) {
  const [provider, ...rest] = sub.split(':');
  const accountId = rest.join(':');
  if (!provider || !accountId || !['email', 'google', 'telegram'].includes(provider)) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  return { provider, accountId };
}

// Client-safe projection: KYC keys, NID number and social links stay server-side.
function safeProfile(profile: Profile) {
  return {
    name: profile.name ?? null,
    phone: profile.phone ?? null,
    phone_type: profile.phone_type ?? null,
    profile_image_key: profile.profile_image_key ?? null,
    verification_status: profile.verification_status ?? 'unverified',
    rejection_reason: profile.rejection_reason ?? null
  };
}

function profileCacheKey(userId: string) {
  return new Request(`https://mecopay.space/__mother-profile-cache/${encodeURIComponent(userId)}`);
}

async function putProfileCache(userId: string, profile: Profile | null) {
  if (!profile) return;
  await caches.default.put(profileCacheKey(userId), new Response(JSON.stringify(safeProfile(profile)), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-mecopay-profile-cache': 'worker' }
  }));
}

async function readIdentityAndProfile(sql: Sql, claims: Claims): Promise<Identity> {
  // Primary path: the Auth JWT carries client_id (added by MotherWrite on first save).
  // Fallback: a freshly issued login JWT has no client_id yet, so resolve the same
  // profile through the account mapping. This keeps returning users readable.
  const clientId = clientIdFromClaims(claims);
  let rows: any[];
  if (clientId) {
    rows = await sql`select p.id as user_id, p.email as user_email,
        p.id as profile_id, p.name, p.email, p.phone, p.phone_type,
        p.verification_status, p.rejection_reason, p.profile_image_key
      from mecopay_heart.profiles p
      where p.id = ${clientId} limit 1`;
  } else {
    const { provider, accountId } = identityFromSubject(claims.sub);
    rows = await sql`select u.id as user_id, u.email as user_email,
        p.id as profile_id, p.name, p.email, p.phone, p.phone_type,
        p.verification_status, p.rejection_reason, p.profile_image_key
      from mecopay_auth.account a
      join mecopay_auth."user" u on u.id = a."userId"
      left join mecopay_heart.profiles p on p.id = u.id
      where a."providerId" = ${provider} and a."accountId" = ${accountId} limit 1`;
  }
  if (!rows[0]?.user_id) throw new Error('PROFILE_NOT_FOUND');
  const row = rows[0];
  const profile: Profile | null = row.profile_id ? {
    id: String(row.profile_id), name: row.name, email: row.email, phone: row.phone, phone_type: row.phone_type,
    verification_status: row.verification_status, rejection_reason: row.rejection_reason, profile_image_key: row.profile_image_key
  } : null;
  return { userId: String(row.user_id), email: row.user_email || null, profile };
}
async function getIdentity(env: Env, claims: Claims) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  return readIdentityAndProfile(sql, claims);
}

const BRAND_COLUMNS = `id, user_id, name, website_url, logo_url,
  api_key, webhook_secret,
  support_email, support_phone, whatsapp_number, whatsapp_username,
  support_page_url, facebook_page_url, telegram_number, telegram_username,
  personal_api, merchant_api, international_api, redirect_links,
  created_at`;

function publicBrand(row: any, env: Env) {
  const storedLogo = row.logo_url ? String(row.logo_url) : null;
  const logoKey = storedLogo?.startsWith('r2://') ? storedLogo.slice(5) : null;
  const base = String(env.BRAND_MEDIA_PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return {
    ...row,
    id: String(row.id),
    user_id: row.user_id ? String(row.user_id) : null,
    logo_ref: storedLogo,
    logo_url: logoKey && base ? `${base}/${logoKey.split('/').map(encodeURIComponent).join('/')}` : (logoKey ? `/api/mother-read/brands/${encodeURIComponent(String(row.id))}/image` : storedLogo)
  };
}

function brandCacheKey(userId: string) {
  return new Request(`https://mecopay.space/__mother-brand-cache/${encodeURIComponent(userId)}`);
}

async function brandIdentity(sql: Sql, claims: Claims) {
  const clientId = clientIdFromClaims(claims);
  if (clientId) return { userId: clientId };
  const { provider, accountId } = identityFromSubject(claims.sub);
  const rows = await sql`select u.id as user_id
    from mecopay_auth.account a
    join mecopay_auth."user" u on u.id = a."userId"
    where a."providerId" = ${provider} and a."accountId" = ${accountId} limit 1`;
  if (!rows[0]?.user_id) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  return { userId: String(rows[0].user_id) };
}

async function queryBrands(sql: Sql, userId: string, env: Env) {
  const rows = await sql.unsafe(`select ${BRAND_COLUMNS} from mecopay_heart.brands where user_id = $1 order by created_at desc`, [userId]);
  return rows.map(row => publicBrand(row, env));
}

async function putBrandCache(userId: string, brandRows: any[]) {
  const response = new Response(JSON.stringify({ brands: brandRows }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-mecopay-brand-cache': 'worker' }
  });
  await caches.default.put(brandCacheKey(userId), response);
}

export async function refreshBrandCache(userId: string, env: Env) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const brandRows = await queryBrands(sql, userId, env);
  await putBrandCache(userId, brandRows);
  return brandRows;
}

async function brands(request: Request, env: Env, claims: Claims) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await brandIdentity(sql, claims);
  const cached = await caches.default.match(brandCacheKey(identity.userId));
  if (cached) {
    const headers = new Headers(originHeaders(request, env));
    headers.set('content-type', 'application/json; charset=utf-8');
    headers.set('cache-control', 'no-store');
    headers.set('x-mecopay-brand-cache', 'hit');
    return new Response(cached.body, { status: 200, headers });
  }
  const brandRows = await queryBrands(sql, identity.userId, env);
  await putBrandCache(identity.userId, brandRows);
  const headers = new Headers(originHeaders(request, env));
  headers.set('x-mecopay-brand-cache', 'miss');
  return json({ brands: brandRows }, 200, headers);
}

async function brandCredentials(request: Request, env: Env, claims: Claims, brandId: string) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await brandIdentity(sql, claims);
  const rows = await sql.unsafe(`select id, api_key, webhook_secret from mecopay_heart.brands where id = $1 and user_id = $2 limit 1`, [brandId, identity.userId]);
  if (!rows[0]) return json({ error: 'BRAND_NOT_FOUND' }, 404, originHeaders(request, env));
  return json({ brand: { id: String(rows[0].id), api_key: rows[0].api_key || null, webhook_secret: rows[0].webhook_secret || null } }, 200, originHeaders(request, env));
}

async function brandImage(request: Request, env: Env, claims: Claims, brandId: string) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await brandIdentity(sql, claims);
  const rows = await sql.unsafe(`select logo_url from mecopay_heart.brands where id = $1 and user_id = $2 limit 1`, [brandId, identity.userId]);
  const storedLogo = rows[0]?.logo_url ? String(rows[0].logo_url) : '';
  const key = storedLogo.startsWith('r2://') ? storedLogo.slice(5) : '';
  if (!key) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const object = await env.BRAND_MEDIA.get(key);
  if (!object) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const headers = new Headers(originHeaders(request, env));
  headers.set('cache-control', 'private, max-age=300');
  headers.set('content-type', object.httpMetadata?.contentType || 'application/octet-stream');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(object.body, { headers });
}
async function session(request: Request, env: Env, claims: Claims) {
  const clientId = clientIdFromClaims(claims);
  if (clientId) {
    const cached = await caches.default.match(profileCacheKey(clientId));
    if (cached) {
      const headers = new Headers(originHeaders(request, env));
      headers.set('content-type', 'application/json; charset=utf-8');
      headers.set('cache-control', 'no-store');
      headers.set('x-mecopay-profile-cache', 'hit');
      return new Response(cached.body, { status: 200, headers });
    }
  }
  const identity = await getIdentity(env, claims);
  if (identity.profile) await putProfileCache(identity.userId, identity.profile);
  const headers = new Headers(originHeaders(request, env));
  headers.set('x-mecopay-profile-cache', 'miss');
  return json(identity.profile ? safeProfile(identity.profile) : null, 200, headers);
}
async function media(request: Request, env: Env, claims: Claims) {
  const kind = new URL(request.url).searchParams.get('kind');
  // Clients may only read their own profile image. NID/selfie objects are
  // intentionally unreachable from this route; a future admin route will read them.
  if (kind !== 'profile_image') return new Response('Forbidden', { status: 403, headers: originHeaders(request, env) });
  const identity = await getIdentity(env, claims);
  if (!identity.profile || String(identity.profile.id) !== identity.userId) return new Response('Not found', { status: 404, headers: originHeaders(request, env) });
  const key = identity.profile.profile_image_key;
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
      if (url.pathname === '/api/mother-read/brands') return await brands(request, env, claims);
      const credentialsMatch = url.pathname.match(/^\/api\/mother-read\/brands\/([^/]+)\/credentials$/);
      if (credentialsMatch) return await brandCredentials(request, env, claims, decodeURIComponent(credentialsMatch[1]));
      const imageMatch = url.pathname.match(/^\/api\/mother-read\/brands\/([^/]+)\/image$/);
      if (imageMatch) return await brandImage(request, env, claims, decodeURIComponent(imageMatch[1]));
      return json({ error: 'NOT_FOUND' }, 404, headers);
    } catch (error) {
      console.error('[motherread1servicegulomain]', error instanceof Error ? error.message : 'READ_FAILED');
      return json({ error: 'READ_FAILED' }, 500, headers);
    }
  }
};
