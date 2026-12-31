-- 0004: Pro gifts.
--
-- Every time the owner gives Pro, a row records who sent it and for how long.
-- The recipient's app asks for their unseen gifts when it opens and while it is
-- open, shows "You have been gifted N days of Pro subscription by <name>", and
-- marks the gift seen. Clients can read and write nothing in the table directly;
-- they go through the three functions below.

begin;

create table if not exists public.pro_gifts (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references public.profiles (id) on delete cascade,
  sender_id uuid references public.profiles (id) on delete set null,
  sender_name text not null check (length(btrim(sender_name)) between 1 and 80),
  days integer not null check (days between 1 and 3650),
  created_at timestamptz not null default now(),
  seen_at timestamptz
);

comment on table public.pro_gifts is
  'Pro given by the owner, shown to the recipient once. Written only by admin_set_access().';

create index if not exists pro_gifts_unseen_idx
  on public.pro_gifts (recipient_id) where seen_at is null;

alter table public.pro_gifts enable row level security;
revoke all on public.pro_gifts from anon, authenticated;

create or replace function public.admin_set_access(
  p_target uuid,
  p_action text,
  p_days integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  me uuid;
  before_row public.profiles%rowtype;
  admins integer;
  v_days integer;
begin
  me := public.require_admin();

  if p_target is null then
    raise exception 'missing_target' using errcode = '22023';
  end if;

  select * into before_row from public.profiles p where p.id = p_target;
  if not found then
    raise exception 'no_such_account' using errcode = 'P0002';
  end if;

  -- Losing your own access is always a mistake, never an intention. Blocking or
  -- demoting yourself is refused outright; you can still demote another admin.
  if p_target = me and p_action in ('block', 'remove_admin', 'revoke_pro') then
    raise exception 'not_on_yourself' using errcode = '22023';
  end if;

  if p_action = 'remove_admin' then
    select count(*) into admins from public.profiles where coalesce(is_admin, false);
    if admins <= 1 then
      raise exception 'last_admin' using errcode = '22023';
    end if;
  end if;

  perform set_config('app.privileged_write', 'on', true);

  case p_action
    when 'grant_pro' then
      v_days := greatest(least(coalesce(p_days, 30), 3650), 1);

      update public.profiles
         set pro_until = greatest(coalesce(pro_until, now()), now())
                         + make_interval(days => v_days)
       where id = p_target;

      -- Every grant is a gift: the recipient sees who sent it on their next
      -- open (see public.my_pending_gifts).
      insert into public.pro_gifts (recipient_id, sender_id, sender_name, days)
      values (
        p_target,
        me,
        coalesce((select display_name from public.profiles where id = me), 'the owner'),
        v_days
      );

    when 'revoke_pro' then
      update public.profiles set pro_until = null where id = p_target;

    when 'block' then
      update public.profiles set is_blocked = true where id = p_target;

    when 'unblock' then
      update public.profiles set is_blocked = false where id = p_target;

    when 'make_admin' then
      update public.profiles set is_admin = true where id = p_target;

    when 'remove_admin' then
      update public.profiles set is_admin = false where id = p_target;

    else
      raise exception 'unknown_action' using errcode = '22023';
  end case;

  insert into public.admin_audit (actor_id, actor_email, target_id, target_email, action, detail)
  values (
    me,
    (select email from public.profiles where id = me),
    p_target,
    before_row.email,
    p_action,
    jsonb_build_object(
      'before', jsonb_build_object(
        'is_admin', before_row.is_admin,
        'is_blocked', before_row.is_blocked,
        'pro_until', before_row.pro_until
      ),
      'after', (
        select jsonb_build_object(
          'is_admin', p.is_admin,
          'is_blocked', p.is_blocked,
          'pro_until', p.pro_until
        )
        from public.profiles p where p.id = p_target
      )
    )
  );

  return (
    select jsonb_build_object(
      'id', p.id,
      'display_name', p.display_name,
      'email', p.email,
      'is_admin', coalesce(p.is_admin, false),
      'is_blocked', coalesce(p.is_blocked, false),
      'pro_until', p.pro_until,
      'last_seen_at', p.last_seen_at,
      'created_at', p.created_at,
      'note', p.note
    )
    from public.profiles p
    where p.id = p_target
  );
end;
$$;

revoke all on function public.admin_set_access(uuid, text, integer) from public, anon;
grant execute on function public.admin_set_access(uuid, text, integer) to authenticated;

-- The gifts this person has not seen yet, newest first. Only their own.
create or replace function public.my_pending_gifts()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', g.id,
        'sender_name', g.sender_name,
        'days', g.days,
        'created_at', g.created_at
      )
      order by g.created_at desc
    ),
    '[]'::jsonb
  )
  from (
    select * from public.pro_gifts
     where recipient_id = (select auth.uid())
       and seen_at is null
     order by created_at desc
     limit 5
  ) g;
$$;

revoke all on function public.my_pending_gifts() from public, anon;
grant execute on function public.my_pending_gifts() to authenticated;

-- Marks one gift as seen. A person can only mark their own gifts.
create or replace function public.acknowledge_pro_gift(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.pro_gifts
     set seen_at = now()
   where id = p_id
     and recipient_id = (select auth.uid())
     and seen_at is null;
$$;

revoke all on function public.acknowledge_pro_gift(uuid) from public, anon;
grant execute on function public.acknowledge_pro_gift(uuid) to authenticated;

commit;
