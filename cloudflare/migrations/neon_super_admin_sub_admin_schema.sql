-- Super Admin / Sub Admin page-level access schema for Neon.
-- Backend migration only. This file is intentionally not executed by this change.
-- Source of identity: mecopay_heart.profiles.
-- Super Admin authority remains profiles.is_super_admin.

BEGIN;

-- Profile-level role flag. Existing roles such as is_super_admin,
-- is_influencer and is_freelancer remain unchanged.
ALTER TABLE mecopay_heart.profiles
  ADD COLUMN IF NOT EXISTS is_sub_admin boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN mecopay_heart.profiles.is_sub_admin IS
  'Whether this authenticated profile is an active Sub Admin. Writes must be authorized server-side.';

-- Canonical list of Admin pages/actions that can be delegated.
CREATE TABLE IF NOT EXISTS mecopay_heart.admin_permission_catalog (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  permission_key text NOT NULL UNIQUE,
  page_key text NOT NULL,
  action_key text NOT NULL,
  label text NOT NULL,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'inactive')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Permissions granted to a profile by a Super Admin.
CREATE TABLE IF NOT EXISTS mecopay_heart.profile_admin_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id text NOT NULL REFERENCES mecopay_heart.profiles(id) ON DELETE CASCADE,
  permission_id uuid NOT NULL REFERENCES mecopay_heart.admin_permission_catalog(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'revoked')),
  granted_by text NOT NULL REFERENCES mecopay_heart.profiles(id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT now(),
  revoked_by text REFERENCES mecopay_heart.profiles(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  expires_at timestamptz,
  UNIQUE (profile_id, permission_id)
);

-- Immutable-style audit trail for delegation changes.
CREATE TABLE IF NOT EXISTS mecopay_heart.admin_permission_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_profile_id text NOT NULL REFERENCES mecopay_heart.profiles(id) ON DELETE RESTRICT,
  target_profile_id text NOT NULL REFERENCES mecopay_heart.profiles(id) ON DELETE RESTRICT,
  permission_key text,
  action text NOT NULL
    CHECK (action IN (
      'sub_admin_enabled',
      'sub_admin_disabled',
      'permission_granted',
      'permission_revoked',
      'permission_expired'
    )),
  old_status text,
  new_status text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS profile_admin_permissions_active_idx
  ON mecopay_heart.profile_admin_permissions (profile_id, status)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS profile_admin_permissions_permission_idx
  ON mecopay_heart.profile_admin_permissions (permission_id, status);

CREATE INDEX IF NOT EXISTS admin_permission_audit_target_idx
  ON mecopay_heart.admin_permission_audit (target_profile_id, created_at DESC);

CREATE INDEX IF NOT EXISTS admin_permission_audit_actor_idx
  ON mecopay_heart.admin_permission_audit (actor_profile_id, created_at DESC);

-- Initial page/action catalog. These rows are definitions only; no user receives access here.
INSERT INTO mecopay_heart.admin_permission_catalog
  (permission_key, page_key, action_key, label)
VALUES
  ('admin.users.read', 'users', 'read', 'View users'),
  ('admin.users.write', 'users', 'write', 'Manage users'),
  ('admin.reports.read', 'reports', 'read', 'View reports'),
  ('admin.settings.read', 'settings', 'read', 'View settings'),
  ('admin.settings.write', 'settings', 'write', 'Manage settings'),
  ('admin.freelancer.review', 'freelancer', 'review', 'Review Freelancer applications'),
  ('admin.influencer.manage', 'influencer', 'manage', 'Manage Influencers'),
  ('admin.tele_sales.manage', 'tele_sales', 'manage', 'Manage Tele Sales')
ON CONFLICT (permission_key) DO NOTHING;

COMMIT;
