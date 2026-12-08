-- Tables, views and indexes. Access rules (grants, RLS, policies) are in the next migration.

create table public.partners (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]+$'),
  name text not null,
  -- How often this partner is expected to deliver a feed; drives partner_freshness.is_stale.
  expected_interval interval not null check (expected_interval > interval '0'),
  created_at timestamptz not null default now()
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  partner_id uuid not null references public.partners (id) on delete cascade,
  partner_sku text not null check (partner_sku <> ''),
  title text not null check (title <> ''),
  price_minor integer not null check (price_minor >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  url text not null check (url like 'https://%'),
  image_url text check (image_url like 'https://%'),
  is_active boolean not null default true,
  -- sha256 of the normalised content; lets the upsert skip rows that did not change.
  content_hash text not null,
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- The unique index is the upsert conflict target, and its leading column serves every
  -- per-partner statement in a run (load, deactivate) and the cascade from partners.
  unique (partner_id, partner_sku)
);

create table public.feed_runs (
  id bigint generated always as identity primary key,
  partner_id uuid not null references public.partners (id) on delete cascade,
  started_at timestamptz not null,
  finished_at timestamptz not null,
  status text not null check (status in ('succeeded', 'aborted', 'failed')),
  rows_read integer not null,
  rows_rejected integer not null,
  rows_duplicate integer not null,
  rows_inserted integer not null,
  rows_updated integer not null,
  rows_unchanged integer not null,
  rows_deactivated integer not null,
  error text,
  check ((status = 'succeeded') = (error is null))
);

-- partner_freshness asks "latest succeeded run per partner"; this index answers it without
-- reading the run history, and its leading column covers the cascade from partners.
create index feed_runs_partner_status_finished_idx
  on public.feed_runs (partner_id, status, finished_at desc);

create table public.feed_rejects (
  id bigint generated always as identity primary key,
  run_id bigint not null references public.feed_runs (id) on delete cascade,
  line_number integer not null,
  reason text not null,
  -- text, not jsonb: a rejected row may be a line that is not valid JSON at all.
  raw_row text not null
);

-- "Show me the rejects of run N" and the cascade from feed_runs.
create index feed_rejects_run_idx on public.feed_rejects (run_id);

create table public.saved_items (
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  created_at timestamptz not null default now(),
  -- user_id leads the primary key, so the RLS filter (user_id = auth.uid()) is an index scan.
  primary key (user_id, product_id)
);

-- The primary key cannot serve lookups by product_id alone: the join from products and
-- the cascade when a product row is removed.
create index saved_items_product_idx on public.saved_items (product_id);

-- security_invoker: the view runs with the caller's privileges and RLS policies. Without it
-- the view would run as its owner and return every user's saved items.
-- A saved product that has gone inactive drops out, because the caller cannot read it.
create view public.saved_items_with_product
with (security_invoker = true) as
select
  s.user_id,
  s.product_id,
  s.created_at as saved_at,
  p.title,
  p.price_minor,
  p.currency,
  p.url,
  p.image_url
from public.saved_items s
join public.products p on p.id = s.product_id;

-- A partner that has never had a successful run counts as stale.
create view public.partner_freshness
with (security_invoker = true) as
select
  p.id as partner_id,
  p.slug,
  p.expected_interval,
  r.last_success_at,
  now() - r.last_success_at as age,
  coalesce(now() - r.last_success_at > p.expected_interval, true) as is_stale
from public.partners p
left join lateral (
  select max(fr.finished_at) as last_success_at
  from public.feed_runs fr
  where fr.partner_id = p.id and fr.status = 'succeeded'
) r on true;
