import { neon } from '@neondatabase/serverless';

interface Env {
  HYPERDRIVE: { connectionString: string };
  KYC_BUCKET: R2Bucket;
  JWT_PRIVATE_KEY: string;
  BETTER_AUTH_URL?: string;
  ALLOWED_ORIGIN?: string;
}

type Claims = Record<string, unknown> & { sub: string; exp: number; iat: number; iss?: string; aud?: string; jti?: string };
type Sql = (strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>;
const COOKIE = '__Host-mecopay_jwt';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_FIELDS = ['nid_front', 'nid_back', 'selfie', 'profile_image'] as const;
const KYC_IMAGE_FIELDS = ['nid_front', 'nid_back', 'selfie'] as const;
const PHONE_TYPES = ['whatsapp', 'telegram', 'both'];
const AUTH_JWT_KID = 'authworker-es256-1';
const AUTH_JWT_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEGwAvwUqZUWi8pk4ELHSOHL3iNp/A
llaQbGmGcXZNqIkLJyYNqEPkWCy6RJULJXjZMUNDQVuRtbNbDF1szdItKA==
-----END PUBLIC KEY-----`;
type ImageField = typeof IMAGE_FIELDS[number];
type Profile = Record<string, unknown> & {
  id: string; name?: string | null; email?: string | null; phone?: string | null; phone_type?: string | null;
  country?: string | null; language?: string | null;
  nid_front_key?: string | null; nid_back_key?: string | null; selfie_key?: string | null;
  profile_image_key?: string | null; nid_number?: string | null;
  verification_status?: string | null; rejection_reason?: string | null;
};
type Identity = { userId: string; email: string | null; profile: Profile | null };

function json(body: unknown, status = 200, extra: HeadersInit = {}) {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  new Headers(extra).forEach((value, key) => headers.set(key, value));
  return new Response(JSON.stringify(body), { status, headers });
}
function normalizePhone(value: string) {
  return value.trim().replace(/[\s().-]/g, '');
}
function b64uBytes(value: string) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const raw = atob(padded);
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function b64u(value: ArrayBuffer | Uint8Array) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function pemBytes(pem: string) { return b64uBytes(pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '')); }
async function verificationKey() {
  return crypto.subtle.importKey('spki', pemBytes(AUTH_JWT_PUBLIC_KEY_PEM), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}
async function verifyJwt(token: string, env: Env): Promise<Claims> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0].length > 2048 || parts[1].length > 8192 || parts[2].length > 2048) throw new Error('INVALID_TOKEN');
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
async function signJwt(claims: Claims, env: Env) {
  const header = b64u(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid: AUTH_JWT_KID })));
  const body = b64u(new TextEncoder().encode(JSON.stringify(claims)));
  const key = await crypto.subtle.importKey('pkcs8', pemBytes(env.JWT_PRIVATE_KEY), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${body}`));
  return `${header}.${body}.${b64u(signature)}`;
}
function cookieToken(request: Request) {
  const auth = request.headers.get('authorization');
  if (auth?.startsWith('Bearer ')) return auth.slice(7).trim();
  return request.headers.get('cookie')?.split(';').map(x => x.trim()).find(x => x.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
}
function cookieHeader(token: string, maxAge: number) { return `${COOKIE}=${token}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`; }
function originHeaders(request: Request, env: Env): HeadersInit {
  const origin = request.headers.get('origin');
  const allowed = env.ALLOWED_ORIGIN || new URL(request.url).origin;
  const headers: Record<string, string> = { vary: 'Origin' };
  if (origin === allowed) { headers['access-control-allow-origin'] = origin; headers['access-control-allow-credentials'] = 'true'; }
  return headers;
}
function text(form: FormData, name: string) { return String(form.get(name) || '').trim(); }
function image(form: FormData, name: ImageField): File | null {
  const value = form.get(name) as unknown as string | File | null;
  return value && typeof value !== 'string' && typeof value.size === 'number' && value.size > 0 ? value : null;
}
function validateImage(file: File | null, field: ImageField) {
  if (!file) return;
  if (file.size > MAX_IMAGE_BYTES || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error(`${field.toUpperCase()}_INVALID`);
}
function safePart(value: string) { return value.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80); }
function extension(type: string) { return type === 'image/png' ? 'png' : type === 'image/jpeg' ? 'jpg' : 'webp'; }
function parseSubject(sub: string) {
  const [provider, ...rest] = sub.split(':');
  const accountId = rest.join(':');
  if (!provider || !accountId || !['email', 'google', 'telegram'].includes(provider)) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  return { provider, accountId };
}

// Client-safe projection: KYC and social columns never leave this Worker.
function safeProfile(profile: Profile | null) {
  if (!profile) return null;
  return {
    name: profile.name ?? null,
    phone: profile.phone ?? null,
    phone_type: profile.phone_type ?? null,
    country: profile.country ?? null,
    language: profile.language ?? null,
    profile_image_key: profile.profile_image_key ?? null,
    verification_status: profile.verification_status ?? 'unverified',
    rejection_reason: profile.rejection_reason ?? null
  };
}

async function readIdentityAndProfile(sql: Sql, claims: Claims): Promise<Identity> {
  const { provider, accountId } = parseSubject(claims.sub);
  const rows = await sql`select u.id as user_id, u.email as user_email,
      p.id as profile_id, p.name as name, p.email as email, p.phone as phone, p.phone_type as phone_type,
      p.country as country, p.language as language,
      p.verification_status as verification_status, p.rejection_reason as rejection_reason,
      p.nid_number as nid_number, p.nid_front_key as nid_front_key, p.nid_back_key as nid_back_key,
      p.selfie_key as selfie_key, p.profile_image_key as profile_image_key
    from mecopay_auth.account a
    join mecopay_auth."user" u on u.id = a."userId"
    left join mecopay_heart.profiles p on p.id = u.id
    where a."providerId" = ${provider} and a."accountId" = ${accountId} limit 1`;
  if (!rows[0]?.user_id) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  const row = rows[0];
  const profile: Profile | null = row.profile_id ? {
    id: String(row.profile_id), name: row.name, email: row.email, phone: row.phone, phone_type: row.phone_type,
    country: row.country, language: row.language,
    verification_status: row.verification_status, rejection_reason: row.rejection_reason, nid_number: row.nid_number,
    nid_front_key: row.nid_front_key, nid_back_key: row.nid_back_key, selfie_key: row.selfie_key,
    profile_image_key: row.profile_image_key
  } : null;
  return { userId: String(row.user_id), email: row.user_email || null, profile };
}

async function saveProfile(request: Request, env: Env, claims: Claims) {
  const form = await request.formData();
  const name = text(form, 'name');
  const phone = normalizePhone(text(form, 'phone'));
  const phoneType = text(form, 'phone_type');
  const country = text(form, 'country');
  const language = text(form, 'language');
  const nidNumber = text(form, 'nid_number');

  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await readIdentityAndProfile(sql, claims);
  if (claims.client_id && String(claims.client_id) !== identity.userId) throw new Error('FORBIDDEN');
  const existing = identity.profile;

  // A profile the user already submitted has a complete immutable KYC set.
  const kycSubmitted = Boolean(existing && existing.nid_number && existing.nid_front_key && existing.nid_back_key && existing.selfie_key);

  if (!kycSubmitted) {
    if (!name || name.length > 160) throw new Error('NAME_REQUIRED');
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new Error('PHONE_COUNTRY_CODE_REQUIRED');
    if (!PHONE_TYPES.includes(phoneType)) throw new Error('PHONE_TYPE_INVALID');
    if (!country || country.length > 120) throw new Error('COUNTRY_REQUIRED');
    if (!language || language.length > 32) throw new Error('LANGUAGE_REQUIRED');
    if (!/^\d{6,20}$/.test(nidNumber.replace(/ /g, ''))) throw new Error('NID_NUMBER_INVALID');
  } else {
    if (name && name.length > 160) throw new Error('NAME_INVALID');
    if (phone && !/^\+[1-9]\d{7,14}$/.test(phone)) throw new Error('PHONE_INVALID');
    if (phoneType && !PHONE_TYPES.includes(phoneType)) throw new Error('PHONE_TYPE_INVALID');
    if (country && country.length > 120) throw new Error('COUNTRY_INVALID');
    if (language && language.length > 32) throw new Error('LANGUAGE_INVALID');
    if (nidNumber && nidNumber.replace(/ /g, '') !== String(existing?.nid_number || '')) throw new Error('NID_LOCKED');
  }

  const files = Object.fromEntries(IMAGE_FIELDS.map(field => [field, image(form, field)])) as Record<ImageField, File | null>;
  for (const field of IMAGE_FIELDS) validateImage(files[field], field);

  if (!kycSubmitted) {
    if (!files.profile_image) throw new Error('PROFILE_IMAGE_REQUIRED');
    for (const field of KYC_IMAGE_FIELDS) if (!files[field]) throw new Error(`${field.toUpperCase()}_REQUIRED`);
  } else {
    // KYC documents are immutable for clients once submitted.
    for (const field of KYC_IMAGE_FIELDS) {
      if (files[field] && existing?.[`${field}_key`]) throw new Error('KYC_LOCKED');
    }
  }

  const effectiveNid = nidNumber.replace(/ /g, '') || existing?.nid_number || null;
  if (effectiveNid) {
    const duplicate = await sql`select 1 from mecopay_heart.profiles where nid_number = ${effectiveNid} and id <> ${identity.userId} limit 1`;
    if (duplicate.length) throw new Error('NID_ALREADY_USED');
  }

  const { provider, accountId } = parseSubject(claims.sub);
  const keys: Partial<Record<ImageField, string>> = {};
  const uploaded: string[] = [];
  let committed = false;
  try {
    for (const field of IMAGE_FIELDS) {
      const file = files[field];
      if (!file) continue;
      const key = `kyc/${safePart(provider)}/${safePart(accountId)}/${field}-${crypto.randomUUID()}.${extension(file.type)}`;
      await env.KYC_BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type }, customMetadata: { account: accountId, field } });
      keys[field] = key;
      uploaded.push(key);
    }

    if (claims.exp <= Math.floor(Date.now() / 1000)) throw new Error('TOKEN_EXPIRED');

    const rows = await sql`insert into mecopay_heart.profiles
        (id, name, email, phone, phone_type, country, language, nid_number,
         nid_front_key, nid_back_key, selfie_key, profile_image_key,
         verification_status, rejection_reason, updated_at)
      values
        (${identity.userId}, ${name || existing?.name || null}, ${identity.email},
         ${phone || existing?.phone || null}, ${phoneType || existing?.phone_type || null},
         ${country || existing?.country || null}, ${language || existing?.language || null},
         ${effectiveNid},
         ${keys.nid_front || existing?.nid_front_key || null},
         ${keys.nid_back || existing?.nid_back_key || null},
         ${keys.selfie || existing?.selfie_key || null},
         ${keys.profile_image || existing?.profile_image_key || null},
         'under_review', null, now())
      on conflict (id) do update set
        name = excluded.name,
        email = excluded.email,
        phone = excluded.phone,
        phone_type = excluded.phone_type,
        country = excluded.country,
        language = excluded.language,
        nid_number = excluded.nid_number,
        nid_front_key = coalesce(mecopay_heart.profiles.nid_front_key, excluded.nid_front_key),
        nid_back_key = coalesce(mecopay_heart.profiles.nid_back_key, excluded.nid_back_key),
        selfie_key = coalesce(mecopay_heart.profiles.selfie_key, excluded.selfie_key),
        profile_image_key = coalesce(excluded.profile_image_key, mecopay_heart.profiles.profile_image_key),
        verification_status = case when mecopay_heart.profiles.verification_status = 'verified' then 'verified' else 'under_review' end,
        rejection_reason = null,
        updated_at = now()
      returning id, name, email, phone, phone_type, country, language, verification_status, rejection_reason,
        nid_number, nid_front_key, nid_back_key, selfie_key, profile_image_key`;
    if (!rows[0]?.id) throw new Error('MOTHER_WRITE_FAILED');

    committed = true;
    const profile = {
      id: String(rows[0].id), name: rows[0].name, email: rows[0].email, phone: rows[0].phone, phone_type: rows[0].phone_type,
      country: rows[0].country, language: rows[0].language,
      verification_status: rows[0].verification_status, rejection_reason: rows[0].rejection_reason,
      nid_number: rows[0].nid_number, nid_front_key: rows[0].nid_front_key, nid_back_key: rows[0].nid_back_key,
      selfie_key: rows[0].selfie_key, profile_image_key: rows[0].profile_image_key
    } as Profile;

    const storedKeys: Partial<Record<ImageField, string | null>> = {
      nid_front: profile.nid_front_key || null, nid_back: profile.nid_back_key || null,
      selfie: profile.selfie_key || null, profile_image: profile.profile_image_key || null
    };
    const redundant = uploaded.filter(key => !Object.values(storedKeys).includes(key));
    await Promise.all(redundant.map(key => env.KYC_BUCKET.delete(key).catch(error => console.warn('[motherwrite] unused upload cleanup failed', error))));

    const oldProfileImage = existing?.profile_image_key ? String(existing.profile_image_key) : null;
    if (oldProfileImage && profile.profile_image_key && String(profile.profile_image_key) !== oldProfileImage) {
      await env.KYC_BUCKET.delete(oldProfileImage).catch(error => console.warn('[motherwrite] old profile image cleanup failed', error));
    }

    // Only the first successful profile save adds the canonical profile/user ID to JWT.
    const token = claims.client_id ? null : await signJwt({ ...claims, sub: claims.sub, client_id: profile.id }, env);
    return { profile: safeProfile(profile), token };
  } catch (error) {
    if (!committed) await Promise.all(uploaded.map(key => env.KYC_BUCKET.delete(key).catch(() => undefined)));
    throw error;
  }
}

// Client-facing media: only the profile image is readable. KYC objects stay in R2
// for the future admin-only read path.
async function media(env: Env, claims: Claims, request: Request) {
  const kind = new URL(request.url).searchParams.get('kind');
  if (kind !== 'profile_image') return new Response('Forbidden', { status: 403, headers: { 'cache-control': 'no-store' } });
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await readIdentityAndProfile(sql, claims);
  if (claims.client_id && String(claims.client_id) !== identity.userId) return new Response('Forbidden', { status: 403 });
  const profile = identity.profile;
  if (!profile || String(profile.id) !== identity.userId || !profile.profile_image_key) return new Response('Not found', { status: 404 });
  const object = await env.KYC_BUCKET.get(String(profile.profile_image_key));
  if (!object) return new Response('Not found', { status: 404 });
  const headers = new Headers({ 'cache-control': 'private, no-store', 'content-type': object.httpMetadata?.contentType || 'application/octet-stream', 'x-content-type-options': 'nosniff' });
  return new Response(object.body, { headers });
}

export default {
  async fetch(request: Request, env: Env) {
    const headers = originHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...headers, 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' } });
    const url = new URL(request.url);
    if (url.pathname === '/api/mother-write' && request.method === 'GET') return json({ ok: true, service: 'motherwrite' }, 200, headers);
    if (!url.pathname.startsWith('/api/mother-write')) return json({ error: 'NOT_FOUND' }, 404, headers);
    let claims: Claims;
    try { claims = await verifyJwt(cookieToken(request), env); }
    catch (error) { return json({ error: error instanceof Error ? error.message : 'UNAUTHORIZED' }, 401, headers); }
    try {
      if (url.pathname.endsWith('/media') && request.method === 'GET') return await media(env, claims, request);
      if (url.pathname === '/api/mother-write' && request.method === 'POST') {
        if (request.headers.get('origin') && request.headers.get('origin') !== (env.ALLOWED_ORIGIN || new URL(request.url).origin)) return json({ error: 'ORIGIN_NOT_ALLOWED' }, 403, headers);
        const result = await saveProfile(request, env, claims);
        const responseHeaders = new Headers(headers);
        if (result.token) responseHeaders.set('set-cookie', cookieHeader(result.token, Math.max(0, claims.exp - Math.floor(Date.now() / 1000))));
        return json({ ok: true, profile: result.profile }, 200, responseHeaders);
      }
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405, headers);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'MOTHER_WRITE_FAILED';
      const status = /REQUIRED|INVALID|ALREADY_USED|LOCKED/.test(message) ? 400 : message === 'FORBIDDEN' ? 403 : message === 'TOKEN_EXPIRED' ? 401 : 500;
      console.error('[motherwrite]', message);
      return json({ error: message }, status, headers);
    }
  }
};
