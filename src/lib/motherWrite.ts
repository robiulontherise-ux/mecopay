export type MotherWriteProfileInput = {
  name?: string;
  phone?: string;
  phone_type?: 'whatsapp' | 'telegram' | 'both';
  country?: string;
  language?: string;
  nid_number?: string;
  nid_front?: Blob | null;
  nid_back?: Blob | null;
  selfie?: Blob | null;
  profile_image?: Blob | null;
};

export type MotherWriteProfile = {
  name: string | null;
  phone: string | null;
  phone_type: string | null;
  country: string | null;
  language: string | null;
  profile_image_key: string | null;
  verification_status: string | null;
  rejection_reason: string | null;
};

export type MotherWriteResponse = {
  ok: boolean;
  profile: MotherWriteProfile;
};

export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const response = await fetch(dataUrl);
  return response.blob();
}

export async function motherWriteProfile(input: MotherWriteProfileInput): Promise<MotherWriteResponse> {
  const form = new FormData();
  for (const key of ['name', 'phone', 'phone_type', 'country', 'language', 'nid_number'] as const) {
    if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
      const value = input[key] || '';
      form.set(key, key === 'phone' ? value.replace(/[\s().-]/g, '') : value);
    }
  }
  for (const key of ['nid_front', 'nid_back', 'selfie', 'profile_image'] as const) {
    const value = input[key];
    if (value) form.append(key, value, `${key}.webp`);
  }
  const response = await fetch('/api/mother-write', { method: 'POST', credentials: 'include', body: form });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'Profile save failed');
  return body as MotherWriteResponse;
}

// Clients may only read their own profile image; the Worker returns 403 for KYC
// kinds. The wider type stays for the future admin-only read path.
export function motherWriteMedia(kind: 'profile_image' | 'nid_front' | 'nid_back' | 'selfie') {
  return `/api/mother-read/media?kind=${encodeURIComponent(kind)}`;
}
