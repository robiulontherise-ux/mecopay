export type MotherWriteProfileInput = {
  name?: string;
  nationality?: string;
  phone?: string;
  phone_type?: 'whatsapp' | 'telegram' | 'both';
  profile_image_ref?: string | null;
  nid_number?: string;
  nid_front?: Blob | null;
  nid_back?: Blob | null;
  selfie?: Blob | null;
  profile_image?: Blob | null;
};

export type MotherWriteProfile = {
  name: string | null;
  nationality: string | null;
  phone: string | null;
  phone_type: string | null;
  profile_image_key: string | null;
  verification_status: string | null;
  rejection_reason: string | null;
};

export type MotherWriteResponse = {
  ok: boolean;
  profile: MotherWriteProfile;
};

export type MotherWriteRetryInfo = {
  retryNumber: number;
  maxRetries: number;
  delayMs: number;
};

export async function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  const response = await fetch(dataUrl);
  return response.blob();
}

export async function motherWriteProfile(
  input: MotherWriteProfileInput,
  options: { onRetry?: (info: MotherWriteRetryInfo) => void } = {}
): Promise<MotherWriteResponse> {
  const maxRetries = 3;
  const retryDelayMs = 2_000;

  const makeForm = () => {
    const form = new FormData();
    for (const key of ['name', 'nationality', 'phone', 'phone_type', 'profile_image_ref', 'nid_number'] as const) {
      if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
        const value = input[key] || '';
        form.set(key, key === 'phone' ? value.replace(/[\s().-]/g, '') : value);
      }
    }
    for (const key of ['nid_front', 'nid_back', 'selfie', 'profile_image'] as const) {
      const value = input[key];
      if (value) form.append(key, value, `${key}.webp`);
    }
    return form;
  };

  for (let retryNumber = 0; ; retryNumber += 1) {
    const response = await fetch('/api/mother-write', {
      method: 'POST',
      credentials: 'include',
      body: makeForm()
    });
    const body = await response.json().catch(() => ({}));

    if (response.ok) return body as MotherWriteResponse;

    const retryable = response.status === 429 || response.status === 503;
    if (!retryable || retryNumber >= maxRetries) {
      throw new Error(retryable ? 'PROFILE_SAVE_RETRY_EXHAUSTED' : (body.error || 'Profile save failed'));
    }

    options.onRetry?.({ retryNumber: retryNumber + 1, maxRetries, delayMs: retryDelayMs });
    await new Promise<void>((resolve) => setTimeout(resolve, retryDelayMs));
  }
}

// Clients may only read their own profile image; the Worker returns 403 for KYC
// kinds. The wider type stays for the future admin-only read path.
export function motherWriteMedia(kind: 'profile_image' | 'nid_front' | 'nid_back' | 'selfie') {
  return `/api/mother-read/media?kind=${encodeURIComponent(kind)}`;
}
