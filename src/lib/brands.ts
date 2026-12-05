export type Brand = {
  id: string;
  user_id?: string;
  name: string;
  website_url?: string | null;
  logo_url?: string | null;
  logo_key?: string | null;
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
  settings?: Record<string, unknown> | null;
  created_at?: string | null;
  updated_at?: string | null;
};

export type BrandInput = Omit<Brand, 'id' | 'user_id' | 'api_key' | 'webhook_secret' | 'logo_key' | 'created_at' | 'updated_at'> & {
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

export async function readBrands(): Promise<Brand[]> {
  const response = await fetch('/api/mother-read/brands', {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  });
  const body = await parseResponse<{ brands?: Brand[] }>(response);
  return Array.isArray(body.brands) ? body.brands : [];
}

export async function readBrandCredentials(brandId: string): Promise<Pick<Brand, 'id' | 'api_key' | 'webhook_secret'>> {
  const response = await fetch(`/api/mother-read/brands/${encodeURIComponent(brandId)}/credentials`, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  });
  return parseResponse(response).then((body: any) => body.brand || body);
}

export async function createBrand(input: BrandInput): Promise<Brand> {
  const response = await fetch('/api/mother-write/brands', {
    method: 'POST',
    credentials: 'include',
    body: toFormData(input)
  });
  const body = await parseResponse<{ brand: Brand }>(response);
  return body.brand;
}

export async function updateBrand(brandId: string, input: BrandInput): Promise<Brand> {
  const response = await fetch(`/api/mother-write/brands/${encodeURIComponent(brandId)}`, {
    method: 'PATCH',
    credentials: 'include',
    body: toFormData(input)
  });
  const body = await parseResponse<{ brand: Brand }>(response);
  return body.brand;
}

export async function deleteBrand(brandId: string): Promise<void> {
  const response = await fetch(`/api/mother-write/brands/${encodeURIComponent(brandId)}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: { Accept: 'application/json' }
  });
  await parseResponse(response);
}
