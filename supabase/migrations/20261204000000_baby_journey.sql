-- supabase/migrations/20261204000000_baby_journey.sql
-- NOT applied by bots. Yun applies after TA + Security OK. Safe to run twice (idempotent), single transaction.
begin;

-- 1. Tables
create table if not exists public.child_profiles (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  nickname text not null,
  status text not null check (status in ('expecting', 'born')),
  due_date date,
  birth_date date,
  gender text not null default 'unspecified' check (gender in ('male', 'female', 'unspecified')),
  birth_weight_g integer check (birth_weight_g is null or (birth_weight_g between 300 and 8000)),
  birth_height_cm numeric(4,1) check (birth_height_cm is null or (birth_height_cm between 20 and 80)),
  consent_nd13_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  constraint child_profiles_nickname_len check (char_length(btrim(nickname)) between 1 and 40),
  constraint child_profiles_due_date_range check (
    due_date is null or (due_date >= date '2020-01-01' and due_date <= date '2100-12-31')
  ),
  constraint child_profiles_birth_date_range check (
    birth_date is null or (birth_date >= date '2020-01-01' and birth_date <= date '2100-12-31')
  ),
  constraint child_profiles_status_dates check (
    (status <> 'born' or birth_date is not null)
    and (status <> 'expecting' or due_date is not null)
  )
);

create table if not exists public.child_members (
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'co_parent')),
  member_label text not null default 'Phụ huynh',
  joined_at timestamptz not null default now(),
  primary key (child_id, user_id),
  constraint child_members_label_len check (char_length(btrim(member_label)) between 1 and 40)
);

create table if not exists public.child_invites (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  token_hash text not null unique,
  created_by uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  used_by uuid references auth.users(id) on delete set null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.child_growth_logs (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  measured_at date not null,
  weight_kg numeric(5,2) check (weight_kg is null or (weight_kg between 0.30 and 30.00)),
  height_cm numeric(5,1) check (height_cm is null or (height_cm between 20.0 and 120.0)),
  head_circumference_cm numeric(4,1) check (head_circumference_cm is null or (head_circumference_cm between 20.0 and 65.0)),
  note text check (note is null or char_length(note) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  constraint child_growth_logs_at_least_one check (
    weight_kg is not null or height_cm is not null or head_circumference_cm is not null
  )
);

create table if not exists public.child_vaccines (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  vaccine_code text not null check (char_length(btrim(vaccine_code)) between 1 and 64),
  custom_name text check (custom_name is null or char_length(btrim(custom_name)) between 1 and 80),
  category text not null check (category in ('tcmr', 'service', 'custom')),
  dose_no integer not null default 1 check (dose_no between 1 and 10),
  status text not null check (status in ('scheduled', 'done', 'skipped')),
  scheduled_date date,
  done_at date,
  location text check (location is null or char_length(location) <= 120),
  note text check (note is null or char_length(note) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table if not exists public.child_milestones (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  age_band text not null default '0-12m' check (age_band in ('0-12m', '1-3y', '3-6y', '6-12y', '12-18y')),
  milestone_key text not null check (char_length(btrim(milestone_key)) between 1 and 80),
  status text not null check (status in ('pending', 'achieved', 'concern')),
  achieved_at date,
  note text check (note is null or char_length(note) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  unique (child_id, milestone_key)
);

create table if not exists public.child_food_logs (
  id uuid primary key default gen_random_uuid(),
  child_id uuid not null references public.child_profiles(id) on delete cascade,
  food_key text check (food_key is null or char_length(btrim(food_key)) between 1 and 64),
  food_name text not null check (char_length(btrim(food_name)) between 1 and 80),
  first_tried_at date not null,
  reaction text not null check (reaction in ('ok', 'mild', 'allergy')),
  preference text not null default 'neutral' check (preference in ('love', 'neutral', 'reject')),
  note text check (note is null or char_length(note) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

-- Indexes
create index if not exists idx_child_members_user_id on public.child_members(user_id);
create index if not exists idx_child_invites_child_id on public.child_invites(child_id);
create index if not exists idx_child_growth_logs_child_date on public.child_growth_logs(child_id, measured_at desc);
create index if not exists idx_child_vaccines_child_id on public.child_vaccines(child_id);
create index if not exists idx_child_milestones_child_id on public.child_milestones(child_id);
create index if not exists idx_child_food_logs_child_date on public.child_food_logs(child_id, first_tried_at desc);

-- 2. Security-definer helpers (no RLS recursion; wrapped (select auth.uid()))
create or replace function public.is_child_member(p_child_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.child_members m
    where m.child_id = p_child_id
      and m.user_id = (select auth.uid())
  );
$$;

create or replace function public.is_child_owner(p_child_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.child_members m
    where m.child_id = p_child_id
      and m.user_id = (select auth.uid())
      and m.role = 'owner'
  );
$$;

create or replace function public.resolve_member_label(p_user_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_raw text;
  v_email text;
begin
  select
    coalesce(
      nullif(btrim(u.raw_user_meta_data->>'full_name'), ''),
      nullif(btrim(u.raw_user_meta_data->>'name'), ''),
      nullif(btrim(u.raw_user_meta_data->>'display_name'), '')
    ),
    u.email
  into v_raw, v_email
  from auth.users u
  where u.id = p_user_id;

  if v_raw is not null then
    return left(v_raw, 40);
  end if;

  if v_email is not null and position('@' in v_email) > 1 then
    return left(split_part(v_email, '@', 1), 32);
  end if;

  return 'Phụ huynh';
end;
$$;

revoke all on function public.is_child_member(uuid) from public, anon, authenticated;
grant execute on function public.is_child_member(uuid) to authenticated;

revoke all on function public.is_child_owner(uuid) from public, anon, authenticated;
grant execute on function public.is_child_owner(uuid) to authenticated;

revoke all on function public.resolve_member_label(uuid) from public, anon, authenticated;

-- 3. Trigger functions (never directly executable by clients)
create or replace function public.child_profiles_after_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.child_members (child_id, user_id, role, member_label)
  values (new.id, new.owner_id, 'owner', public.resolve_member_label(new.owner_id))
  on conflict (child_id, user_id) do nothing;
  return new;
end;
$$;

create or replace function public.baby_records_touch()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.updated_by := coalesce((select auth.uid()), new.updated_by);

  if tg_table_name = 'child_profiles' and tg_op = 'UPDATE' then
    if new.owner_id <> old.owner_id then
      raise exception 'child_profiles: owner_id change not allowed' using errcode = '23514';
    end if;
    if new.consent_nd13_at <> old.consent_nd13_at then
      raise exception 'child_profiles: consent_nd13_at change not allowed' using errcode = '23514';
    end if;
  elsif tg_table_name <> 'child_profiles' and tg_op = 'UPDATE' then
    if new.child_id <> old.child_id then
      raise exception 'baby_records: child_id change not allowed' using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.child_profiles_after_insert() from public, anon, authenticated;
revoke all on function public.baby_records_touch() from public, anon, authenticated;

drop trigger if exists child_profiles_after_insert on public.child_profiles;
create trigger child_profiles_after_insert
  after insert on public.child_profiles
  for each row execute function public.child_profiles_after_insert();

drop trigger if exists child_profiles_touch on public.child_profiles;
create trigger child_profiles_touch
  before insert or update on public.child_profiles
  for each row execute function public.baby_records_touch();

drop trigger if exists child_growth_logs_touch on public.child_growth_logs;
create trigger child_growth_logs_touch
  before insert or update on public.child_growth_logs
  for each row execute function public.baby_records_touch();

drop trigger if exists child_vaccines_touch on public.child_vaccines;
create trigger child_vaccines_touch
  before insert or update on public.child_vaccines
  for each row execute function public.baby_records_touch();

drop trigger if exists child_milestones_touch on public.child_milestones;
create trigger child_milestones_touch
  before insert or update on public.child_milestones
  for each row execute function public.baby_records_touch();

drop trigger if exists child_food_logs_touch on public.child_food_logs;
create trigger child_food_logs_touch
  before insert or update on public.child_food_logs
  for each row execute function public.baby_records_touch();

-- 4. Atomic Co-parent invite redeem RPC
create or replace function public.redeem_child_invite(p_token_hash text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid;
  v_invite record;
  v_co_parent_count integer;
begin
  v_uid := (select auth.uid());
  if v_uid is null then
    raise exception 'unauthorized' using errcode = '42501';
  end if;

  if p_token_hash is null or char_length(p_token_hash) <> 64 then
    raise exception 'invite_invalid_or_expired' using errcode = 'P0002';
  end if;

  select i.id, i.child_id, i.expires_at, i.revoked_at, i.used_at
  into v_invite
  from public.child_invites i
  where i.token_hash = p_token_hash
  for update;

  if not found
    or v_invite.revoked_at is not null
    or v_invite.used_at is not null
    or v_invite.expires_at <= now() then
    raise exception 'invite_invalid_or_expired' using errcode = 'P0002';
  end if;

  -- Lock parent child_profiles row to serialize concurrent redeems & prevent >3 co-parents
  perform 1 from public.child_profiles p where p.id = v_invite.child_id for update;

  if exists (
    select 1 from public.child_members m
    where m.child_id = v_invite.child_id and m.user_id = v_uid
  ) then
    raise exception 'invite_invalid_or_expired' using errcode = 'P0002';
  end if;

  select count(*)
  into v_co_parent_count
  from public.child_members m
  where m.child_id = v_invite.child_id and m.role = 'co_parent';

  if v_co_parent_count >= 3 then
    raise exception 'invite_invalid_or_expired' using errcode = 'P0002';
  end if;

  insert into public.child_members (child_id, user_id, role, member_label)
  values (v_invite.child_id, v_uid, 'co_parent', public.resolve_member_label(v_uid));

  update public.child_invites
  set used_by = v_uid, used_at = now()
  where id = v_invite.id;

  return v_invite.child_id;
end;
$$;

revoke all on function public.redeem_child_invite(text) from public, anon, authenticated;
grant execute on function public.redeem_child_invite(text) to authenticated;

-- 5. RLS & Least-Privilege Grants
alter table public.child_profiles enable row level security;
alter table public.child_members enable row level security;
alter table public.child_invites enable row level security;
alter table public.child_growth_logs enable row level security;
alter table public.child_vaccines enable row level security;
alter table public.child_milestones enable row level security;
alter table public.child_food_logs enable row level security;

revoke all on table public.child_profiles from public, anon, authenticated;
revoke all on table public.child_members from public, anon, authenticated;
revoke all on table public.child_invites from public, anon, authenticated;
revoke all on table public.child_growth_logs from public, anon, authenticated;
revoke all on table public.child_vaccines from public, anon, authenticated;
revoke all on table public.child_milestones from public, anon, authenticated;
revoke all on table public.child_food_logs from public, anon, authenticated;

grant select, insert, update, delete on table public.child_profiles to authenticated;
grant select, delete on table public.child_members to authenticated;
grant select, insert, delete on table public.child_invites to authenticated;
grant update (revoked_at) on table public.child_invites to authenticated;
grant select, insert, update, delete on table public.child_growth_logs to authenticated;
grant select, insert, update, delete on table public.child_vaccines to authenticated;
grant select, insert, update, delete on table public.child_milestones to authenticated;
grant select, insert, update, delete on table public.child_food_logs to authenticated;

-- Policies: child_profiles
drop policy if exists child_profiles_select_member on public.child_profiles;
drop policy if exists child_profiles_insert_owner on public.child_profiles;
drop policy if exists child_profiles_update_member on public.child_profiles;
drop policy if exists child_profiles_delete_owner on public.child_profiles;
create policy child_profiles_select_member on public.child_profiles for select to authenticated using (owner_id = (select auth.uid()) or public.is_child_member(id));
create policy child_profiles_insert_owner on public.child_profiles for insert to authenticated with check ((select auth.uid()) = owner_id);
create policy child_profiles_update_member on public.child_profiles for update to authenticated using (public.is_child_member(id)) with check (public.is_child_member(id));
create policy child_profiles_delete_owner on public.child_profiles for delete to authenticated using (public.is_child_owner(id));

-- Policies: child_members (NO INSERT/UPDATE grants; DELETE constrained to co_parent only)
drop policy if exists child_members_select_member on public.child_members;
drop policy if exists child_members_delete_coparent on public.child_members;
create policy child_members_select_member on public.child_members for select to authenticated using (public.is_child_member(child_id));
create policy child_members_delete_coparent on public.child_members for delete to authenticated using (
  role = 'co_parent' and (
    public.is_child_owner(child_id) or user_id = (select auth.uid())
  )
);

-- Policies: child_invites (owner-only)
drop policy if exists child_invites_owner_select on public.child_invites;
drop policy if exists child_invites_owner_insert on public.child_invites;
drop policy if exists child_invites_owner_update on public.child_invites;
drop policy if exists child_invites_owner_delete on public.child_invites;
create policy child_invites_owner_select on public.child_invites for select to authenticated using (public.is_child_owner(child_id));
create policy child_invites_owner_insert on public.child_invites for insert to authenticated with check (public.is_child_owner(child_id) and created_by = (select auth.uid()));
create policy child_invites_owner_update on public.child_invites for update to authenticated using (public.is_child_owner(child_id)) with check (public.is_child_owner(child_id));
create policy child_invites_owner_delete on public.child_invites for delete to authenticated using (public.is_child_owner(child_id));

-- Policies: child_growth_logs
drop policy if exists child_growth_logs_member_all on public.child_growth_logs;
create policy child_growth_logs_member_all on public.child_growth_logs for all to authenticated using (public.is_child_member(child_id)) with check (public.is_child_member(child_id));

-- Policies: child_vaccines
drop policy if exists child_vaccines_member_all on public.child_vaccines;
create policy child_vaccines_member_all on public.child_vaccines for all to authenticated using (public.is_child_member(child_id)) with check (public.is_child_member(child_id));

-- Policies: child_milestones
drop policy if exists child_milestones_member_all on public.child_milestones;
create policy child_milestones_member_all on public.child_milestones for all to authenticated using (public.is_child_member(child_id)) with check (public.is_child_member(child_id));

-- Policies: child_food_logs
drop policy if exists child_food_logs_member_all on public.child_food_logs;
create policy child_food_logs_member_all on public.child_food_logs for all to authenticated using (public.is_child_member(child_id)) with check (public.is_child_member(child_id));

commit;

-- Read-only verification after apply (run separately):
-- select table_name, grantee, privilege_type from information_schema.role_table_grants where table_schema='public' and table_name like 'child_%' order by 1,2,3;
--   expect child_members has ONLY DELETE, SELECT for authenticated; no anon/public rows anywhere.
-- select relname, relrowsecurity from pg_class where relnamespace='public'::regnamespace and relname like 'child_%' order by 1;
--   expect relrowsecurity = true for all 7 tables.
-- select proname, prosecdef, proconfig from pg_proc where pronamespace='public'::regnamespace and proname in ('is_child_member','is_child_owner','resolve_member_label','child_profiles_after_insert','baby_records_touch','redeem_child_invite') order by 1;
--   expect search_path= on all 6 functions.
