export interface AuthWorkerUser {
  id: string;
  name: string;
  email: string;
  emailVerified?: boolean;
  image?: string | null;
  user_metadata?: Record<string, any>;
}

export interface AuthWorkerSession {
  session: {
    id: string;
    expiresAt: string;
    [key: string]: unknown;
  };
  user: AuthWorkerUser;
}

const REFRESH_SKEW_MS = 60_000;
let refreshTimer: number | null = null;
let refreshInFlight: Promise<AuthWorkerSession | null> | null = null;

const TERMINAL_SESSION_ERRORS = new Set([
  'DEVICE_MISMATCH',
  'SESSION_REPLACED',
  'SESSION_REVOKED',
  'MOTHER_LOGIN_REQUIRED',
  'UNAUTHENTICATED',
]);

async function sessionErrorCode(response: Response): Promise<string | null> {
  const payload = await response.clone().json().catch(() => ({}));
  return typeof payload?.error === 'string' ? payload.error : null;
}

function isTerminalSessionResponse(response: Response, errorCode: string | null): boolean {
  return response.status === 401 || response.status === 403 || Boolean(errorCode && TERMINAL_SESSION_ERRORS.has(errorCode));
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function serializeWebAuthnCredential(value: Credential | null): Record<string, unknown> {
  if (!value) throw new Error('PASSKEY_CANCELLED');
  const credential = value as PublicKeyCredential;
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: encodeBase64Url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      authenticatorData: encodeBase64Url(response.authenticatorData),
      signature: encodeBase64Url(response.signature),
      userHandle: response.userHandle ? encodeBase64Url(response.userHandle) : null,
    },
  };
}

async function completeMotherMfa(preauthToken: string): Promise<boolean> {
  const optionsResponse = await fetch('/api/auth/mother/mfa/login/options', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', Authorization: `Bearer ${preauthToken}` }, body: '{}',
  });
  const options = await optionsResponse.json().catch(() => ({}));
  if (!optionsResponse.ok || typeof options.challenge !== 'string') return false;
  const publicKey: PublicKeyCredentialRequestOptions = {
    ...options,
    challenge: decodeBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials || []).map((item: { id: string }) => ({ ...item, id: decodeBase64Url(item.id) })),
  };
  const credential = await navigator.credentials.get({ publicKey });
  const verifyResponse = await fetch('/api/auth/mother/mfa/login/verify', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${preauthToken}` },
    body: JSON.stringify({ credential: serializeWebAuthnCredential(credential) }),
  });
  return verifyResponse.ok;
}

async function fetchMotherSession(): Promise<AuthWorkerSession | null> {
  const response = await fetch('/api/auth/get-session', {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    const errorCode = await sessionErrorCode(response);
    const error = new Error(errorCode || `AUTH_SESSION_${response.status}`);
    if (isTerminalSessionResponse(response, errorCode)) (error as Error & { terminal?: boolean }).terminal = true;
    throw error;
  }
  const payload = await response.json() as AuthWorkerSession | null;
  if (!payload?.session || !payload.user?.id) return null;
  return payload;
}

function scheduleMotherRefresh(session: AuthWorkerSession): void {
  if (typeof window === 'undefined') return;
  if (refreshTimer !== null) window.clearTimeout(refreshTimer);
  const expiresAt = Date.parse(session.session.expiresAt);
  if (!Number.isFinite(expiresAt)) return;
  const delay = Math.max(1_000, expiresAt - Date.now() - REFRESH_SKEW_MS);
  refreshTimer = window.setTimeout(() => {
    void refreshAuthWorkerSession({ retryOnFailure: true });
  }, delay);
}

export async function refreshAuthWorkerSession(options: { retryOnFailure?: boolean } = {}): Promise<AuthWorkerSession | null> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const response = await fetch('/api/auth/session-token', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { Origin: window.location.origin, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!response.ok) {
      const pending = await response.clone().json().catch(() => ({}));
      if (response.status === 403 && pending?.error === 'MFA_REQUIRED' && typeof pending.preauth_token === 'string') {
        try {
          if (await completeMotherMfa(pending.preauth_token)) {
            const session = await fetchMotherSession();
            if (session) scheduleMotherRefresh(session);
            return session;
          }
        } catch (error) {
          console.warn('Mother MFA verification was not completed:', error);
        }
      }
      const errorCode = typeof pending?.error === 'string' ? pending.error : null;
      if (isTerminalSessionResponse(response, errorCode)) return null;
      if (options.retryOnFailure && response.status >= 500) {
        throw new Error(`AUTH_REFRESH_${response.status}`);
      }
      return null;
    }
    const payload = await response.json().catch(() => ({}));
    if (typeof payload?.token !== 'string') return null;
    const session = await fetchMotherSession();
    if (session) scheduleMotherRefresh(session);
    return session;
  })().catch((error) => {
    console.warn('Auth Worker background refresh failed:', error);
    if (options.retryOnFailure && typeof window !== 'undefined') {
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        void refreshAuthWorkerSession({ retryOnFailure: true });
      }, 60_000);
    }
    return null;
  }).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export async function getAuthWorkerSession(): Promise<AuthWorkerSession | null> {
  try {
    const session = await fetchMotherSession();
    if (session) {
      scheduleMotherRefresh(session);
      return session;
    }
  } catch (error) {
    if ((error as Error & { terminal?: boolean })?.terminal) return null;
    // A transient network/server error is not proof of logout; try the refresh source once.
    console.warn('Auth Worker session check failed; attempting refresh:', error);
  }

  const refreshed = await refreshAuthWorkerSession({ retryOnFailure: true });
  if (refreshed) return refreshed;
  return null;
}

export async function signOutAuthWorker(): Promise<void> {
  if (refreshTimer !== null && typeof window !== 'undefined') window.clearTimeout(refreshTimer);
  refreshTimer = null;
  const response = await fetch('/api/auth/sign-out', {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!response.ok) throw new Error('Could not sign out from the Auth Worker. Please try again.');
}

export interface SenderBrandStatus { client_id: string; brand_id: string; brand_name: string; sms_enabled: boolean; sms_country_code: string | null; sim_slot: number | null; is_connected: boolean; }
export async function getSenderBrandStatuses(): Promise<SenderBrandStatus[]> {
  const tokenResponse = await fetch('/api/auth/session-token', { method: 'POST', credentials: 'same-origin', headers: { Origin: window.location.origin, Accept: 'application/json', 'Content-Type': 'application/json' }, body: '{}' });
  const token = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || typeof token?.token !== 'string') return [];
  const response = await fetch('/api/auth/mobile/sender-brands', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json', Authorization: `Bearer ${token.token}` } });
  if (!response.ok) throw new Error('Could not load SMS sender status.');
  const payload = await response.json() as { brands?: SenderBrandStatus[] };
  return Array.isArray(payload.brands) ? payload.brands : [];
}
