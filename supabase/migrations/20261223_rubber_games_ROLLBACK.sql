-- Undo 20261223_rubber_games.sql: restores the 3 Dec 6 am function.
-- The chi_rubber_games table is left in place so no scores are lost.
create or replace function public.chi_auto_new_session()
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  mel     timestamp := now() at time zone 'Australia/Melbourne';
  new_id  uuid;
  removed int;
begin
  if extract(hour from mel) <> 6 then
    return;   -- the other of the two UTC runs; not 6 am in Melbourne
  end if;

  insert into chi_events (play_date, name)
  values (mel::date,
          'Session ' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  returning id into new_id;

  -- Same tidy-up as the button: unused earlier sessions leave the history.
  with gone as (
    delete from chi_events e
    where e.id <> new_id
      and not exists (select 1 from chi_sessions s where s.event_id = e.id)
    returning e.id
  )
  select count(*) into removed from gone;

  insert into chi_log (who, role, kind, event_id, source, detail)
  values ('6 am timer', 'automatic', 'auto_newSession', new_id, 'server',
          jsonb_build_object('emptySessionsRemoved', removed));
end;
$$;

-- Only the database itself (pg_cron) may run it.
revoke all on function public.chi_auto_new_session() from public, anon, authenticated;

