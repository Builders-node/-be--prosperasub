-- Partner API: keys, rate limits, sales brought by a partner, and webhooks.
--
-- A partner (a hotel site, a travel agent, an app) reads the public catalog
-- (routes/public-catalog.ts) and sells through it: the partner API
-- (routes/partner-api.ts) makes a checkout link to everysub.net that carries
-- ?partner=<ref_code>&partner_ref=<the partner's own order id>. The customer
-- signs in and pays on the site, as always. The site keeps those two values
-- (frontend lib/attribution.ts, 30 days) and the order is stamped here with the
-- partner and the partner's commission rate at that moment. Whenever a stamped
-- order is created, paid or cancelled, an event goes into api_partner_events;
-- pg_cron calls POST /api/cron/partner-webhooks every minute, which sends the
-- events to the partner's webhook, signed with HMAC-SHA256.
--
--   api_partners       one row per partner. The API key is stored as its
--                      SHA-256 only (shown once, on creation or rotation).
--                      commission_pct is what EverySub pays the partner on a
--                      paid order it brought (reporting only: no money moves).
--   api_rate_hits      per-minute counters (unlogged: losing them on a crash
--                      only resets a minute's count).
--   api_partner_events the webhook outbox, with retries.
--
-- Everything is service-role only. Additive: three tables, three nullable
-- columns on provider_subscriptions and rental_bookings, two triggers each.

create table if not exists public.api_partners (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  contact_email text check (contact_email is null or char_length(contact_email) <= 200),
  -- What goes on links: ?partner=<ref_code>. Lower case, short, public.
  ref_code text not null,
  key_hash text not null,
  -- The first characters of the key, so an admin can tell keys apart ("es_live_a1b2").
  key_prefix text not null,
  commission_pct numeric(5,2) not null default 0 check (commission_pct >= 0 and commission_pct <= 50),
  rate_limit_per_min int not null default 600 check (rate_limit_per_min between 1 and 100000),
  status text not null default 'active' check (status in ('active', 'revoked')),
  webhook_url text check (webhook_url is null or (webhook_url ~ '^https://' and char_length(webhook_url) <= 500)),
  webhook_secret text,
  notes text check (notes is null or char_length(notes) <= 1000),
  last_used_at timestamptz,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint api_partners_ref_code_format check (ref_code ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(ref_code) between 2 and 40)
);
create unique index if not exists api_partners_ref_code_key on public.api_partners (ref_code);
create unique index if not exists api_partners_key_hash_key on public.api_partners (key_hash);

create unlogged table if not exists public.api_rate_hits (
  bucket text not null,
  window_start timestamptz not null,
  hits int not null default 0,
  primary key (bucket, window_start)
);

create table if not exists public.api_partner_events (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.api_partners(id) on delete cascade,
  type text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  delivered_at timestamptz,
  failed_at timestamptz,
  last_status int,
  last_error text
);
create index if not exists api_partner_events_due_idx on public.api_partner_events (next_attempt_at)
  where delivered_at is null and failed_at is null;
create index if not exists api_partner_events_partner_idx on public.api_partner_events (partner_id, created_at desc);

alter table public.api_partners enable row level security;
alter table public.api_rate_hits enable row level security;
alter table public.api_partner_events enable row level security;
revoke all on public.api_partners, public.api_rate_hits, public.api_partner_events from anon, authenticated;
-- No policies on purpose: service role only (keys, secrets, money).

comment on table public.api_partners is
  'Partner API accounts (routes/partner-api.ts): key hash, ?partner= ref code, commission rate, webhook. Service-role only.';
comment on table public.api_rate_hits is 'Per-minute request counters for the public/partner API (api_rate_hit).';
comment on table public.api_partner_events is 'Webhook outbox for partners: created/paid/cancelled on orders they brought. Sent by /api/cron/partner-webhooks.';

-- ── Which partner brought an order ──────────────────────────────────────────
alter table public.provider_subscriptions add column if not exists partner_id uuid references public.api_partners(id) on delete set null;
alter table public.rental_bookings        add column if not exists partner_id uuid references public.api_partners(id) on delete set null;
alter table public.provider_subscriptions add column if not exists partner_ref text;
alter table public.rental_bookings        add column if not exists partner_ref text;
alter table public.provider_subscriptions add column if not exists partner_commission_pct numeric(5,2);
alter table public.rental_bookings        add column if not exists partner_commission_pct numeric(5,2);
comment on column public.provider_subscriptions.partner_id is
  'API partner (api_partners) whose checkout link brought this order; partner_ref is the partner''s own order id, partner_commission_pct its rate then. Stamped by stamp_api_partner only.';
create index if not exists provider_subscriptions_partner_idx on public.provider_subscriptions (partner_id, created_at desc) where partner_id is not null;
create index if not exists rental_bookings_partner_idx        on public.rental_bookings (partner_id, created_at desc) where partner_id is not null;

-- Browsers never choose the partner: a subscription carries it in
-- metadata.attribution (what the site captured from the link), a rental
-- booking gets it from the Edge API (rentals.ts, service role). Anything a
-- signed-in browser writes to these columns is replaced.
create or replace function public.stamp_api_partner()
returns trigger
language plpgsql security definer set search_path to 'public'
as $function$
declare
  trusted boolean := coalesce(auth.role(), 'service_role') not in ('anon', 'authenticated');
  code text;
  ext text;
  p record;
begin
  if tg_op = 'UPDATE' then
    if not trusted then
      new.partner_id := old.partner_id;
      new.partner_ref := old.partner_ref;
      new.partner_commission_pct := old.partner_commission_pct;
    end if;
    return new;
  end if;

  if tg_table_name = 'provider_subscriptions' then
    code := nullif(lower(trim(new.metadata->'attribution'->>'partner')), '');
    ext := nullif(trim(new.metadata->'attribution'->>'partner_ref'), '');
  elsif trusted and new.partner_id is not null then
    select id, ref_code into p from public.api_partners where id = new.partner_id and status = 'active';
    code := p.ref_code;
    ext := nullif(trim(new.partner_ref), '');
  end if;

  new.partner_id := null;
  new.partner_ref := null;
  new.partner_commission_pct := null;
  if code is null then return new; end if;

  select id, commission_pct into p from public.api_partners where ref_code = code and status = 'active';
  if p.id is null then return new; end if;
  new.partner_id := p.id;
  new.partner_ref := left(ext, 100);
  new.partner_commission_pct := p.commission_pct;
  return new;
exception when others then
  -- Attribution never blocks an order.
  new.partner_id := null;
  new.partner_ref := null;
  new.partner_commission_pct := null;
  return new;
end $function$;
revoke all on function public.stamp_api_partner() from public, anon, authenticated;

drop trigger if exists stamp_api_partner on public.provider_subscriptions;
create trigger stamp_api_partner before insert or update of partner_id, partner_ref, partner_commission_pct
  on public.provider_subscriptions for each row execute function public.stamp_api_partner();
drop trigger if exists stamp_api_partner on public.rental_bookings;
create trigger stamp_api_partner before insert or update of partner_id, partner_ref, partner_commission_pct
  on public.rental_bookings for each row execute function public.stamp_api_partner();

-- The sale as a partner sees it: no customer details, ever.
create or replace function public.api_partner_sale(p_table text, r jsonb)
returns jsonb
language sql immutable
as $$
  select jsonb_build_object(
    'id', r->>'id',
    'type', case p_table when 'rental_bookings' then 'rental' else 'subscription' end,
    'reference', r->>'partner_ref',
    'status', r->>'status',
    'paymentStatus', r->>'payment_status',
    'paid', (r->>'payment_status') = 'paid',
    'amount', jsonb_build_object('cents', a.cents, 'amount', round(a.cents / 100.0, 2), 'currency', 'USD'),
    'commission', jsonb_build_object(
      'pct', (r->>'partner_commission_pct')::numeric,
      'cents', round(a.cents * coalesce((r->>'partner_commission_pct')::numeric, 0) / 100),
      'amount', round(round(a.cents * coalesce((r->>'partner_commission_pct')::numeric, 0) / 100) / 100.0, 2),
      'currency', 'USD'),
    'itemId', coalesce(r->>'vehicle_id', r->>'plan_id'),
    'startDate', r->>'start_date',
    'endDate', r->>'end_date',
    'createdAt', r->>'created_at')
  from (select case p_table
          when 'rental_bookings' then greatest(0, coalesce((r->>'total_cents')::int, 0) - coalesce((r->>'offer_discount_cents')::int, 0))
          else coalesce((r->>'price_cents')::int, 0) end as cents) a
$$;
revoke all on function public.api_partner_sale(text, jsonb) from public, anon, authenticated;

-- created / paid / cancelled, for orders a partner brought.
create or replace function public.queue_api_partner_event()
returns trigger
language plpgsql security definer set search_path to 'public'
as $function$
declare
  kind text := case tg_table_name when 'rental_bookings' then 'booking' else 'subscription' end;
  sale jsonb;
  types text[] := '{}';
  t text;
begin
  if new.partner_id is null then return new; end if;
  if tg_op = 'INSERT' then
    types := types || (kind || '.created');
    if new.payment_status = 'paid' then types := types || (kind || '.paid'); end if;
  else
    if new.payment_status = 'paid' and old.payment_status is distinct from 'paid' then types := types || (kind || '.paid'); end if;
    if new.status = 'cancelled' and old.status is distinct from 'cancelled' then types := types || (kind || '.cancelled'); end if;
  end if;
  if cardinality(types) = 0 then return new; end if;
  sale := public.api_partner_sale(tg_table_name, to_jsonb(new));
  foreach t in array types loop
    insert into public.api_partner_events (partner_id, type, payload) values (new.partner_id, t, sale);
  end loop;
  return new;
exception when others then
  return new;  -- a webhook never blocks an order
end $function$;
revoke all on function public.queue_api_partner_event() from public, anon, authenticated;

drop trigger if exists queue_api_partner_event on public.provider_subscriptions;
create trigger queue_api_partner_event after insert or update of status, payment_status
  on public.provider_subscriptions for each row execute function public.queue_api_partner_event();
drop trigger if exists queue_api_partner_event on public.rental_bookings;
create trigger queue_api_partner_event after insert or update of status, payment_status
  on public.rental_bookings for each row execute function public.queue_api_partner_event();

-- ── Rate limits ─────────────────────────────────────────────────────────────
-- One hit on a bucket ("ip:1.2.3.4", "partner:<id>"): is it within the limit
-- for this window, how many are left, and when the window ends (unix seconds).
create or replace function public.api_rate_hit(p_bucket text, p_limit int, p_window int default 60)
returns jsonb
language plpgsql security definer set search_path to 'public'
as $function$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window) * p_window);
  n int;
begin
  insert into public.api_rate_hits as h (bucket, window_start, hits) values (left(p_bucket, 200), w, 1)
  on conflict (bucket, window_start) do update set hits = h.hits + 1
  returning hits into n;
  if random() < 0.002 then
    delete from public.api_rate_hits where window_start < now() - interval '1 hour';
  end if;
  return jsonb_build_object('allowed', n <= p_limit, 'remaining', greatest(p_limit - n, 0),
    'reset', extract(epoch from w)::bigint + p_window);
end $function$;
revoke all on function public.api_rate_hit(text, int, int) from public, anon, authenticated;
grant execute on function public.api_rate_hit(text, int, int) to service_role;

-- ── The clock: partner webhooks every minute ────────────────────────────────
do $$
begin
  if not exists (select 1 from vault.secrets where name = 'partner_webhooks_key') then
    perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'partner_webhooks_key',
      'x-cron-key for POST /api/cron/partner-webhooks');
  end if;
end $$;

select cron.unschedule('partner-webhooks') where exists (select 1 from cron.job where jobname = 'partner-webhooks');
select cron.schedule(
  'partner-webhooks',
  '* * * * *',
  $job$
    -- Only when something is due: no call at all on a quiet minute.
    select net.http_post(
      url := 'https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api/cron/partner-webhooks',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'partner_webhooks_key')
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 55000
    )
    where exists (select 1 from public.api_partner_events
                   where delivered_at is null and failed_at is null and next_attempt_at <= now());
  $job$
);
