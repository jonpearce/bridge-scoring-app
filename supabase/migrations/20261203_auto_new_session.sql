-- =============================================================
--  Automatic new playing session at 6:00 am Melbourne time, every day.
--  Does the same as the organiser's "Start a new session" button:
--    1. adds a new row to chi_events (phones follow the newest session)
--    2. removes earlier sessions that have no tables
--  and writes an entry in the activity log (kind 'auto_newSession').
--
--  Runs inside the database with pg_cron. pg_cron works in UTC, so the job
--  runs at 19:00 and 20:00 UTC and the function only acts when it is the
--  6 o'clock hour in Melbourne (19:00 UTC in summer time, 20:00 UTC in winter).
--
--  Undo: run 20261203_auto_new_session_ROLLBACK.sql
-- =============================================================

create extension if not exists pg_cron;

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

-- Replace any earlier copy of the job, then schedule it.
select cron.unschedule(jobid) from cron.job where jobname = 'bridge-6am-new-session';
select cron.schedule('bridge-6am-new-session', '0 19,20 * * *', 'select public.chi_auto_new_session()');
