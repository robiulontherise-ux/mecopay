import { neon } from '@neondatabase/serverless';

interface Env {
  brandcreatupdate: { connectionString: string };
  BRAND_MEDIA: R2Bucket;
}

type Brand = {
  id?: string;
  user_id: string;
  name: string;
  website_url?: string | null;
  logo_url?: string | null;
  api_key?: string;
  webhook_secret?: string;
  support_email?: string | null;
  support_phone?: string | null;
  whatsapp_number?: string | null;
  whatsapp_username?: string | null;
  support_page_url?: string | null;
  facebook_page_url?: string | null;
  telegram_number?: string | null;
  telegram_username?: string | null;
  personal_api: boolean;
  merchant_api: boolean;
  international_api: boolean;
  redirect_links: Record<string, unknown>;
  version: number;
};

type Event = {
  version: 1; // queue-envelope schema version; distinct from brand.version
  event_id: string;
  type: 'brand.create' | 'brand.update';
  user_id: string;
  brand_id: string | null;
  expected_version?: number;
  previous_logo_url?: string | null;
  brand: Brand;
};

type QueueMessage = { body: unknown; id: string; ack(): void; retry(options?: { delaySeconds?: number }): void };
type QueueBatch = { messages: QueueMessage[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isEvent(value: unknown): value is Event {
  if (!isRecord(value) || value.version !== 1 || typeof value.event_id !== 'string' ||
      typeof value.user_id !== 'string' || !isRecord(value.brand)) return false;
  const brand = value.brand;
  if (brand.user_id !== value.user_id || typeof brand.name !== 'string' ||
      !Number.isSafeInteger(brand.version) || Number(brand.version) < 1) return false;
  if (value.type === 'brand.create') return value.brand_id == null && brand.version === 1 &&
    typeof brand.api_key === 'string' && typeof brand.webhook_secret === 'string';
  if (value.type === 'brand.update') return typeof value.brand_id === 'string' &&
    brand.id === value.brand_id && Number.isSafeInteger(value.expected_version) &&
    Number(brand.version) === Number(value.expected_version) + 1;
  return false;
}

function safePart(value: string) { return value.replace(/[^a-zA-Z0-9_-]/g, '_'); }

async function invalidateBrandCache(userId: string) {
  const key = new Request(`https://mecopay.space/__mother-brand-cache/${encodeURIComponent(userId)}`);
  try { await caches.default.delete(key); }
  catch (error) { console.warn('[brand-queue] cache invalidation failed', error instanceof Error ? error.message : 'unknown'); }
}

async function createBrand(sql: any, brand: Brand) {
  await sql`insert into mecopay_heart.brands
    (user_id, name, website_url, logo_url, api_key, webhook_secret,
     support_email, support_phone, whatsapp_number, whatsapp_username, support_page_url,
     facebook_page_url, telegram_number, telegram_username, personal_api, merchant_api,
     international_api, redirect_links, version)
    values (${brand.user_id}, ${brand.name}, ${brand.website_url || null}, ${brand.logo_url || null},
     ${brand.api_key}, ${brand.webhook_secret}, ${brand.support_email || null}, ${brand.support_phone || null},
     ${brand.whatsapp_number || null}, ${brand.whatsapp_username || null}, ${brand.support_page_url || null},
     ${brand.facebook_page_url || null}, ${brand.telegram_number || null}, ${brand.telegram_username || null},
     ${Boolean(brand.personal_api)}, ${Boolean(brand.merchant_api)}, ${Boolean(brand.international_api)},
     ${JSON.stringify(brand.redirect_links || {})}::jsonb, 1)`;
}

async function updateBrand(sql: any, event: Event, env: Env) {
  const brand = event.brand;
  const rows = await sql`update mecopay_heart.brands set
    name=${brand.name}, website_url=${brand.website_url || null}, logo_url=${brand.logo_url || null},
    support_email=${brand.support_email || null}, support_phone=${brand.support_phone || null},
    whatsapp_number=${brand.whatsapp_number || null}, whatsapp_username=${brand.whatsapp_username || null},
    support_page_url=${brand.support_page_url || null}, facebook_page_url=${brand.facebook_page_url || null},
    telegram_number=${brand.telegram_number || null}, telegram_username=${brand.telegram_username || null},
    personal_api=${Boolean(brand.personal_api)}, merchant_api=${Boolean(brand.merchant_api)},
    international_api=${Boolean(brand.international_api)}, redirect_links=${JSON.stringify(brand.redirect_links || {})}::jsonb,
    version=${brand.version}
    where id=${event.brand_id} and user_id=${event.user_id} and version=${event.expected_version}
    returning id`;
  if (!rows.length) throw new Error('BRAND_NOT_FOUND_OR_STALE_VERSION');
  const previous = event.previous_logo_url;
  if (previous && previous !== brand.logo_url && previous.startsWith('r2://')) {
    const key = previous.slice(5);
    if (key.startsWith(`brands/${safePart(event.user_id)}/`)) {
      await env.BRAND_MEDIA.delete(key).catch(error => console.warn('[brand-queue] old logo cleanup failed', error instanceof Error ? error.message : 'unknown'));
    }
  }
}

function errorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const cause = error.cause;
  if (isRecord(cause) && typeof cause.code === 'string') return cause.code;
  return typeof error.code === 'string' ? error.code : undefined;
}

export default {
  async queue(batch: QueueBatch, env: Env) {
    const sql = neon(env.brandcreatupdate.connectionString);
    for (const message of batch.messages) {
      const event = message.body;
      if (!isEvent(event)) {
        console.error('[brand-queue] malformed Brand event; acknowledging', message.id);
        message.ack();
        continue;
      }
      try {
        if (event.type === 'brand.create') await createBrand(sql, event.brand);
        else await updateBrand(sql, event, env);
        await invalidateBrandCache(event.user_id);
        message.ack();
      } catch (error) {
        const code = errorCode(error);
        const messageText = error instanceof Error ? error.message : 'unknown';
        console.error('[brand-queue] Brand write failed', { messageId: message.id, eventId: event.event_id, type: event.type, code, error: messageText });
        if (code === '23505' || messageText === 'BRAND_NOT_FOUND_OR_STALE_VERSION') message.ack();
        else message.retry({ delaySeconds: 5 });
      }
    }
  }
};
