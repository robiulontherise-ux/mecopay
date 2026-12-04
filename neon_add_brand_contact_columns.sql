ALTER TABLE mecopay_heart.brands
  ADD COLUMN IF NOT EXISTS support_phone text,
  ADD COLUMN IF NOT EXISTS whatsapp_number text,
  ADD COLUMN IF NOT EXISTS whatsapp_username text,
  ADD COLUMN IF NOT EXISTS support_page_url text,
  ADD COLUMN IF NOT EXISTS facebook_page_url text,
  ADD COLUMN IF NOT EXISTS telegram_number text,
  ADD COLUMN IF NOT EXISTS telegram_username text;
