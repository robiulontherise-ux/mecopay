export type Brand = {
  id: string;
  user_id?: string | null;
  name: string;
  website_url?: string | null;
  logo_url?: string | null;
  logo_ref?: string | null;
  api_key?: string | null;
  webhook_secret?: string | null;
  support_email?: string | null;
  support_phone?: string | null;
  whatsapp_number?: string | null;
  whatsapp_username?: string | null;
  support_page_url?: string | null;
  facebook_page_url?: string | null;
  telegram_number?: string | null;
  telegram_username?: string | null;
  personal_api?: boolean | null;
  merchant_api?: boolean | null;
  international_api?: boolean | null;
  redirect_links?: Record<string, unknown> | null;
  created_at?: string | null;
  version?: number;
};

export type BrandWriteSnapshot = Omit<Brand, 'id'> & {
  id?: string | null;
};

export type BrandWriteResponse = {
  ok?: boolean;
  queued?: boolean;
  target_version: number;
  brand: BrandWriteSnapshot;
};

export type BrandInput = Omit<Brand, 'id' | 'user_id' | 'api_key' | 'webhook_secret' | 'created_at'> & {
  logo_file?: Blob | null;
};

async function parseResponse<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error || 'Brand request failed');
  return body as T;
}

function toFormData(input: BrandInput) {
  const form = new FormData();
  for (const [key, value] of Object.entries(input)) {
    if (key === 'logo_file' || value === undefined || value === null) continue;
    form.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  if (input.logo_file) form.append('logo', input.logo_file, 'brand-logo.webp');
  return form;
}

export async function readBrands(fresh = false): Promise<Brand[]> {
  const response = await fetch(`/api/mother-read/brands${fresh ? '?fresh=1' : ''}`, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  });
  const body = await parseResponse<{ brands?: Brand[] }>(response);
  return Array.isArray(body.brands) ? body.brands : [];
}

export async function readBrandNameConflict(name: string, excludeBrandId?: string): Promise<boolean> {
  const query = new URLSearchParams({ name });
  if (excludeBrandId) query.set('exclude_id', excludeBrandId);
  const response = await fetch(`/api/mother-read/brands?${query.toString()}`, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  });
  const body = await parseResponse<{ conflict?: boolean }>(response);
  return body.conflict === true;
}

export async function readBrandCredentials(brandId: string): Promise<Pick<Brand, 'id' | 'api_key' | 'webhook_secret'>> {
  const response = await fetch(`/api/mother-read/brands/${encodeURIComponent(brandId)}/credentials`, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  });
  const body = await parseResponse<{ brand?: Pick<Brand, 'id' | 'api_key' | 'webhook_secret'> } | Pick<Brand, 'id' | 'api_key' | 'webhook_secret'>>(response);
  return 'brand' in body && body.brand ? body.brand : body;
}

export async function createBrand(input: BrandInput): Promise<BrandWriteResponse> {
  const response = await fetch('/api/mother-write/brands', {
    method: 'POST',
    credentials: 'include',
    body: toFormData(input)
  });
  return parseResponse<BrandWriteResponse>(response);
}

export async function updateBrand(brandId: string, input: BrandInput): Promise<BrandWriteResponse> {
  const response = await fetch(`/api/mother-write/brands/${encodeURIComponent(brandId)}`, {
    method: 'PATCH',
    credentials: 'include',
    body: toFormData(input)
  });
  return parseResponse<BrandWriteResponse>(response);
}

export async function deleteBrand(brandId: string): Promise<void> {
  const response = await fetch(`/api/mother-write/brands/${encodeURIComponent(brandId)}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: { Accept: 'application/json' }
  });
  await parseResponse(response);
}
