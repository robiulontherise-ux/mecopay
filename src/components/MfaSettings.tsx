import React, { useEffect, useMemo, useState } from 'react';
import { KeyRound, LockKeyhole, ShieldAlert, ShieldCheck, TimerReset } from 'lucide-react';

type MfaSettingsProps = {
  hasSavedRequiredProfile: boolean;
  userId?: string | null;
};

const COOLDOWN_MS = 60_000;
const SAVED_AT_PREFIX = 'mother-mfa-profile-saved-at:';

function readSavedAt(userId?: string | null): number | null {
  if (!userId || typeof window === 'undefined') return null;
  try {
    const value = Number(window.localStorage.getItem(`${SAVED_AT_PREFIX}${userId}`));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeSavedAt(userId: string | null | undefined, value: number) {
  if (!userId || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(`${SAVED_AT_PREFIX}${userId}`, String(value));
  } catch {
    // Local storage can be unavailable in private/restricted browser contexts.
  }
}

export default function MfaSettings({ hasSavedRequiredProfile, userId }: MfaSettingsProps) {
  const [profileSavedAt, setProfileSavedAt] = useState<number | null>(() => readSavedAt(userId));
  const [now, setNow] = useState(() => Date.now());
  const [is2FAEnabled, setIs2FAEnabled] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setProfileSavedAt(readSavedAt(userId));
  }, [userId]);

  useEffect(() => {
    if (!hasSavedRequiredProfile) return;

    // A profile that was already saved before this UI existed gets one initial
    // cooldown; a new successful save is timestamped by the save handler below.
    if (!profileSavedAt) {
      const timestamp = Date.now();
      writeSavedAt(userId, timestamp);
      setProfileSavedAt(timestamp);
      setNow(timestamp);
    }
  }, [hasSavedRequiredProfile, profileSavedAt, userId]);

  useEffect(() => {
    if (!profileSavedAt || !hasSavedRequiredProfile) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [hasSavedRequiredProfile, profileSavedAt]);

  const secondsRemaining = useMemo(() => {
    if (!hasSavedRequiredProfile || !profileSavedAt) return 60;
    return Math.max(0, Math.ceil((profileSavedAt + COOLDOWN_MS - now) / 1000));
  }, [hasSavedRequiredProfile, now, profileSavedAt]);

  const canEnable = hasSavedRequiredProfile && secondsRemaining === 0;

  const handleEnable = () => {
    if (!canEnable) return;
    setError('Mother passkey setup will be connected when the deferred Auth Worker MFA routes are added.');
  };

  return (
    <div className="pt-6 border-t border-slate-800/50 mt-4">
      <div className="flex justify-between items-start gap-4 mb-4">
        <div>
          <h3 className="text-white font-medium flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            Two-Step Verification
          </h3>
          <p className="text-xs text-slate-400 mt-1">
            Secure your Mother Dashboard with a device passkey. Your biometric data never leaves your device.
          </p>
        </div>
        {is2FAEnabled && <span className="text-xs text-emerald-400 font-semibold">Active</span>}
      </div>

      {!hasSavedRequiredProfile ? (
        <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 flex items-start gap-3">
          <LockKeyhole className="w-5 h-5 text-slate-500 mt-0.5 shrink-0" />
          <div>
            <p className="text-sm text-slate-300 font-medium">Two-Step Verification is locked</p>
            <p className="text-xs text-slate-500 mt-1">
              Save your required Profile information first. This security service will unlock like the other services after a successful save.
            </p>
          </div>
        </div>
      ) : (
        <>
          <div className="rounded-lg border border-slate-800 bg-slate-900/60 p-4 mb-4">
            <div className="flex items-start gap-3">
              {canEnable ? (
                <KeyRound className="w-5 h-5 text-emerald-400 mt-0.5 shrink-0" />
              ) : (
                <TimerReset className="w-5 h-5 text-amber-400 mt-0.5 shrink-0" />
              )}
              <div>
                <p className="text-sm text-slate-300 font-medium">
                  {canEnable ? 'Two-Step Verification is ready to enable' : 'Two-Step Verification is unlocked'}
                </p>
                <p className="text-xs text-slate-500 mt-1">
                  {canEnable
                    ? 'You can now explicitly enable Mother-only passkey verification.'
                    : `For security, enable will be available after a minimum 60-second waiting period. ${secondsRemaining}s remaining.`}
                </p>
              </div>
            </div>
          </div>

          {error && (
            <div className="mb-4 p-3 bg-amber-500/10 border border-amber-500/20 rounded-lg flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-400 mt-0.5 shrink-0" />
              <p className="text-xs text-amber-300">{error}</p>
            </div>
          )}

          <button
            type="button"
            onClick={handleEnable}
            disabled={!canEnable || is2FAEnabled}
            className="w-full flex items-center justify-center gap-2 border px-4 py-3 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 bg-slate-800 hover:bg-slate-700 text-white border-slate-700"
          >
            <KeyRound className="w-5 h-5 text-emerald-400" />
            {is2FAEnabled ? 'Two-Step Verification Enabled' : canEnable ? 'Enable Two-Step Verification' : `Enable in ${secondsRemaining}s`}
          </button>
        </>
      )}
    </div>
  );
}
