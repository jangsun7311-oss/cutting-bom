begin;

create schema if not exists cutting_private;
revoke all on schema cutting_private from public, anon, authenticated;

create table if not exists cutting_private.shared_access (
  singleton boolean primary key default true check (singleton),
  code_digest bytea not null check (octet_length(code_digest) = 32)
);
alter table cutting_private.shared_access enable row level security;
revoke all on cutting_private.shared_access from public, anon, authenticated;

create or replace function cutting_private.require_access(access_code text)
returns void language plpgsql stable set search_path = ''
as $$
begin
  if access_code is null or access_code !~ '^[0-9a-f]{32}$' or not exists (
    select 1 from cutting_private.shared_access
    where singleton and code_digest = pg_catalog.sha256(pg_catalog.convert_to(access_code, 'UTF8'))
  ) then
    raise exception using errcode = '42501', message = 'Invalid access code';
  end if;
end;
$$;
revoke all on function cutting_private.require_access(text) from public, anon, authenticated;

create or replace function public.cutting_read_shared(access_code text)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
begin
  perform cutting_private.require_access(access_code);
  return jsonb_build_object(
    'parts', coalesce((select jsonb_agg(to_jsonb(p) order by p.source_row) from (
      select id, source_row, model, assembly, part_no, name, category, material, thickness
      from public.cutting_parts
    ) p), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.id) from public.cutting_events e), '[]'::jsonb),
    'adjustments', coalesce((select jsonb_agg(to_jsonb(a) - 'updated_by') from public.cutting_adjustments a), '[]'::jsonb)
  );
end;
$$;

create or replace function public.cutting_read_shared_thumbnails(access_code text, part_ids text[])
returns table(id text, thumbnail text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform cutting_private.require_access(access_code);
  if coalesce(cardinality(part_ids), 0) > 30 then
    raise exception using errcode = '22023', message = 'Too many thumbnail IDs';
  end if;
  return query select p.id, p.thumbnail from public.cutting_parts p where p.id = any(part_ids);
end;
$$;

create or replace function public.cutting_save_shared_plates(
  access_code text, target_event text, new_plates numeric, expected_revision integer
) returns public.cutting_adjustments
language plpgsql security definer set search_path = ''
as $$
declare
  result public.cutting_adjustments;
begin
  perform cutting_private.require_access(access_code);
  if new_plates is not null and (new_plates < 0 or new_plates > 1000000 or scale(new_plates) > 2) then
    raise exception using errcode = '22023', message = 'Invalid plate quantity';
  end if;
  if not exists (select 1 from public.cutting_events where id = target_event and not needs_review) then
    raise exception using errcode = '22023', message = 'Event cannot be adjusted';
  end if;

  if expected_revision = 0 then
    insert into public.cutting_adjustments (event_id, plates, revision)
      values (target_event, new_plates, 1)
      on conflict (event_id) do nothing returning * into result;
  else
    update public.cutting_adjustments
      set plates = new_plates, revision = revision + 1, updated_at = now(), updated_by = null
      where event_id = target_event and revision = expected_revision returning * into result;
  end if;
  if result.event_id is null then
    raise exception using errcode = 'PT409', message = 'Plate count was updated by another user';
  end if;
  return result;
end;
$$;

revoke all on function public.cutting_read_shared(text) from public, anon, authenticated;
revoke all on function public.cutting_read_shared_thumbnails(text, text[]) from public, anon, authenticated;
revoke all on function public.cutting_save_shared_plates(text, text, numeric, integer) from public, anon, authenticated;
grant execute on function public.cutting_read_shared(text) to anon, authenticated;
grant execute on function public.cutting_read_shared_thumbnails(text, text[]) to anon, authenticated;
grant execute on function public.cutting_save_shared_plates(text, text, numeric, integer) to anon, authenticated;

commit;

