import { neon } from '@neondatabase/serverless';
import { PHONE_COUNTRIES } from '../../src/lib/phoneCountries';

interface Env {
  HYPERDRIVE: { connectionString: string };
  CLIENT_INFO: KVNamespace;
  KYC_BUCKET: R2Bucket;
  BRAND_MEDIA: R2Bucket;
  MOTHERWRITE_GATE: DurableObjectNamespace;
  [key: `BRAND_QUEUE_${string}`]: { send(message: unknown): Promise<void> };
  JWT_PRIVATE_KEY: string;
  BETTER_AUTH_URL?: string;
  ALLOWED_ORIGIN?: string;
  BRAND_MEDIA_PUBLIC_BASE_URL?: string;
}

type Claims = Record<string, unknown> & { sub: string; exp: number; iat: number; iss?: string; aud?: string; jti?: string };
type Sql = ((strings: TemplateStringsArray, ...values: unknown[]) => Promise<any[]>) & { unsafe: (query: string, values?: unknown[]) => Promise<any[]> };
const COOKIE = '__Host-mecopay_jwt';
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_FIELDS = ['nid_front', 'nid_back', 'selfie', 'profile_image'] as const;
const KYC_IMAGE_FIELDS = ['nid_front', 'nid_back', 'selfie'] as const;
const PHONE_TYPES = ['whatsapp', 'telegram', 'both'];
const NATIONALITY_NAMES = new Set(PHONE_COUNTRIES.map(country => country.name));
const AUTH_JWT_KID = 'authworker-es256-1';
const GATE_SHARD_COUNT = 10;
const AUTH_JWT_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEGwAvwUqZUWi8pk4ELHSOHL3iNp/A
llaQbGmGcXZNqIkLJyYNqEPkWCy6RJULJXjZMUNDQVuRtbNbDF1szdItKA==
-----END PUBLIC KEY-----`;
type ImageField = typeof IMAGE_FIELDS[number];
type Profile = Record<string, unknown> & {
  id: string; name?: string | null; email?: string | null; phone?: string | null; phone_type?: string | null;
  nationality?: string | null;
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
function chooseGateShard() {
  const random = new Uint32Array(1);
  crypto.getRandomValues(random);
  return random[0] % GATE_SHARD_COUNT;
}
async function checkProfileGate(env: Env) {
  const shard = chooseGateShard();
  const id = env.MOTHERWRITE_GATE.idFromName(`motherwrite-profile-${shard}`);
  const gate = env.MOTHERWRITE_GATE.get(id);
  return gate.fetch('https://motherwrite-gate/check');
}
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
function isUuid(value: string) { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function validateBrandValues(values: Record<string, any>) {
  const name = String(values.name || '').trim();
  if (!name || name.length > 160) throw new Error('NAME_REQUIRED');
  for (const field of ['website_url', 'logo_url', 'logo_ref', 'support_email', 'support_phone', 'whatsapp_number', 'whatsapp_username', 'support_page_url', 'facebook_page_url', 'telegram_number', 'telegram_username']) {
    if (values[field] != null && String(values[field]).length > 2048) throw new Error('BRAND_FIELD_TOO_LONG');
  }
  if (values.redirect_links != null && (typeof values.redirect_links !== 'object' || Array.isArray(values.redirect_links))) throw new Error('REDIRECT_SETTINGS_INVALID');
  return name;
}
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
    nationality: profile.nationality ?? null,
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

function clientInfoKey(userId: string) {
  return `client_id;${userId}`;
}

async function refreshProfileCache(userId: string, profile: Profile) {
  await caches.default.delete(profileCacheKey(userId));
  const response = new Response(JSON.stringify(safeProfile(profile)), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-mecopay-profile-cache': 'worker' }
  });
  await caches.default.put(profileCacheKey(userId), response);
}

async function readIdentityAndProfile(sql: Sql, claims: Claims): Promise<Identity> {
  const { provider, accountId } = parseSubject(claims.sub);
  const rows = await sql`select u.id as user_id, u.email as user_email,
      p.id as profile_id, p.name as name, p.email as email, p.phone as phone, p.phone_type as phone_type, p.nationality as nationality,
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
    id: String(row.profile_id), name: row.name, email: row.email, phone: row.phone, phone_type: row.phone_type, nationality: row.nationality,
    verification_status: row.verification_status, rejection_reason: row.rejection_reason, nid_number: row.nid_number,
    nid_front_key: row.nid_front_key, nid_back_key: row.nid_back_key, selfie_key: row.selfie_key,
    profile_image_key: row.profile_image_key
  } : null;
  return { userId: String(row.user_id), email: row.user_email || null, profile };
}

async function saveProfile(request: Request, env: Env, claims: Claims) {
  const form = await request.formData();
  const name = text(form, 'name');
  const nationality = text(form, 'nationality');
  const phone = normalizePhone(text(form, 'phone'));
  const phoneType = text(form, 'phone_type');
  const nidNumber = text(form, 'nid_number');
  const profileImageRef = text(form, 'profile_image_ref');

  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const claimedClientId = typeof claims.client_id === 'string' ? claims.client_id.trim() : '';
  const isUpdate = Boolean(claimedClientId);

  if (!isUpdate) {
    if (!name || name.length > 160) throw new Error('NAME_REQUIRED');
    if (!NATIONALITY_NAMES.has(nationality)) throw new Error('NATIONALITY_INVALID');
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new Error('PHONE_COUNTRY_CODE_REQUIRED');
    if (!PHONE_TYPES.includes(phoneType)) throw new Error('PHONE_TYPE_INVALID');
    if (!/^\d{6,20}$/.test(nidNumber.replace(/ /g, ''))) throw new Error('NID_NUMBER_INVALID');
  } else {
    if (name && name.length > 160) throw new Error('NAME_INVALID');
    if (nationality && !NATIONALITY_NAMES.has(nationality)) throw new Error('NATIONALITY_INVALID');
    if (phone && !/^\+[1-9]\d{7,14}$/.test(phone)) throw new Error('PHONE_INVALID');
    if (phoneType && !PHONE_TYPES.includes(phoneType)) throw new Error('PHONE_TYPE_INVALID');
  }

  const files = Object.fromEntries(IMAGE_FIELDS.map(field => [field, image(form, field)])) as Record<ImageField, File | null>;
  for (const field of IMAGE_FIELDS) validateImage(files[field], field);

  let existingProfileImageKey: string | null = null;
  if (isUpdate && files.profile_image) {
    const existing = await sql`select profile_image_key from mecopay_heart.profiles where id = ${claimedClientId} limit 1`;
    existingProfileImageKey = existing[0]?.profile_image_key ? String(existing[0].profile_image_key) : null;
    if (profileImageRef && profileImageRef !== existingProfileImageKey) throw new Error('PROFILE_IMAGE_REFERENCE_MISMATCH');
  }

  if (!isUpdate) {
    if (!files.profile_image) throw new Error('PROFILE_IMAGE_REQUIRED');
    for (const field of KYC_IMAGE_FIELDS) if (!files[field]) throw new Error(`${field.toUpperCase()}_REQUIRED`);
  } else {
    for (const field of KYC_IMAGE_FIELDS) if (files[field]) throw new Error('KYC_LOCKED');
  }

  const { provider, accountId } = parseSubject(claims.sub);
  const keys: Partial<Record<ImageField, string>> = {};
  const uploaded: string[] = [];
  let committed = false;
  let oldProfileImage: string | null = null;
  try {
    for (const field of IMAGE_FIELDS) {
      const file = files[field];
      if (!file) continue;
      const key = field === 'profile_image' && isUpdate && existingProfileImageKey
        ? existingProfileImageKey
        : `kyc/${safePart(provider)}/${safePart(accountId)}/${field}-${crypto.randomUUID()}.${extension(file.type)}`;
      await env.KYC_BUCKET.put(key, file.stream(), { httpMetadata: { contentType: file.type }, customMetadata: { account: accountId, field } });
      keys[field] = key;
      uploaded.push(key);
    }

    if (claims.exp <= Math.floor(Date.now() / 1000)) throw new Error('TOKEN_EXPIRED');

    const rows = isUpdate
      ? await sql`with old_profile as materialized (
          select p.profile_image_key
          from mecopay_heart.profiles p
          where p.id = ${claimedClientId}
        ), updated as (
          update mecopay_heart.profiles p
          set name = coalesce(nullif(${name}, ''), p.name),
              phone = coalesce(nullif(${phone}, ''), p.phone),
              phone_type = coalesce(nullif(${phoneType}, ''), p.phone_type),
              nationality = coalesce(nullif(${nationality}, ''), p.nationality),
              profile_image_key = coalesce(${keys.profile_image || null}, p.profile_image_key),
              verification_status = case when p.verification_status = 'verified' then 'verified' else 'under_review' end,
              rejection_reason = null,
              updated_at = now()
          from old_profile
          where p.id = ${claimedClientId}
            and (${profileImageRef} = '' or ${profileImageRef} = old_profile.profile_image_key)
          returning p.id, p.name, p.email, p.phone, p.phone_type, p.nationality,
            p.verification_status, p.rejection_reason, p.nid_number,
            p.nid_front_key, p.nid_back_key, p.selfie_key, p.profile_image_key,
            old_profile.profile_image_key as prior_profile_image_key
        )
        select updated.*,
          (updated.id is null and ${profileImageRef} <> '' and ${profileImageRef} is distinct from old_profile.profile_image_key) as profile_image_reference_mismatch
        from old_profile left join updated on true`
      : await sql`with account_identity as materialized (
          select u.id as user_id, u.email as user_email,
            p.name as existing_name, p.email as existing_email, p.phone as existing_phone,
            p.phone_type as existing_phone_type, p.nationality as existing_nationality,
            p.nid_number as existing_nid_number, p.nid_front_key as existing_nid_front_key,
            p.nid_back_key as existing_nid_back_key, p.selfie_key as existing_selfie_key,
            p.profile_image_key as prior_profile_image_key
          from mecopay_auth.account a
          join mecopay_auth."user" u on u.id = a."userId"
          left join mecopay_heart.profiles p on p.id = u.id
          where a."providerId" = ${provider} and a."accountId" = ${accountId}
            and a.login_scope = 'mother' and u.login_scope = 'mother'
          limit 1
        ), written as (
          insert into mecopay_heart.profiles
            (id, name, email, phone, phone_type, nationality, nid_number,
             nid_front_key, nid_back_key, selfie_key, profile_image_key,
             verification_status, rejection_reason, updated_at)
          select user_id, coalesce(existing_name, ${name}), coalesce(existing_email, user_email),
            coalesce(existing_phone, ${phone}), coalesce(existing_phone_type, ${phoneType}),
            coalesce(existing_nationality, ${nationality}), coalesce(existing_nid_number, ${nidNumber.replace(/ /g, '')}),
            coalesce(existing_nid_front_key, ${keys.nid_front || null}),
            coalesce(existing_nid_back_key, ${keys.nid_back || null}),
            coalesce(existing_selfie_key, ${keys.selfie || null}),
            coalesce(${keys.profile_image || null}, prior_profile_image_key),
            'under_review', null, now()
          from account_identity
          where ${profileImageRef} = '' or ${profileImageRef} = prior_profile_image_key
          on conflict (id) do update set
            name = coalesce(mecopay_heart.profiles.name, excluded.name),
            email = coalesce(mecopay_heart.profiles.email, excluded.email),
            phone = coalesce(excluded.phone, mecopay_heart.profiles.phone),
            phone_type = coalesce(excluded.phone_type, mecopay_heart.profiles.phone_type),
            nationality = coalesce(mecopay_heart.profiles.nationality, excluded.nationality),
            nid_number = coalesce(mecopay_heart.profiles.nid_number, excluded.nid_number),
            nid_front_key = coalesce(mecopay_heart.profiles.nid_front_key, excluded.nid_front_key),
            nid_back_key = coalesce(mecopay_heart.profiles.nid_back_key, excluded.nid_back_key),
            selfie_key = coalesce(mecopay_heart.profiles.selfie_key, excluded.selfie_key),
            profile_image_key = coalesce(excluded.profile_image_key, mecopay_heart.profiles.profile_image_key),
            verification_status = case when mecopay_heart.profiles.verification_status = 'verified' then 'verified' else 'under_review' end,
            rejection_reason = null,
            updated_at = now()
          returning id, name, email, phone, phone_type, nationality,
            verification_status, rejection_reason, nid_number,
            nid_front_key, nid_back_key, selfie_key, profile_image_key
        )
        select written.*, account_identity.prior_profile_image_key,
          (written.id is null and ${profileImageRef} <> '' and ${profileImageRef} is distinct from account_identity.prior_profile_image_key) as profile_image_reference_mismatch
        from account_identity left join written on account_identity.user_id = written.id`;
    if (rows[0]?.profile_image_reference_mismatch) throw new Error('PROFILE_IMAGE_REFERENCE_MISMATCH');
    if (!rows[0]?.id) throw new Error('IDENTITY_MAPPING_NOT_FOUND');

    committed = true;
    const profile = {
      id: String(rows[0].id), name: rows[0].name, email: rows[0].email, phone: rows[0].phone, phone_type: rows[0].phone_type,
      nationality: rows[0].nationality,
      verification_status: rows[0].verification_status, rejection_reason: rows[0].rejection_reason,
      nid_number: rows[0].nid_number, nid_front_key: rows[0].nid_front_key, nid_back_key: rows[0].nid_back_key,
      selfie_key: rows[0].selfie_key, profile_image_key: rows[0].profile_image_key
    } as Profile;
    oldProfileImage = rows[0].prior_profile_image_key ? String(rows[0].prior_profile_image_key) : null;

    const storedKeys: Partial<Record<ImageField, string | null>> = {
      nid_front: profile.nid_front_key || null, nid_back: profile.nid_back_key || null,
      selfie: profile.selfie_key || null, profile_image: profile.profile_image_key || null
    };
    const redundant = uploaded.filter(key => !Object.values(storedKeys).includes(key));
    await Promise.all(redundant.map(key => env.KYC_BUCKET.delete(key).catch(error => console.warn('[motherwrite] unused upload cleanup failed', error))));

    if (keys.profile_image && oldProfileImage && oldProfileImage !== profile.profile_image_key) {
      await env.KYC_BUCKET.delete(oldProfileImage).catch(error => console.warn('[motherwrite] old profile image cleanup failed', error));
    }
    const profileProjection = safeProfile(profile);
    await env.CLIENT_INFO.put(clientInfoKey(profile.id), JSON.stringify(profileProjection));
    await refreshProfileCache(profile.id, profile);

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

const BRAND_COLUMNS = `id, user_id, name, website_url, logo_url,
  api_key, webhook_secret, support_email, support_phone, whatsapp_number,
  whatsapp_username, support_page_url, facebook_page_url, telegram_number,
  telegram_username, personal_api, merchant_api, international_api,
  redirect_links, created_at`;

function publicBrand(row: any, env: Env) {
  const storedLogo = row.logo_url ? String(row.logo_url) : null;
  const key = storedLogo?.startsWith('r2://') ? storedLogo.slice(5) : null;
  const base = String(env.BRAND_MEDIA_PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return { ...row, id: String(row.id), user_id: row.user_id ? String(row.user_id) : null,
    logo_ref: storedLogo,
    logo_url: key && base ? `${base}/${key.split('/').map(encodeURIComponent).join('/')}` : (key ? `/api/mother-read/brands/${encodeURIComponent(String(row.id))}/image` : storedLogo) };
}

function brandCacheKey(userId: string) {
  return new Request(`https://mecopay.space/__mother-brand-cache/${encodeURIComponent(userId)}`);
}

async function refreshBrandCache(sql: Sql, env: Env, userId: string) {
  await caches.default.delete(brandCacheKey(userId));
  const rows = await sql.unsafe(`select ${BRAND_COLUMNS} from mecopay_heart.brands where user_id = $1 order by created_at desc`, [userId]);
  const response = new Response(JSON.stringify({ brands: rows.map(row => publicBrand(row, env)) }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-store', 'x-mecopay-brand-cache': 'worker' }
  });
  await caches.default.put(brandCacheKey(userId), response);
}

function randomToken(bytes = 32) {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return b64u(value);
}

function parseMaybe(value: string | File | null, fallback: any = null) {
  if (value === null || value === '') return fallback;
  const textValue = String(value);
  try { return JSON.parse(textValue); } catch { return textValue; }
}

async function chooseBrandQueue(env: Env, userId: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId));
  const bytes = new Uint8Array(digest);
  const queueIndex = ((bytes[0] << 8) | bytes[1]) % 100;
  const suffix = String(queueIndex).padStart(2, '0');
  const binding = `BRAND_QUEUE_${suffix}` as `BRAND_QUEUE_${string}`;
  const queue = env[binding];
  if (!queue || typeof queue.send !== 'function') throw new Error('BRAND_QUEUE_NOT_CONFIGURED');
  return { queue, queueIndex };
}

function brandQueueValues(values: Record<string, any>, logoRef: string | null) {
  return {
    name: String(values.name || '').trim(),
    website_url: values.website_url || null,
    logo_url: logoRef || dataUrlOrNull(values.logo_url),
    support_email: values.support_email || null,
    support_phone: values.support_phone || null,
    whatsapp_number: values.whatsapp_number || null,
    whatsapp_username: values.whatsapp_username || null,
    support_page_url: values.support_page_url || null,
    facebook_page_url: values.facebook_page_url || null,
    telegram_number: values.telegram_number || null,
    telegram_username: values.telegram_username || null,
    personal_api: Boolean(values.personal_api),
    merchant_api: Boolean(values.merchant_api),
    international_api: Boolean(values.international_api),
    redirect_links: values.redirect_links || {}
  };
}

async function brandIdentity(sql: Sql, claims: Claims) {
  const clientId = typeof claims.client_id === 'string' ? claims.client_id.trim() : '';
  if (clientId) return { userId: clientId, email: null };
  const { provider, accountId } = parseSubject(claims.sub);
  const rows = await sql`select u.id as user_id, u.email as user_email
    from mecopay_auth.account a
    join mecopay_auth."user" u on u.id = a."userId"
    where a."providerId" = ${provider} and a."accountId" = ${accountId} limit 1`;
  if (!rows[0]?.user_id) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  return { userId: String(rows[0].user_id), email: rows[0].user_email || null };
}

async function readBrandPayload(request: Request) {
  const contentType = request.headers.get('content-type') || '';
  if (contentType.includes('multipart/form-data')) {
    const form = await request.formData();
    const values: Record<string, any> = {};
    for (const key of ['name', 'website_url', 'logo_url', 'logo_ref', 'support_email', 'support_phone', 'whatsapp_number', 'whatsapp_username', 'support_page_url', 'facebook_page_url', 'telegram_number', 'telegram_username', 'personal_api', 'merchant_api', 'international_api', 'redirect_links', 'version']) values[key] = parseMaybe(form.get(key));
    const logo = form.get('logo');
    return { values, logo: logo && typeof logo !== 'string' ? logo as File : null };
  }
  const values = await request.json() as Record<string, any>;
  return { values, logo: null as File | null };
}

async function uploadBrandLogo(env: Env, userId: string, brandId: string | null, values: Record<string, any>, file: File | null) {
  let body: BodyInit | null = file ? file.stream() : null;
  let type = file?.type || '';
  const dataUrl = typeof values.logo_url === 'string' && values.logo_url.startsWith('data:') ? values.logo_url : '';
  if (!body && dataUrl) {
    const match = dataUrl.match(/^data:([^;,]+);base64,(.+)$/);
    if (!match) throw new Error('LOGO_INVALID');
    type = match[1];
    const bytes = Uint8Array.from(atob(match[2]), c => c.charCodeAt(0));
    if (bytes.byteLength > MAX_IMAGE_BYTES) throw new Error('LOGO_TOO_LARGE');
    body = bytes;
  }
  if (!body) return { key: null, url: values.logo_url || null };
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw new Error('LOGO_INVALID');
  const ext = extension(type);
  const prefix = brandId ? `brands/${safePart(userId)}/${safePart(brandId)}` : `brands/${safePart(userId)}`;
  const key = `${prefix}/logo-${crypto.randomUUID()}.${ext}`;
  await env.BRAND_MEDIA.put(key, body, { httpMetadata: { contentType: type }, customMetadata: { user_id: userId, ...(brandId ? { brand_id: brandId } : {}) } });
  const base = String(env.BRAND_MEDIA_PUBLIC_BASE_URL || '').replace(/\/$/, '');
  return { key, ref: `r2://${key}`, url: base ? `${base}/${key.split('/').map(encodeURIComponent).join('/')}` : null };
}

async function createBrand(request: Request, env: Env, claims: Claims) {
  const userId = typeof claims.client_id === 'string' ? claims.client_id.trim() : '';
  if (!userId) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  const { values, logo } = await readBrandPayload(request);
  const name = validateBrandValues(values);
  const uploaded = await uploadBrandLogo(env, userId, null, values, logo);
  const apiKey = `mp_live_${randomToken(32)}`;
  const webhookSecret = `whsec_${randomToken(32)}`;
  const { queue, queueIndex } = await chooseBrandQueue(env, userId);
  const queuedValues = brandQueueValues(values, uploaded.url || uploaded.ref || null);
  const brand = { user_id: userId, ...queuedValues, api_key: apiKey, webhook_secret: webhookSecret, version: 1 };
  await queue.send({ version: 1, event_id: crypto.randomUUID(), type: 'brand.create', operation: 'create', action: 'create', user_id: userId, brand_id: null, brand });
  return { id: null, ...brand, target_version: 1, queue_index: queueIndex };
}

function dataUrlOrNull(value: any) { return typeof value === 'string' && !value.startsWith('data:') ? value : null; }

async function updateBrand(request: Request, env: Env, claims: Claims, brandId: string) {
  const userId = typeof claims.client_id === 'string' ? claims.client_id.trim() : '';
  if (!userId) throw new Error('IDENTITY_MAPPING_NOT_FOUND');
  const { values, logo } = await readBrandPayload(request);
  if (!isUuid(brandId)) throw new Error('INVALID_BRAND_ID');
  validateBrandValues(values);
  const currentVersion = Number(values.version);
  if (!Number.isSafeInteger(currentVersion) || currentVersion < 1) throw new Error('INVALID_BRAND_VERSION');
  const targetVersion = currentVersion + 1;
  const oldLogo = typeof values.logo_ref === 'string' ? values.logo_ref : null;
  const oldKey = oldLogo?.startsWith('r2://') ? oldLogo.slice(5) : null;
  const expectedPrefix = `brands/${safePart(userId)}/${safePart(brandId)}/`;
  if (oldKey && !oldKey.startsWith(expectedPrefix)) throw new Error('INVALID_LOGO_REFERENCE');
  const hasNewLogo = Boolean(logo) || (typeof values.logo_url === 'string' && values.logo_url.startsWith('data:'));
  if (hasNewLogo && oldKey) await env.BRAND_MEDIA.delete(oldKey).catch(() => undefined);
  const uploaded = await uploadBrandLogo(env, userId, brandId, values, logo);
  const nextLogo = uploaded.key ? (uploaded.url || uploaded.ref) : (hasNewLogo ? null : (dataUrlOrNull(values.logo_url) || oldLogo));
  const { queue, queueIndex } = await chooseBrandQueue(env, userId);
  const queuedValues = brandQueueValues(values, nextLogo);
  const brand = { id: brandId, user_id: userId, ...queuedValues, version: targetVersion };
  await queue.send({ version: 1, event_id: crypto.randomUUID(), type: 'brand.update', operation: 'update', action: 'update', user_id: userId, brand_id: brandId, expected_version: currentVersion, previous_logo_url: oldLogo, brand });
  return { ...brand, target_version: targetVersion, queue_index: queueIndex };
}

async function deleteBrand(request: Request, env: Env, claims: Claims, brandId: string) {
  const sql = neon(env.HYPERDRIVE.connectionString) as unknown as Sql;
  const identity = await brandIdentity(sql, claims);
  const rows = await sql.unsafe(`delete from mecopay_heart.brands where id = $1 and user_id = $2 returning logo_url`, [brandId, identity.userId]);
  if (!rows[0]) throw new Error('BRAND_NOT_FOUND');
  const logo = rows[0].logo_url ? String(rows[0].logo_url) : '';
  if (logo.startsWith('r2://')) await env.BRAND_MEDIA.delete(logo.slice(5)).catch(() => undefined);
  await refreshBrandCache(sql, env, identity.userId);
  return { ok: true };
}

export default {
  async fetch(request: Request, env: Env) {
    const headers = originHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...headers, 'access-control-allow-methods': 'POST, GET, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' } });
    const url = new URL(request.url);
    if (url.pathname === '/api/mother-write' && request.method === 'GET') return json({ ok: true, service: 'motherwrite' }, 200, headers);
    if (!url.pathname.startsWith('/api/mother-write')) return json({ error: 'NOT_FOUND' }, 404, headers);
    if (url.pathname === '/api/mother-write' && request.method === 'POST') {
      if (request.headers.get('origin') && request.headers.get('origin') !== (env.ALLOWED_ORIGIN || new URL(request.url).origin)) return json({ error: 'ORIGIN_NOT_ALLOWED' }, 403, headers);
      const gateResponse = await checkProfileGate(env);
      if (!gateResponse.ok) {
        return json({ error: 'PROFILE_GATE_BUSY', retryable: true }, 429, { ...headers, 'retry-after': '2' });
      }
    }
    let claims: Claims;
    try { claims = await verifyJwt(cookieToken(request), env); }
    catch (error) { return json({ error: error instanceof Error ? error.message : 'UNAUTHORIZED' }, 401, headers); }
    try {
      if (url.pathname.endsWith('/media') && request.method === 'GET') return await media(env, claims, request);
      if (url.pathname === '/api/mother-write/brands' && request.method === 'POST') {
        const brand = await createBrand(request, env, claims);
        return json({ ok: true, queued: true, operation: 'create', target_version: brand.target_version, brand }, 202, headers);
      }
      const brandMatch = url.pathname.match(/^\/api\/mother-write\/brands\/([^/]+)$/);
      if (brandMatch && request.method === 'PATCH') {
        const brand = await updateBrand(request, env, claims, decodeURIComponent(brandMatch[1]));
        return json({ ok: true, queued: true, operation: 'update', target_version: brand.target_version, brand }, 202, headers);
      }
      if (brandMatch && request.method === 'DELETE') return json(await deleteBrand(request, env, claims, decodeURIComponent(brandMatch[1])), 200, headers);
      if (url.pathname === '/api/mother-write' && request.method === 'POST') {
        const result = await saveProfile(request, env, claims);
        const responseHeaders = new Headers(headers);
        if (result.token) responseHeaders.set('set-cookie', cookieHeader(result.token, Math.max(0, claims.exp - Math.floor(Date.now() / 1000))));
        return json({ ok: true, profile: result.profile }, 200, responseHeaders);
      }
      return json({ error: 'METHOD_NOT_ALLOWED' }, 405, headers);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'MOTHER_WRITE_FAILED';
      const status = /REQUIRED|INVALID|ALREADY_USED|LOCKED|NOT_FOUND|TOO_LARGE|REFERENCE_MISMATCH/.test(message) ? 400 : message === 'FORBIDDEN' ? 403 : message === 'TOKEN_EXPIRED' ? 401 : 500;
      console.error('[motherwrite]', message);
      return json({ error: message }, status, headers);
    }
  }
};

type GateState = { window: number; count: number };

export class MotherWriteGate {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(): Promise<Response> {
    const window = Math.floor(Date.now() / 1000);
    const current = (await this.state.storage.get<GateState>('counter')) || { window, count: 0 };
    const next: GateState = current.window === window
      ? { window, count: current.count + 1 }
      : { window, count: 1 };

    if (next.count > 500) return new Response('PROFILE_GATE_BUSY', { status: 429 });
    await this.state.storage.put('counter', next);
    return new Response(null, { status: 204 });
  }
}
