begin;

create or replace function public.cutting_read_public()
returns jsonb language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'parts', coalesce((select jsonb_agg(to_jsonb(p) order by p.source_row) from (
      select id, source_row, model, assembly, part_no, name, category, material, thickness
      from public.cutting_parts
    ) p), '[]'::jsonb),
    'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.id)
      from public.cutting_events e), '[]'::jsonb),
    'adjustments', coalesce((select jsonb_agg(jsonb_build_object(
      'event_id', a.event_id, 'plates', a.plates, 'revision', a.revision
    )) from public.cutting_adjustments a), '[]'::jsonb)
  );
$$;

create or replace function public.cutting_read_shared(access_code text)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
begin
  perform cutting_private.require_access(access_code);
  return public.cutting_read_public();
end;
$$;

create or replace function public.cutting_read_public_thumbnails(part_ids text[])
returns table(id text, thumbnail text)
language plpgsql stable security definer set search_path = ''
as $$
begin
  if coalesce(cardinality(part_ids), 0) > 30 then
    raise exception using errcode = '22023', message = 'Too many thumbnail IDs';
  end if;
  return query select p.id, p.thumbnail from public.cutting_parts p where p.id = any(part_ids);
end;
$$;

create or replace function public.cutting_save_public_plates(
  target_event text, new_plates numeric, expected_revision integer
) returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  result public.cutting_adjustments;
begin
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
    raise exception using errcode = 'PT409', message = 'Plate count was updated by another visitor';
  end if;
  return jsonb_build_object('event_id', result.event_id, 'plates', result.plates, 'revision', result.revision);
end;
$$;

revoke all on function public.cutting_read_public() from public, anon, authenticated;
revoke all on function public.cutting_read_public_thumbnails(text[]) from public, anon, authenticated;
revoke all on function public.cutting_save_public_plates(text, numeric, integer) from public, anon, authenticated;
grant execute on function public.cutting_read_public() to anon, authenticated;
grant execute on function public.cutting_read_public_thumbnails(text[]) to anon, authenticated;
grant execute on function public.cutting_save_public_plates(text, numeric, integer) to anon, authenticated;

commit;

