-- Growth kit: lifecycle emails, web push, founding partners, staff codes,
-- Pro tier and mini-sites (everysub.net/<slug>).
--
-- Additive only: new tables and nullable/defaulted columns. Nothing existing
-- changes meaning, and every new feature stays dark until an admin sets it.

-- ── 1. Lifecycle emails (abandoned checkout, welcome) ───────────────────────
-- One row per (kind, subject) claimed BEFORE the send, so overlapping runs of
-- /cron/lifecycle-emails can never send the same email twice.
create table if not exists public.lifecycle_email_log (
  kind text not null check (kind in ('abandoned_1', 'abandoned_24', 'welcome')),
  subject_id text not null,
  user_id text,
  sent_at timestamptz not null default now(),
  primary key (kind, subject_id)
);
alter table public.lifecycle_email_log enable row level security;
-- No policies: only the Edge function (service role) reads or writes it.

-- ── 2. Web push ─────────────────────────────────────────────────────────────
create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id text not null,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
-- No policies: written and read through /push/* on the Edge function only.

-- ── 3. Founding partners, Pro tier, mini-sites ──────────────────────────────
alter table public.providers
  add column if not exists founding_partner boolean not null default false,
  add column if not exists founding_partner_since date,
  add column if not exists plan_tier text not null default 'free',
  add column if not exists pro_until date,
  add column if not exists site_slug text,
  add column if not exists site_settings jsonb not null default '{}'::jsonb;

do $$ begin
  alter table public.providers add constraint providers_plan_tier_check check (plan_tier in ('free', 'pro', 'pro_plus'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.providers add constraint providers_site_slug_format
    check (site_slug is null or site_slug ~ '^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$');
exception when duplicate_object then null; end $$;
create unique index if not exists providers_site_slug_key on public.providers (lower(site_slug)) where site_slug is not null;

-- A business may edit its own row (RLS es_can_manage). These columns are the
-- platform's to grant, so only an admin (or the service role) changes them.
create or replace function public.providers_guard_platform_columns()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or public.es_is_admin() then return new; end if;
  if new.founding_partner is distinct from old.founding_partner
     or new.founding_partner_since is distinct from old.founding_partner_since
     or new.plan_tier is distinct from old.plan_tier
     or new.pro_until is distinct from old.pro_until
     or new.site_slug is distinct from old.site_slug then
    raise exception 'Only EverySub can change partner status, tier or site address.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists providers_guard_platform_columns on public.providers;
create trigger providers_guard_platform_columns before update on public.providers
  for each row execute function public.providers_guard_platform_columns();

-- ── 4. Staff codes ──────────────────────────────────────────────────────────
-- A barista or front-desk person gets a code (and a link ?staff=CODE). Orders
-- carry it in metadata.staff_code; the admin report counts paid orders per
-- code so the bonus ($2–3 per sale) can be paid out.
create table if not exists public.staff_codes (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.providers(id) on delete cascade,
  code text not null,
  staff_name text not null,
  bonus_cents integer not null default 200 check (bonus_cents between 0 and 10000),
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists staff_codes_code_key on public.staff_codes (upper(code));
alter table public.staff_codes enable row level security;
drop policy if exists es_read on public.staff_codes;
drop policy if exists es_write on public.staff_codes;
create policy es_read on public.staff_codes for select to authenticated
  using ((select public.es_can_manage(provider_id)));
create policy es_write on public.staff_codes for all to authenticated
  using ((select public.es_is_admin())) with check ((select public.es_is_admin()));

-- Paid sales per staff code, for the admin report. Admin-only via the function.
create or replace function public.staff_code_sales(p_since timestamptz default now() - interval '90 days')
returns table (code text, staff_name text, provider_id uuid, provider_name text, bonus_cents integer, sales integer, revenue_cents bigint)
language sql stable security definer set search_path = '' as $$
  select sc.code, sc.staff_name, sc.provider_id, p.name, sc.bonus_cents,
         count(ps.id)::integer, coalesce(sum(ps.price_cents), 0)::bigint
  from public.staff_codes sc
  join public.providers p on p.id = sc.provider_id
  left join public.provider_subscriptions ps
    on upper(ps.metadata->>'staff_code') = upper(sc.code)
   and ps.payment_status = 'paid' and ps.created_at >= p_since
  where public.es_is_admin()
  group by sc.code, sc.staff_name, sc.provider_id, p.name, sc.bonus_cents
$$;
revoke all on function public.staff_code_sales(timestamptz) from public;
grant execute on function public.staff_code_sales(timestamptz) to authenticated, service_role;

-- ── 5. Mini-site funnel stages ──────────────────────────────────────────────
alter table public.funnel_events drop constraint if exists funnel_events_stage_check;
alter table public.funnel_events add constraint funnel_events_stage_check
  check (stage = any (array['provider_view', 'plan_view', 'checkout_start', 'payment_chosen', 'site_view', 'whatsapp_click']));

-- ── 6. The clock: lifecycle emails hourly ───────────────────────────────────
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'lifecycle_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'lifecycle_key',
      'x-cron-key for POST /api/cron/lifecycle-emails');
  end if;
end $$;

select cron.unschedule('lifecycle-emails') where exists (select 1 from cron.job where jobname = 'lifecycle-emails');
select cron.schedule(
  'lifecycle-emails',
  '15 * * * *',
  $job$
    select net.http_post(
      url := 'https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api/cron/lifecycle-emails',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'lifecycle_key')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 60000
    );
  $job$
);
