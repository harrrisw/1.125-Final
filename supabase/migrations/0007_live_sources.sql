-- 0007: live sources, and a catalog that can grow past a few hundred rows.
--
--   activities.source   adds 'campus' (university event calendars) and 'osm'
--                       (OpenStreetMap places), next to seed, places and
--                       ticketmaster.
--   candidate_activities()
--                       two optional inputs say what a search is about:
--                       p_terms (words for the kind of thing, with their
--                       synonyms) and p_near (the names a place can go by:
--                       a city and its neighbourhoods). Rows that match come
--                       first, so the limit never cuts them off. Events come
--                       next, soonest first, then places in an order that
--                       changes daily, so a general search sees a different
--                       slice of a large catalog each day.
--
-- Safe to run more than once.

alter table public.activities drop constraint if exists activities_source_check;
alter table public.activities
  add constraint activities_source_check
  check (source in ('seed', 'places', 'ticketmaster', 'campus', 'osm'));

-- The return type is the same as in 0004; the inputs change, so the old
-- function is dropped first. Calls that pass only p_from, p_to and p_limit
-- still work.
drop function if exists public.candidate_activities(timestamptz, timestamptz, int);
drop function if exists public.candidate_activities(timestamptz, timestamptz, int, text[], text[]);
create function public.candidate_activities(
  p_from timestamptz,
  p_to timestamptz,
  p_limit int default 200,
  p_terms text[] default null,
  p_near text[] default null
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
  with focus as (
    -- Search words are matched as plain text: % and _ in them mean themselves.
    select
      (select array_agg('%' || replace(replace(replace(lower(t), '\', '\\'), '%', '\%'), '_', '\_') || '%')
         from unnest(p_terms) t where length(trim(t)) > 0) as terms,
      (select array_agg('%' || replace(replace(replace(lower(n), '\', '\\'), '%', '\%'), '_', '\_') || '%')
         from unnest(p_near) n where length(trim(n)) > 0) as near
  )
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
  from public.activities a, focus f
  where a.is_public_venue
    and a.business_status = 'operational'
    and (a.starts_at is null or (a.starts_at >= p_from and a.starts_at <= p_to))
  order by
    -- In or near the place the search names.
    coalesce(lower(concat_ws(' ', a.area, a.address, a.venue_name, a.title)) like any (f.near), false) desc,
    -- How many of the search's words the row mentions.
    (select count(*) from unnest(coalesce(f.terms, '{}'::text[])) t
      where lower(concat_ws(' ', a.title, a.category, a.venue_name, array_to_string(a.tags, ' '))) like t) desc,
    a.starts_at nulls last,
    md5(a.id::text || to_char(p_from at time zone 'America/New_York', 'YYYY-MM-DD'))
  limit p_limit;
$$;
