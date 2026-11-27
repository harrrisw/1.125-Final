-- 0005: what the pilot needs to measure, and nothing else.
--
--   outing_checkins          after a plan someone joined has started, each
--                            member can say whether it happened: 'went',
--                            'skipped' (it happened without them) or
--                            'cancelled' (it did not happen). Private to the
--                            person who answered; the pilot report reads them
--                            with the service role.
--   record_outing_checkin()  the only way to answer: members only, from the
--                            plan's start until 7 days after it.
--   pending_checkins()       plans the signed-in person was in, that started
--                            1 hour to 7 days ago, someone else joined, and
--                            they have not answered for yet.
--
-- Safe to run more than once.

create table if not exists public.outing_checkins (
  post_id uuid not null references public.posts (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  answer text not null check (answer in ('went', 'skipped', 'cancelled')),
  answered_at timestamptz not null default now(),
  primary key (post_id, user_id)
);
alter table public.outing_checkins enable row level security;

drop policy if exists "own check-ins: read" on public.outing_checkins;
create policy "own check-ins: read" on public.outing_checkins
  for select to authenticated using (user_id = auth.uid());
-- No write policies on purpose: answers go through record_outing_checkin().

create or replace function public.record_outing_checkin(p_post_id uuid, p_answer text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_starts_at timestamptz;
begin
  if v_uid is null then
    raise exception 'answering requires a signed-in user session'
      using errcode = 'insufficient_privilege';
  end if;
  if p_answer not in ('went', 'skipped', 'cancelled') then
    raise exception 'unknown answer' using errcode = 'check_violation';
  end if;

  select p.starts_at into v_starts_at
    from public.posts p
    join public.memberships m on m.post_id = p.id and m.user_id = v_uid
   where p.id = p_post_id and p.type = 'plan';
  if not found then
    raise exception 'only people in this plan can say how it went'
      using errcode = 'check_violation';
  end if;
  if v_starts_at is null or v_starts_at > now() then
    raise exception 'this plan has not started yet' using errcode = 'check_violation';
  end if;
  if v_starts_at < now() - interval '7 days' then
    raise exception 'this plan was too long ago to answer for' using errcode = 'check_violation';
  end if;

  insert into public.outing_checkins (post_id, user_id, answer)
  values (p_post_id, v_uid, p_answer)
  on conflict (post_id, user_id)
  do update set answer = excluded.answer, answered_at = now();
end;
$$;

create or replace function public.pending_checkins()
returns table (post_id uuid, body text, area text, starts_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select p.id, p.body, p.area, p.starts_at
    from public.posts p
    join public.memberships m on m.post_id = p.id and m.user_id = auth.uid()
   where p.type = 'plan'
     and p.starts_at <= now() - interval '1 hour'
     and p.starts_at > now() - interval '7 days'
     and (select count(*) from public.memberships o where o.post_id = p.id) >= 2
     and not exists (
       select 1 from public.outing_checkins c
        where c.post_id = p.id and c.user_id = auth.uid()
     )
   order by p.starts_at desc
   limit 3;
$$;

revoke all on function public.record_outing_checkin(uuid, text) from public, anon;
revoke all on function public.pending_checkins() from public, anon;
grant execute on function public.record_outing_checkin(uuid, text) to authenticated;
grant execute on function public.pending_checkins() to authenticated;
