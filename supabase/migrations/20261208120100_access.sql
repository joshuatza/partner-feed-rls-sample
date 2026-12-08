-- Access rules. Two layers, both deny by default:
--   1. Grants: the Data API roles get only the privileges listed here.
--   2. RLS: enabled on every table; a table without a policy returns nothing to clients.
-- Ingestion connects as the table owner over a direct Postgres connection and is not
-- subject to either layer.

alter table public.partners enable row level security;
alter table public.products enable row level security;
alter table public.feed_runs enable row level security;
alter table public.feed_rejects enable row level security;
alter table public.saved_items enable row level security;

-- Start from nothing, whatever the project's default privileges are.
revoke all on all tables in schema public from anon, authenticated;

grant select on public.products to authenticated;
grant select, insert, delete on public.saved_items to authenticated;
grant select on public.saved_items_with_product to authenticated;
-- partners, feed_runs, feed_rejects, partner_freshness: no grants, no policies.

-- (select auth.uid()) rather than auth.uid(): evaluated once per statement, not once per row.

create policy "authenticated users read active products"
  on public.products for select
  to authenticated
  using (is_active);

create policy "owner reads own saved items"
  on public.saved_items for select
  to authenticated
  using ((select auth.uid()) = user_id);

create policy "owner saves items for themselves only"
  on public.saved_items for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

create policy "owner removes own saved items"
  on public.saved_items for delete
  to authenticated
  using ((select auth.uid()) = user_id);
