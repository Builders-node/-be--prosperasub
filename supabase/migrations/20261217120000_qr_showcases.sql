-- QR showcases: our own QR codes with a hand-picked set of offers or
-- businesses, printed and put in hotel rooms (or anywhere else).
--
-- A guest scans the code in the room → /stay/<slug>?room=204 opens a small
-- storefront with only what the admin picked. The scan is logged (a visit),
-- with the room when the code carries one. When that guest then orders from
-- a business on the showcase within `attribution_days`, the order is stamped
-- with the showcase (and room) and carries the showcase's commission rate —
-- normally a bit LOWER than the business's usual one, because the platform
-- brought the customer through its own channel and wants businesses keen to
-- be on it.
--
--   commission_pct    the rate for orders the showcase brought. NULL = the
--                     business's usual rate (the order is only tagged). Never
--                     raises a rate: the order gets least(usual, showcase), and
--                     a business's own client (0%) stays at 0.
--   attribution_days  how long after a scan an order still counts (a stay).
--
-- Items are either a plan (provider_plans) or a whole business (providers).
-- Attribution is by business: an order with any business that is on the
-- showcase, directly or through one of its plans, counts.
--
-- Same shape as promotions (20261114120000): the browser only reports a scan,
-- with a per-browser session id that is handed to the account on sign-in; the
-- commission trigger decides. Every table here is service-role only — the
-- storefront reads through the Edge API (routes/showcases.ts).
--
-- Additive: three tables, two nullable columns on the four order tables, and a
-- new body for stamp_order_commission that keeps the promotions logic as is.

create table if not exists public.qr_showcases (
  id uuid primary key default gen_random_uuid(),
  slug text not null,
  title text not null check (char_length(title) between 1 and 80),
  -- Small line above the title on the page and on the printed card ("Casa Duna").
  place_label text check (place_label is null or char_length(place_label) <= 120),
  welcome text check (welcome is null or char_length(welcome) <= 600),
  cover_url text,
  commission_pct numeric(5,2) check (commission_pct is null or (commission_pct >= 0 and commission_pct <= 50)),
  attribution_days int not null default 14 check (attribution_days between 1 and 90),
  is_active boolean not null default true,
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint qr_showcases_slug_format check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and char_length(slug) <= 60)
);
create unique index if not exists qr_showcases_slug_key on public.qr_showcases (slug);

create table if not exists public.qr_showcase_items (
  id uuid primary key default gen_random_uuid(),
  showcase_id uuid not null references public.qr_showcases(id) on delete cascade,
  plan_id uuid references public.provider_plans(id) on delete cascade,
  provider_id uuid references public.providers(id) on delete cascade,
  sort_order int not null default 0,
  check ((plan_id is null) <> (provider_id is null))
);
create unique index if not exists qr_showcase_items_plan_key on public.qr_showcase_items (showcase_id, plan_id) where plan_id is not null;
create unique index if not exists qr_showcase_items_provider_key on public.qr_showcase_items (showcase_id, provider_id) where provider_id is not null;
create index if not exists qr_showcase_items_order_idx on public.qr_showcase_items (showcase_id, sort_order);

create table if not exists public.qr_showcase_visits (
  id bigint generated always as identity primary key,
  showcase_id uuid not null references public.qr_showcases(id) on delete cascade,
  session_id text,
  user_id text,
  room text check (room is null or char_length(room) <= 24),
  created_at timestamptz not null default now()
);
create index if not exists qr_showcase_visits_attr_idx on public.qr_showcase_visits (user_id, created_at desc) where user_id is not null;
create index if not exists qr_showcase_visits_session_idx on public.qr_showcase_visits (session_id) where user_id is null;
create index if not exists qr_showcase_visits_stats_idx on public.qr_showcase_visits (showcase_id, created_at);

alter table public.qr_showcases enable row level security;
alter table public.qr_showcase_items enable row level security;
alter table public.qr_showcase_visits enable row level security;
revoke all on public.qr_showcases, public.qr_showcase_items, public.qr_showcase_visits from anon, authenticated;
-- No policies on purpose: service role only. The rate decides money.

comment on table public.qr_showcases is
  'Printed QR storefronts (hotel rooms…): a hand-picked set of offers/businesses at /stay/<slug>. Orders they bring carry commission_pct (lower than usual). Service-role only (Edge routes/showcases.ts).';
comment on table public.qr_showcase_items is 'What a QR showcase shows, in order: a plan or a whole business.';
comment on table public.qr_showcase_visits is 'Scans of a QR showcase (room from ?room=). Service-role only; the commission trigger reads them.';

-- Which showcase (and room) brought an order — stamped by the trigger only.
alter table public.provider_subscriptions add column if not exists showcase_id uuid;
alter table public.food_subscriptions     add column if not exists showcase_id uuid;
alter table public.cleaning_subscriptions add column if not exists showcase_id uuid;
alter table public.rental_bookings        add column if not exists showcase_id uuid;
alter table public.provider_subscriptions add column if not exists showcase_room text;
alter table public.food_subscriptions     add column if not exists showcase_room text;
alter table public.cleaning_subscriptions add column if not exists showcase_room text;
alter table public.rental_bookings        add column if not exists showcase_room text;
comment on column public.provider_subscriptions.showcase_id is
  'QR showcase (qr_showcases) whose scan brought this order, stamped at creation by stamp_order_commission; showcase_room is the room on the code.';

create index if not exists provider_subscriptions_showcase_idx on public.provider_subscriptions (showcase_id) where showcase_id is not null;
create index if not exists food_subscriptions_showcase_idx     on public.food_subscriptions (showcase_id) where showcase_id is not null;
create index if not exists cleaning_subscriptions_showcase_idx on public.cleaning_subscriptions (showcase_id) where showcase_id is not null;
create index if not exists rental_bookings_showcase_idx        on public.rental_bookings (showcase_id) where showcase_id is not null;

-- The latest scan by this buyer of a showcase that has this business on it,
-- still inside that showcase's window.
create or replace function public.order_showcase(p_provider uuid, p_user text)
returns table (showcase_id uuid, room text, pct numeric)
language sql stable security definer set search_path to 'public'
as $$
  select s.id, v.room, s.commission_pct
    from public.qr_showcase_visits v
    join public.qr_showcases s on s.id = v.showcase_id
   where p_provider is not null and p_user is not null
     and v.user_id = p_user
     and v.created_at > now() - make_interval(days => s.attribution_days)
     and exists (
       select 1 from public.qr_showcase_items i
         left join public.provider_plans pp on pp.id = i.plan_id
        where i.showcase_id = s.id
          and (i.provider_id = p_provider or pp.provider_id = p_provider))
   order by v.created_at desc
   limit 1
$$;
revoke execute on function public.order_showcase(uuid, text) from public, anon, authenticated;

-- Same as 20261114120000 (promotions), with the showcase looked at first: a
-- guest who scanned the room's code was brought by the showcase, not an ad,
-- so a showcase order is not also charged the boost extra.
create or replace function public.stamp_order_commission()
returns trigger
language plpgsql security definer set search_path to 'public'
as $function$
declare
  j jsonb := to_jsonb(new);
  prov uuid;
  promo record;
  sc record;
begin
  prov := public.order_universal_provider(tg_table_name, j);
  new.commission_pct := public.order_commission_pct(prov, j->>'user_id');

  begin
    select * into sc from public.order_showcase(prov, j->>'user_id');
    if sc.showcase_id is not null then
      new.showcase_id := sc.showcase_id;
      new.showcase_room := sc.room;
      -- Lower only, never higher; the business's own client stays at 0.
      if sc.pct is not null and coalesce(new.commission_pct, 1) > 0 then
        new.commission_pct := least(coalesce(new.commission_pct,
          (select commission_pct from public.providers where id = prov), 10), sc.pct);
      end if;
      return new;
    end if;
  exception when others then null;  -- attribution never blocks an order
  end;

  begin
    select * into promo from public.order_promotion(prov, j->>'user_id');
    if promo.promotion_id is not null then
      new.promotion_id := promo.promotion_id;
      -- The business's own client pays 0% — an ad did not bring them.
      if coalesce(new.commission_pct, 1) > 0 and promo.extra_pct > 0 then
        new.commission_pct := coalesce(new.commission_pct,
          (select commission_pct from public.providers where id = prov), 10) + promo.extra_pct;
      end if;
    end if;
  exception when others then null;  -- attribution never blocks an order
  end;
  return new;
exception when others then
  -- Never block an order over bookkeeping: NULL reads as the provider's rate.
  new.commission_pct := null;
  return new;
end $function$;
revoke all on function public.stamp_order_commission() from public, anon, authenticated;

-- Default rate offered when an admin makes a new showcase (editable per showcase).
insert into public.global_settings (id, key, value)
select gen_random_uuid()::text, 'showcase_default_commission_pct', '7'::jsonb
where not exists (select 1 from public.global_settings where key = 'showcase_default_commission_pct');
