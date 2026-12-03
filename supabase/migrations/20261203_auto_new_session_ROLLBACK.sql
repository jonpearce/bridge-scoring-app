-- Undo 20261203_auto_new_session.sql: stop the 6 am automatic new session.
-- Sessions already created stay (empty ones are tidied away by the next
-- "Start a new session" press). pg_cron itself is left switched on.
select cron.unschedule(jobid) from cron.job where jobname = 'bridge-6am-new-session';
drop function if exists public.chi_auto_new_session();
