-- 0004: what makes a pick practical, stored with each place.
--
--   opening_hours     regular hours in the community's local time, as JSON:
--                     {"weekly": {"mon": [["10:00", "17:00"]], ...}} and/or
--                     {"daylight": true} for parks that close at dusk.
--                     Null when not known; the matcher then does not filter on it.
--   hours_checked_at  when those hours were last checked (by hand for the
--                     sample catalog, at ingest for live sources).
--   hours_note        a caveat shown with them ("screening times vary").
--   business_status   closed places stay in the catalog but are never offered.
--
-- candidate_activities() returns the new columns and leaves closed places out.
-- Safe to run more than once.

alter table public.activities
  add column if not exists opening_hours jsonb,
  add column if not exists hours_checked_at timestamptz,
  add column if not exists hours_note text,
  add column if not exists business_status text not null default 'operational';

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'activities_business_status_check'
  ) then
    alter table public.activities
      add constraint activities_business_status_check
      check (business_status in ('operational', 'closed_temporarily', 'closed_permanently'));
  end if;
end;
$$;

-- Same as in 0002 apart from the added columns and the business_status filter;
-- the return type changes, so the function is dropped first.
drop function if exists public.candidate_activities(timestamptz, timestamptz, int);
create function public.candidate_activities(
  p_from timestamptz,
  p_to timestamptz,
  p_limit int default 200
)
returns table (
  id uuid,
  source text,
  title text,
  description text,
  category text,
  tags text[],
  venue_name text,
  address text,
  area text,
  lat double precision,
  lng double precision,
  starts_at timestamptz,
  ends_at timestamptz,
  duration_minutes int,
  energy smallint,
  noise smallint,
  group_fit text[],
  price_level smallint,
  url text,
  opening_hours jsonb,
  hours_checked_at timestamptz,
  hours_note text,
  interest_sim real,
  dislike_sim real
)
language sql
stable
set search_path = public, extensions
as $$
  select
    a.id, a.source, a.title, a.description, a.category, a.tags, a.venue_name,
    a.address, a.area, a.lat, a.lng, a.starts_at, a.ends_at, a.duration_minutes,
    a.energy, a.noise, a.group_fit, a.price_level, a.url,
    a.opening_hours, a.hours_checked_at, a.hours_note,
    coalesce((
      select max(1 - (a.embedding <=> m.embedding))
      from public.memory_items m
      where m.user_id = auth.uid()
        and m.kind in ('interest', 'like', 'outing')
        and m.embedding is not null
    ), 0)::real as interest_sim,
    coalesce((
      select max(1 - (a.embedding <=> m.embedding))
      from public.memory_items m
      where m.user_id = auth.uid()
        and m.kind = 'dislike'
        and m.embedding is not null
    ), 0)::real as dislike_sim
  from public.activities a
  where a.is_public_venue
    and a.business_status = 'operational'
    and (a.starts_at is null or (a.starts_at >= p_from and a.starts_at <= p_to))
  order by a.starts_at nulls last
  limit p_limit;
$$;
