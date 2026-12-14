-- Master Setter database. Paste all of this into Supabase: SQL Editor -> New query -> Run.
-- Safe to run again: everything is "create if missing" / "replace".
--
-- Everyone's cards live in the same tables, one row per card, tagged with its owner.
-- Row Level Security makes each person see and change only their own rows; prices are
-- shared (one lookup per card for everybody) and only the daily price job can write them.

-- ------------------------------------------------------------------ profiles (usernames)

create table if not exists public.profiles (
  user_id uuid primary key references auth.users on delete cascade,
  username text not null unique check (username ~ '^[A-Za-z0-9_.-]{3,24}$'),
  created_at timestamptz not null default now()
);

-- A profile is made with the account, from the username given at sign-up.
create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (user_id, username)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'username', 'user-' || substr(new.id::text, 1, 8)));
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute procedure public.handle_new_user();

-- The sign-up form asks this before creating the account. Answers yes/no only.
create or replace function public.username_available(name text) returns boolean
language sql security definer set search_path = '' stable as $$
  select not exists (select 1 from public.profiles where lower(username) = lower(name));
$$;

-- ------------------------------------------------------------------ each person's data

create table if not exists public.items (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.collections (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  id text not null,
  data jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

-- One value snapshot per person per day, for the charts. Written by the daily job.
create table if not exists public.snapshots (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  date date not null,
  data jsonb not null,
  primary key (user_id, date)
);

-- ------------------------------------------------------------------ shared

-- Latest price of every card anyone owns, keyed like "tcgdex:sv10.5b-001".
create table if not exists public.prices (
  card_key text primary key,
  data jsonb not null,
  updated_at timestamptz not null default now()
);

-- Small shared facts, e.g. when prices were last updated.
create table if not exists public.meta (
  key text primary key,
  data jsonb not null
);

-- ------------------------------------------------------------------ who may do what

alter table public.profiles enable row level security;
alter table public.items enable row level security;
alter table public.collections enable row level security;
alter table public.snapshots enable row level security;
alter table public.prices enable row level security;
alter table public.meta enable row level security;

drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own items" on public.items;
create policy "own items" on public.items for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own collections" on public.collections;
create policy "own collections" on public.collections for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "own snapshots" on public.snapshots;
create policy "own snapshots" on public.snapshots for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "read prices" on public.prices;
create policy "read prices" on public.prices for select to authenticated using (true);

drop policy if exists "read meta" on public.meta;
create policy "read meta" on public.meta for select to authenticated using (true);

revoke all on public.profiles, public.items, public.collections, public.snapshots, public.prices, public.meta from anon;
grant select, insert, update, delete on public.profiles, public.items, public.collections, public.snapshots to authenticated;
grant select on public.prices, public.meta to authenticated;
-- The daily price job signs in with the secret key (role service_role). It skips the rules
-- above, but newer Supabase projects still need it granted the tables explicitly.
grant select, insert, update, delete on public.profiles, public.items, public.collections, public.snapshots, public.prices, public.meta to service_role;
revoke all on function public.username_available(text) from public;
grant execute on function public.username_available(text) to anon, authenticated;

-- ------------------------------------------------------------------ photos

-- Private bucket; each person's photos sit in a folder named after their user id.
insert into storage.buckets (id, name, public) values ('photos', 'photos', false)
  on conflict (id) do nothing;

drop policy if exists "own photos read" on storage.objects;
create policy "own photos read" on storage.objects for select to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "own photos add" on storage.objects;
create policy "own photos add" on storage.objects for insert to authenticated
  with check (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "own photos change" on storage.objects;
create policy "own photos change" on storage.objects for update to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "own photos remove" on storage.objects;
create policy "own photos remove" on storage.objects for delete to authenticated
  using (bucket_id = 'photos' and (storage.foldername(name))[1] = (select auth.uid())::text);
