begin;

create table if not exists public.cutting_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('viewer', 'editor'))
);

create table if not exists public.cutting_parts (
  id text primary key,
  source_row integer not null,
  model text,
  assembly text,
  part_no text not null,
  name text,
  category text,
  material text,
  thickness numeric,
  thumbnail text
);

create table if not exists public.cutting_events (
  id text primary key,
  part_id text not null references public.cutting_parts(id),
  status text not null check (status in ('completed', 'pending')),
  work_date date,
  original_plates numeric check (original_plates >= 0),
  quantity numeric check (quantity >= 0),
  program text,
  needs_review boolean not null default false
);

create table if not exists public.cutting_adjustments (
  event_id text primary key references public.cutting_events(id),
  plates numeric check (plates >= 0 and plates <= 1000000 and scale(plates) <= 2),
  revision integer not null check (revision > 0),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id) on delete set null
);

alter table public.cutting_members enable row level security;
alter table public.cutting_parts enable row level security;
alter table public.cutting_events enable row level security;
alter table public.cutting_adjustments enable row level security;

revoke all on public.cutting_members, public.cutting_parts, public.cutting_events,
  public.cutting_adjustments from anon, authenticated;
grant select on public.cutting_members, public.cutting_parts, public.cutting_events,
  public.cutting_adjustments to authenticated;

drop policy if exists cutting_read_own_membership on public.cutting_members;
create policy cutting_read_own_membership on public.cutting_members for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists cutting_member_parts on public.cutting_parts;
create policy cutting_member_parts on public.cutting_parts for select to authenticated
  using (exists (select 1 from public.cutting_members where user_id = (select auth.uid())));

drop policy if exists cutting_member_events on public.cutting_events;
create policy cutting_member_events on public.cutting_events for select to authenticated
  using (exists (select 1 from public.cutting_members where user_id = (select auth.uid())));

drop policy if exists cutting_member_adjustments on public.cutting_adjustments;
create policy cutting_member_adjustments on public.cutting_adjustments for select to authenticated
  using (exists (select 1 from public.cutting_members where user_id = (select auth.uid())));

create or replace function public.cutting_save_plates(
  target_event text, new_plates numeric, expected_revision integer
) returns public.cutting_adjustments
language plpgsql security definer set search_path = ''
as $$
declare
  result public.cutting_adjustments;
  actor uuid := auth.uid();
begin
  if not exists (select 1 from public.cutting_members where user_id = actor and role = 'editor') then
    raise exception using errcode = '42501', message = 'Editor access required';
  end if;
  if new_plates is not null and (new_plates < 0 or new_plates > 1000000 or scale(new_plates) > 2) then
    raise exception using errcode = '22023', message = 'Invalid plate quantity';
  end if;
  if not exists (select 1 from public.cutting_events where id = target_event and not needs_review) then
    raise exception using errcode = '22023', message = 'Event cannot be adjusted';
  end if;
  if expected_revision = 0 then
    insert into public.cutting_adjustments (event_id, plates, revision, updated_by)
      values (target_event, new_plates, 1, actor)
      on conflict (event_id) do nothing returning * into result;
  else
    update public.cutting_adjustments
      set plates = new_plates, revision = revision + 1, updated_at = now(), updated_by = actor
      where event_id = target_event and revision = expected_revision returning * into result;
  end if;
  if result.event_id is null then
    raise exception using errcode = 'PT409', message = 'Plate count was updated by another user';
  end if;
  return result;
end;
$$;

revoke all on function public.cutting_save_plates(text, numeric, integer) from public, anon, authenticated;
grant execute on function public.cutting_save_plates(text, numeric, integer) to authenticated;

commit;
