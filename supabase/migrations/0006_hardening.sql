-- Offhours: fixes from the security stress tests (tests/db/privileges.test.ts).
-- Safe to run more than once.

-- is_blocked_between answered for any two people, and anyone could call it
-- through the API, so a signed-in user (or anyone, without signing in) could
-- find out whether one person had blocked another. Blocks are private. It now
-- answers only about pairs the caller is part of. With no signed-in user it is
-- the server (the service role) asking, which may check anyone. The row rules
-- and functions that use it always pass the caller, or run as the server.
create or replace function public.is_blocked_between(p_a uuid, p_b uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (auth.uid() is null or auth.uid() = p_a or auth.uid() = p_b)
    and exists (
      select 1 from public.blocks b
      where (b.blocker_id = p_a and b.blocked_id = p_b)
         or (b.blocker_id = p_b and b.blocked_id = p_a)
    );
$$;

-- Neither helper is for visitors who are not signed in.
revoke all on function public.is_blocked_between(uuid, uuid) from public, anon;
revoke all on function public.is_member(uuid, uuid) from public, anon;
grant execute on function public.is_blocked_between(uuid, uuid) to authenticated, service_role;
grant execute on function public.is_member(uuid, uuid) to authenticated, service_role;
