-- Speed-to-Lead Revenue Engine: database (Supabase / any Postgres 14+)
-- Run once in Supabase: SQL Editor -> New query -> paste this file -> Run.
-- Safe to re-run: everything is "if not exists" / "or replace".

-- ---------------------------------------------------------------------------
-- Settings: one row per setting. n8n reads them through the app_settings view.
-- ---------------------------------------------------------------------------
create table if not exists settings (
  key   text primary key,
  value text not null default '',
  note  text
);

insert into settings (key, value, note) values
  ('agency_name',        'Northbeam Growth Partners', 'Name used in every email'),
  ('sender_name',        'Maya from Northbeam',       'Shown as the sender'),
  ('booking_url',        'https://api.leadconnectorhq.com/widget/booking/REPLACE_CALENDAR_ID', 'GHL calendar link (AA-Strategy Call)'),
  ('alert_email',        'you@example.com',           'Where failure alerts go (your own email)'),
  ('slack_channel',      '#aa-s2l-alerts',            'Slack channel for alerts and new-lead posts'),
  ('test_recipient',     'you@example.com',           'While testing: every lead email goes here instead. Empty = send to the real lead.'),
  ('ghl_location_id',    'yLiKZKvk2CeI2ckIqd1L',      'GoHighLevel sandbox location'),
  ('ghl_pipeline_name',  'AA-Speed to Lead',          'Pipeline the deals live in'),
  ('ghl_api_base',       'https://services.leadconnectorhq.com', 'GoHighLevel API address (not used: the sandbox token has no API scopes)'),
  ('ghl_webhook_secret', '',                          'Shared secret the GHL booking webhook sends in its custom data (key "secret"). Empty = not checked.'),
  ('ghl_sync_url',       '',                          'Inbound Webhook URL of the GHL workflow "AA-S2L Sync from n8n". Keep it private.'),
  ('timezone',           'America/New_York',          'Time zone used to write call times in emails'),
  ('first_reply_sla_minutes', '5',                    'Alert if a lead has no reply after this many minutes')
on conflict (key) do nothing;

create or replace view app_settings as
select
  max(value) filter (where key = 'agency_name')        as agency_name,
  max(value) filter (where key = 'sender_name')        as sender_name,
  max(value) filter (where key = 'booking_url')        as booking_url,
  max(value) filter (where key = 'alert_email')        as alert_email,
  max(value) filter (where key = 'slack_channel')      as slack_channel,
  max(value) filter (where key = 'test_recipient')     as test_recipient,
  max(value) filter (where key = 'ghl_location_id')    as ghl_location_id,
  max(value) filter (where key = 'ghl_pipeline_name')  as ghl_pipeline_name,
  max(value) filter (where key = 'timezone')           as timezone,
  max(value) filter (where key = 'ghl_api_base')       as ghl_api_base,
  coalesce(max(value) filter (where key = 'first_reply_sla_minutes'), '5')::int as first_reply_sla_minutes,
  max(value) filter (where key = 'ghl_sync_url')       as ghl_sync_url,
  max(value) filter (where key = 'ghl_webhook_secret') as ghl_webhook_secret
from settings;

-- ---------------------------------------------------------------------------
-- Leads: one row per person (email). The first source that brought them wins.
-- ---------------------------------------------------------------------------
create table if not exists leads (
  id                 uuid primary key default gen_random_uuid(),
  email              text not null unique check (email = lower(email)),
  full_name          text,
  phone              text,
  company            text,
  job_title          text,
  company_size       text,
  monthly_budget     text,
  website            text,
  message            text,
  source             text not null check (source in ('meta','website','referral')),
  source_detail      text,                       -- campaign / form / referring partner
  origin             text not null default 'live' check (origin in ('live','seed')),
  opted_in_at        timestamptz not null default now(),
  last_opt_in_at     timestamptz not null default now(),
  opt_in_count       int not null default 1,
  first_reply_at     timestamptz,
  qualification      text check (qualification in ('Qualified','Not Qualified','Needs Review')),
  score              int check (score between 0 and 100),
  reason             text,
  qualified_by       text,                       -- 'ai' or 'fallback'
  stage              text,
  booked_at          timestamptz,                -- first time a call was booked
  showed_at          timestamptz,
  no_show_count      int not null default 0,
  automation_paused  boolean not null default false,
  paused_at          timestamptz,
  paused_reason      text,
  ghl_contact_id     text,
  ghl_opportunity_id text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists leads_opted_in_idx on leads (opted_in_at);
create index if not exists leads_ghl_contact_idx on leads (ghl_contact_id);

-- ---------------------------------------------------------------------------
-- Events: every webhook / reply we receive. event_key is unique, so the same
-- event arriving 3 times is stored once and only the first copy is processed.
-- ---------------------------------------------------------------------------
create table if not exists events (
  id            bigserial primary key,
  event_key     text not null unique,
  kind          text not null,                   -- lead | appointment | human
  lead_id       uuid references leads(id) on delete set null,
  times_seen    int not null default 1,
  first_seen_at timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  payload       jsonb
);

-- ---------------------------------------------------------------------------
-- Appointments (GHL calendar). version goes up on every real change, and is
-- part of each reminder's key, so a reschedule always gets fresh reminders.
-- ---------------------------------------------------------------------------
create table if not exists appointments (
  id                text primary key,            -- GHL appointment id
  lead_id           uuid not null references leads(id) on delete cascade,
  status            text not null check (status in ('booked','rescheduled','cancelled','no_show','showed','replaced')),
  start_at          timestamptz not null,
  previous_start_at timestamptz,
  version           int not null default 1,
  booked_at         timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists appointments_lead_idx on appointments (lead_id);

-- ---------------------------------------------------------------------------
-- Messages: the outbox. Nothing is ever sent directly: every email is a row
-- here, sent by the "Message Sender" workflow when send_at is reached.
-- dedupe_key is unique, so the same message can never be queued twice.
-- ---------------------------------------------------------------------------
create table if not exists messages (
  id                  bigserial primary key,
  lead_id             uuid not null references leads(id) on delete cascade,
  appointment_id      text,
  appt_version        int,
  kind                text not null,
  dedupe_key          text not null unique,
  channel             text not null default 'email',
  to_email            text not null,
  subject             text not null,
  body_html           text not null,
  send_at             timestamptz not null,
  status              text not null default 'pending'
                        check (status in ('pending','sending','sent','cancelled','failed')),
  attempts            int not null default 0,
  last_error          text,
  cancel_reason       text,
  sent_to             text,                      -- real recipient (the test inbox while testing)
  sent_subject        text,
  provider_message_id text,
  provider_thread_id  text,
  claimed_at          timestamptz,
  sent_at             timestamptz,
  cancelled_at        timestamptz,
  created_at          timestamptz not null default now()
);
create index if not exists messages_due_idx on messages (send_at) where status = 'pending';
create index if not exists messages_lead_idx on messages (lead_id);
create index if not exists messages_thread_idx on messages (provider_thread_id);
create index if not exists messages_provider_idx on messages (provider_message_id);

-- ---------------------------------------------------------------------------
-- Activity: a plain-English timeline per lead (what happened and when).
-- ---------------------------------------------------------------------------
create table if not exists activity (
  id      bigserial primary key,
  lead_id uuid references leads(id) on delete cascade,
  at      timestamptz not null default now(),
  what    text not null
);
create index if not exists activity_lead_idx on activity (lead_id, at);

-- ---------------------------------------------------------------------------
-- Alerts: every problem we tell you about. alert_key is unique so the
-- watchdog reports each problem once instead of every 5 minutes.
-- ---------------------------------------------------------------------------
create table if not exists alerts (
  id         bigserial primary key,
  alert_key  text not null unique,
  level      text not null default 'error',
  title      text not null,
  details    text,
  created_at timestamptz not null default now()
);

-- Heartbeats: each scheduled workflow writes here; the watchdog checks them.
create table if not exists heartbeats (
  name        text primary key,
  last_run_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Dashboard numbers, by source, for leads who opted in between p_from and p_to
-- (dates, inclusive). Never blended: one row per source, always 3 rows.
-- ---------------------------------------------------------------------------
create or replace function dashboard_by_source(p_from date, p_to date)
returns table (
  source text,
  leads int,
  qualified int,
  needs_review int,
  not_qualified int,
  booked int,
  showed int,
  calls_held int,
  no_show_calls int,
  replied int,
  replied_within_5 int,
  median_reply_minutes numeric,
  seed_leads int
)
language sql stable as $$
  with s(source) as (values ('meta'),('website'),('referral')),
  l as (
    select * from leads
    where opted_in_at >= p_from::timestamptz
      and opted_in_at <  (p_to + 1)::timestamptz
  ),
  calls as (
    select l.source,
           count(*) filter (where a.status = 'showed')  as held,
           count(*) filter (where a.status = 'no_show') as no_shows
    from appointments a join l on l.id = a.lead_id
    group by l.source
  )
  select
    s.source,
    count(l.id)::int,
    count(l.id) filter (where l.qualification = 'Qualified')::int,
    count(l.id) filter (where l.qualification = 'Needs Review')::int,
    count(l.id) filter (where l.qualification = 'Not Qualified')::int,
    count(l.id) filter (where l.booked_at is not null)::int,
    count(l.id) filter (where l.showed_at is not null)::int,
    coalesce(max(c.held), 0)::int + coalesce(max(c.no_shows), 0)::int,
    coalesce(max(c.no_shows), 0)::int,
    count(l.id) filter (where l.first_reply_at is not null)::int,
    count(l.id) filter (where l.first_reply_at <= l.opted_in_at + interval '5 minutes')::int,
    round((percentile_cont(0.5) within group (
      order by extract(epoch from (l.first_reply_at - l.opted_in_at)) / 60.0
    ) filter (where l.first_reply_at is not null))::numeric, 1),
    count(l.id) filter (where l.origin = 'seed')::int
  from s
  left join l on l.source = s.source
  left join calls c on c.source = s.source
  group by s.source
  order by s.source;
$$;

-- System health for the dashboard footer (no personal data).
create or replace function system_status()
returns table (sender_last_run timestamptz, watchdog_last_run timestamptz, open_alerts_24h int, pending_messages int, failed_messages int)
language sql stable as $$
  select
    (select last_run_at from heartbeats where name = 'sender'),
    (select last_run_at from heartbeats where name = 'watchdog'),
    (select count(*)::int from alerts where created_at > now() - interval '24 hours'),
    (select count(*)::int from messages where status = 'pending'),
    (select count(*)::int from messages where status = 'failed');
$$;

-- Supabase: keep the tables private. Only the server (service key) can read them.
alter table settings     enable row level security;
alter table leads        enable row level security;
alter table events       enable row level security;
alter table appointments enable row level security;
alter table messages     enable row level security;
alter table activity     enable row level security;
alter table alerts       enable row level security;
alter table heartbeats   enable row level security;

-- Supabase: only the server key (service_role) may read the data or call the
-- dashboard functions. The public "anon" key gets nothing.
do $$
begin
  revoke execute on function dashboard_by_source(date, date) from public;
  revoke execute on function system_status() from public;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant usage on schema public to service_role;
    grant select on all tables in schema public to service_role;
    grant execute on function dashboard_by_source(date, date) to service_role;
    grant execute on function system_status() to service_role;
  end if;
end $$;
