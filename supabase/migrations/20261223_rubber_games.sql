-- =============================================================
--  Casual rubber bridge (players' own choice), Dec 2026.
--  A new table only. No existing table is changed.
--  The 6 am function is replaced so that a session holding only rubber
--  games is not tidied away as "empty".
--  Undo: 20261223_rubber_games_ROLLBACK.sql
-- =============================================================
create table if not exists public.chi_rubber_games (
  id           uuid primary key default gen_random_uuid(),
  event_id     uuid not null,
  players      jsonb not null,               -- current seats {N,E,S,W}
  hands        jsonb not null default '[]',  -- every hand, with who sat where
  finished     boolean not null default false,
  version      integer not null default 1,
  client_token uuid unique,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists chi_rubber_games_event on public.chi_rubber_games (event_id);
alter table public.chi_rubber_games enable row level security;
revoke all on public.chi_rubber_games from anon, authenticated;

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
    return;
  end if;
  insert into chi_events (play_date, name)
  values (mel::date, 'Session ' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
  returning id into new_id;
  with gone as (
    delete from chi_events e
    where e.id <> new_id
      and not exists (select 1 from chi_sessions s where s.event_id = e.id)
      and not exists (select 1 from chi_rubber_games g where g.event_id = e.id)
    returning e.id
  )
  select count(*) into removed from gone;
  insert into chi_log (who, role, kind, event_id, source, detail)
  values ('6 am timer', 'automatic', 'auto_newSession', new_id, 'server',
          jsonb_build_object('emptySessionsRemoved', removed));
end;
$$;
revoke all on function public.chi_auto_new_session() from public, anon, authenticated;
