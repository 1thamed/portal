-- Sorvane Team Chat: database setup
-- Paste this whole file into Supabase > SQL Editor > New query, then click Run.

-- Display names for each team member
create table if not exists public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null check (char_length(display_name) between 1 and 40),
  created_at timestamptz not null default now()
);

-- Chat messages
create table if not exists public.messages (
  id bigint generated always as identity primary key,
  channel text not null check (channel in ('general', 'software', 'admin')),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now()
);

create index if not exists messages_channel_created_idx
  on public.messages (channel, created_at desc);

-- Row Level Security: only signed-in (invited) users can read or write
alter table public.profiles enable row level security;
alter table public.messages enable row level security;

drop policy if exists "members read profiles" on public.profiles;
create policy "members read profiles" on public.profiles
  for select to authenticated using (true);

drop policy if exists "members create own profile" on public.profiles;
create policy "members create own profile" on public.profiles
  for insert to authenticated with check (id = auth.uid());

drop policy if exists "members update own profile" on public.profiles;
create policy "members update own profile" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

drop policy if exists "members read messages" on public.messages;
create policy "members read messages" on public.messages
  for select to authenticated using (true);

drop policy if exists "members post as themselves" on public.messages;
create policy "members post as themselves" on public.messages
  for insert to authenticated with check (user_id = auth.uid());

drop policy if exists "members delete own messages" on public.messages;
create policy "members delete own messages" on public.messages
  for delete to authenticated using (user_id = auth.uid());

-- Live updates
do $$
begin
  alter publication supabase_realtime add table public.messages;
exception when duplicate_object then null;
end $$;
