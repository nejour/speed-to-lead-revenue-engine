-- =====================================================================
-- Speed-to-Lead dashboard: the SQL behind each part
-- Run any block in Supabase -> SQL Editor.
-- Every block uses the same period. Change the 2 dates in "period" to
-- match the button you want (the dashboard's "Last 30 days" today is
-- 2026-11-13 .. 2026-12-12).
-- Spend is NOT in the database: it comes from data/ad-spend.csv. The
-- "spend" lines below hold the totals of that file for this period.
-- =====================================================================


-- ---------------------------------------------------------------------
-- 0. What the dashboard actually calls (2 database functions)
--    The numbers below (1-8) match the section numbers on the dashboard.
-- ---------------------------------------------------------------------
select * from dashboard_by_source('2026-11-13', '2026-12-12');   -- all counts per source
select * from system_status();                                  -- sender/watchdog health


-- ---------------------------------------------------------------------
-- 1. "The answer" + 2. "Each source at a glance"
--    Cost per booked call per source, cheapest first.
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to),
spend(source, spend) as (values ('meta', 1565.74), ('website', 738.57), ('referral', 400.00)),
l as (
  select leads.* from leads, period
  where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
)
select s.source,
       s.spend,
       count(l.id)                                         as leads,
       count(l.id) filter (where l.booked_at is not null)  as booked,
       round(s.spend / nullif(count(l.id) filter (where l.booked_at is not null), 0), 2) as cost_per_booked_call
from spend s
left join l on l.source = s.source
group by s.source, s.spend
order by cost_per_booked_call nulls last;


-- ---------------------------------------------------------------------
-- 3. "From lead to call" (the funnel)
--    leads -> qualified -> booked -> showed, with % of leads.
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to),
l as (
  select leads.* from leads, period
  where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
)
select source,
       count(*)                                                      as leads,
       count(*) filter (where qualification = 'Qualified')           as qualified,
       count(*) filter (where qualification = 'Needs Review')        as needs_review,
       count(*) filter (where qualification = 'Not Qualified')       as not_qualified,
       count(*) filter (where booked_at is not null)                 as booked,
       count(*) filter (where showed_at is not null)                 as showed,
       round(100.0 * count(*) filter (where qualification = 'Qualified') / nullif(count(*), 0)) as qualified_pct,
       round(100.0 * count(*) filter (where booked_at is not null)       / nullif(count(*), 0)) as booked_pct,
       round(100.0 * count(*) filter (where showed_at is not null)       / nullif(count(*), 0)) as showed_pct
from l
group by source
order by source;


-- ---------------------------------------------------------------------
-- 4. "What each step costs"
--    spend / leads, spend / booked calls, spend / calls that showed.
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to),
spend(source, spend) as (values ('meta', 1565.74), ('website', 738.57), ('referral', 400.00)),
l as (
  select leads.* from leads, period
  where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
)
select s.source,
       round(s.spend / nullif(count(l.id), 0), 2)                                         as cost_per_lead,
       round(s.spend / nullif(count(l.id) filter (where l.booked_at is not null), 0), 2)  as cost_per_booked_call,
       round(s.spend / nullif(count(l.id) filter (where l.showed_at is not null), 0), 2)  as cost_per_call_held
from spend s
left join l on l.source = s.source
group by s.source, s.spend
order by s.source;


-- ---------------------------------------------------------------------
-- 5. "Minutes to first reply"
--    Median minutes from opt-in to our first email, and % answered
--    within 5 minutes (the target, first_reply_sla_minutes).
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to),
l as (
  select leads.* from leads, period
  where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
)
select source,
       count(*) filter (where first_reply_at is not null) as replied,
       round((percentile_cont(0.5) within group (
              order by extract(epoch from (first_reply_at - opted_in_at)) / 60.0)
              filter (where first_reply_at is not null))::numeric, 1) as median_reply_minutes,
       round(100.0 * count(*) filter (where first_reply_at <= opted_in_at + interval '5 minutes')
             / nullif(count(*) filter (where first_reply_at is not null), 0)) as within_5_min_pct
from l
group by source
order by source;


-- ---------------------------------------------------------------------
-- 6. "No-show rate"
--    Of the calls whose time has passed (showed + no-show), how many
--    were missed. Counted on the appointments table.
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to),
l as (
  select leads.* from leads, period
  where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
)
select l.source,
       count(*) filter (where a.status = 'showed')  as calls_held,
       count(*) filter (where a.status = 'no_show') as no_shows,
       round(100.0 * count(*) filter (where a.status = 'no_show')
             / nullif(count(*) filter (where a.status in ('showed', 'no_show')), 0)) as no_show_pct
from appointments a
join l on l.id = a.lead_id
group by l.source
order by l.source;


-- ---------------------------------------------------------------------
-- 7. "System health"
-- ---------------------------------------------------------------------
select
  (select last_run_at from heartbeats where name = 'sender')   as sender_last_run,     -- WF3, every minute
  (select last_run_at from heartbeats where name = 'watchdog') as watchdog_last_run,   -- WF6, every 5 minutes
  (select count(*) from alerts   where created_at > now() - interval '24 hours') as alerts_last_24h,
  (select count(*) from messages where status = 'pending') as emails_waiting,
  (select count(*) from messages where status = 'failed')  as emails_failed;


-- ---------------------------------------------------------------------
-- 8. "Where these numbers come from": sample history vs live leads
--    origin = 'seed' -> the demo history from supabase/seed.sql
-- ---------------------------------------------------------------------
with period as (select date '2026-11-13' as p_from, date '2026-12-12' as p_to)
select origin, source, count(*)
from leads, period
where opted_in_at >= p_from::timestamptz and opted_in_at < (p_to + 1)::timestamptz
group by origin, source
order by origin, source;
