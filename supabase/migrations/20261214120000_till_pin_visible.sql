-- The till PIN is a staff code, not a secret from the business: the owner and
-- team should see it in the workspace (Overview → QR codes → At the till) to
-- tell it to staff, instead of "Set · <date>".
--
-- Keep it next to the hash. The table stays service-role only (no policy, no
-- grants to anon/authenticated), so the public key still can't read it; only
-- the Edge API hands it to people who run the business. Verification at the
-- till still checks pin_hash, with the same lockout.
--
-- PINs saved before this have no plain copy; the workspace asks the owner to
-- set it once more to show it.
--
-- Safe to run twice.

alter table public.provider_till_pins add column if not exists pin text;

comment on column public.provider_till_pins.pin is
  'The till PIN as typed, shown to the business''s team in the workspace. Service-role only, like the rest of this table.';
