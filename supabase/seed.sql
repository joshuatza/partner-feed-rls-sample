-- The three invented fixture partners. Each has an adapter in src/adapters.ts and a feed in fixtures/.
insert into public.partners (slug, name, expected_interval) values
  ('alpha-outdoor', 'Alpha Outdoor', interval '1 day'),
  ('beta-home', 'Beta Home', interval '6 hours'),
  ('gamma-books', 'Gamma Books', interval '7 days')
on conflict (slug) do nothing;
