// Every SQL statement the n8n workflows run. Each function returns one SQL
// string; the n8n Postgres node runs it as-is ({{ $json.sql }}).
// All values enter through sqlJson()/sqlText(), never by string pasting.

import { sqlText, sqlJson } from "./util-work-around.mjs";

export const SQL_SETTINGS = "select * from app_settings";

// Store an incoming event once. is_new = false for the 2nd, 3rd... copy.
export function sqlRecordEvent(eventKey, kind, payload) {
  return `insert into events (event_key, kind, payload)
values (${sqlText(eventKey)}, ${sqlText(kind)}, ${sqlJson(payload)})
on conflict (event_key) do update set times_seen = events.times_seen + 1, last_seen_at = now()
returning event_key, (xmax = 0) as is_new, times_seen`;
}

// One lead per email. A repeat opt-in only bumps the counters.
export function sqlUpsertLead(lead, eventKey) {
  return `with p as (select ${sqlJson(lead)} as j),
ins as (
  insert into leads (email, full_name, phone, company, job_title, company_size, monthly_budget, website, message,
                     source, source_detail, opted_in_at, last_opt_in_at)
  select j->>'email', j->>'full_name', j->>'phone', j->>'company', j->>'job_title', j->>'company_size',
         j->>'monthly_budget', j->>'website', j->>'message', j->>'source', j->>'source_detail',
         (j->>'opted_in_at')::timestamptz, now()
  from p
  on conflict (email) do update
    set last_opt_in_at = now(), opt_in_count = leads.opt_in_count + 1, updated_at = now()
  returning leads.*, (xmax = 0) as is_new
),
ev as (update events set lead_id = (select id from ins) where event_key = ${sqlText(eventKey)}),
act as (
  insert into activity (lead_id, what)
  select ins.id, case when ins.is_new then 'Opted in from ' || ins.source
                      else 'Opted in again from ' || (select j->>'source' from p) || ', no new emails' end
  from ins
)
select id, email, full_name, phone, company, job_title, company_size, monthly_budget, website, message,
       source, source_detail, opted_in_at, is_new, automation_paused, qualification, ghl_contact_id
from ins`;
}

// Save the AI decision (once) and queue the first emails in the same statement.
export function sqlSaveQualification(leadId, q, stage, messages) {
  return `with p as (select ${sqlJson({ q, stage, messages })} as j),
u as (
  update leads set qualification = j->'q'->>'qualification', score = (j->'q'->>'score')::int,
         reason = j->'q'->>'reason', qualified_by = j->'q'->>'qualified_by', stage = j->>'stage', updated_at = now()
  from p where leads.id = ${sqlText(leadId)}::uuid and leads.qualification is null
  returning leads.id, leads.automation_paused
),
m as (
  insert into messages (lead_id, appointment_id, appt_version, kind, dedupe_key, to_email, subject, body_html, send_at)
  select u.id, x.appointment_id, x.appt_version, x.kind, x.dedupe_key, x.to_email, x.subject, x.body_html, x.send_at
  from u, p, jsonb_to_recordset(p.j->'messages') as x(appointment_id text, appt_version int, kind text, dedupe_key text,
       to_email text, subject text, body_html text, send_at timestamptz)
  where not u.automation_paused
  on conflict (dedupe_key) do nothing
  returning id
),
a as (
  insert into activity (lead_id, what)
  select u.id, 'AI: ' || (j->'q'->>'qualification') || ' (' || (j->'q'->>'score') || ') ' || (j->'q'->>'reason')
  from u, p
)
select (select count(*) from u)::int as updated, (select count(*) from m)::int as queued`;
}

export function sqlSaveGhlIds(leadId, contactId, opportunityId) {
  return `update leads set ghl_contact_id = coalesce(${sqlText(contactId)}, ghl_contact_id),
       ghl_opportunity_id = coalesce(${sqlText(opportunityId)}, ghl_opportunity_id), updated_at = now()
where id = ${sqlText(leadId)}::uuid
returning id, ghl_contact_id, ghl_opportunity_id`;
}

// Find the lead and its appointments for a booking event.
export function sqlLoadAppointmentContext({ contact_id, email, appointment_id }) {
  return `with l as (
  select * from leads
  where (${sqlText(contact_id)} is not null and ghl_contact_id = ${sqlText(contact_id)})
     or (${sqlText(email)} is not null and email = lower(${sqlText(email)}))
  order by (ghl_contact_id = ${sqlText(contact_id)}) desc nulls last
  limit 1
)
select to_jsonb(l) as lead,
  (select to_jsonb(a) from appointments a where a.id = ${sqlText(appointment_id)}) as current,
  coalesce((select jsonb_agg(to_jsonb(a)) from appointments a
            where a.lead_id = l.id and a.id <> ${sqlText(appointment_id)} and a.status in ('booked','rescheduled')), '[]'::jsonb) as other_active
from (select 1) one left join l on true`;
}

// Apply a booking change in one statement:
// save the appointment, retire replaced ones, cancel every pending email of the
// lead (except the ones we are about to queue), queue the new ones, move the stage.
export function sqlApplyAppointment(plan) {
  const { appointment: a, replace_ids, stage, messages, keep_keys, activity, action } = plan;
  return `with p as (select ${sqlJson({ messages })} as j),
ap as (
  insert into appointments (id, lead_id, status, start_at, version)
  values (${sqlText(a.id)}, ${sqlText(a.lead_id)}::uuid, ${sqlText(a.status)}, ${sqlText(a.start_at)}::timestamptz, ${Number(a.version)})
  on conflict (id) do update set status = excluded.status, previous_start_at = appointments.start_at,
    start_at = excluded.start_at, version = excluded.version, updated_at = now()
  returning id, version
),
rep as (
  update appointments set status = 'replaced', updated_at = now()
  where id = any(${sqlText("{" + (replace_ids || []).map((x) => '"' + String(x).replace(/["\\]/g, "") + '"').join(",") + "}")}::text[])
    and id <> ${sqlText(a.id)}
  returning id
),
can as (
  update messages set status = 'cancelled', cancelled_at = now(), cancel_reason = ${sqlText("replaced by: " + action)}
  where lead_id = ${sqlText(a.lead_id)}::uuid and status = 'pending'
    and dedupe_key <> all(${sqlText("{" + (keep_keys || []).map((k) => '"' + String(k).replace(/["\\]/g, "") + '"').join(",") + "}")}::text[])
  returning id
),
m as (
  insert into messages (lead_id, appointment_id, appt_version, kind, dedupe_key, to_email, subject, body_html, send_at)
  select l.id, x.appointment_id, x.appt_version, x.kind, x.dedupe_key, x.to_email, x.subject, x.body_html, x.send_at
  from leads l, p, jsonb_to_recordset(p.j->'messages') as x(appointment_id text, appt_version int, kind text, dedupe_key text,
       to_email text, subject text, body_html text, send_at timestamptz)
  where l.id = ${sqlText(a.lead_id)}::uuid and not l.automation_paused
  on conflict (dedupe_key) do nothing
  returning id
),
lu as (
  update leads set stage = ${sqlText(stage)},
    booked_at = coalesce(booked_at, now()),
    showed_at = case when ${sqlText(action)} = 'showed' then coalesce(showed_at, now()) else showed_at end,
    no_show_count = no_show_count + case when ${sqlText(action)} = 'no_show' then 1 else 0 end,
    updated_at = now()
  where id = ${sqlText(a.lead_id)}::uuid
  returning id
),
act as (insert into activity (lead_id, what) values (${sqlText(a.lead_id)}::uuid, ${sqlText(activity)}))
select (select count(*) from can)::int as cancelled, (select count(*) from m)::int as queued,
       (select count(*) from rep)::int as replaced, ${sqlText(action)} as action`;
}

// Message Sender: claim up to 25 due emails. Emails that should no longer go
// out (person took over, call moved or cancelled, lead already booked) are
// cancelled here instead of sent. Writes the sender heartbeat.
export function sqlClaimDue(limit = 25) {
  return `with s as (select * from app_settings),
hb as (
  insert into heartbeats (name, last_run_at) values ('sender', now())
  on conflict (name) do update set last_run_at = now()
),
due as (
  select m.id,
    case
      when l.automation_paused then 'automation stopped for this lead'
      when m.appointment_id is not null and (a.id is null or a.version <> m.appt_version) then 'appointment changed since this was planned'
      when m.kind like 'reminder%' and a.status not in ('booked','rescheduled') then 'call no longer booked'
      when m.kind like 'reminder%' and a.start_at < now() + interval '10 minutes' then 'too close to the call'
      when m.kind like 'book_nudge%' and l.booked_at is not null then 'lead already booked'
      when m.send_at < now() - interval '24 hours' then 'more than 24 hours late'
    end as skip_reason
  from messages m
  join leads l on l.id = m.lead_id
  left join appointments a on a.id = m.appointment_id
  where m.status = 'pending' and m.send_at <= now()
  order by m.send_at
  limit ${Number(limit)}
  for update of m skip locked
),
upd as (
  update messages m set
    status        = case when due.skip_reason is null then 'sending' else 'cancelled' end,
    cancel_reason = due.skip_reason,
    cancelled_at  = case when due.skip_reason is null then null else now() end,
    attempts      = m.attempts + case when due.skip_reason is null then 1 else 0 end,
    claimed_at    = now(),
    sent_to       = coalesce(nullif(trim(s.test_recipient), ''), m.to_email),
    sent_subject  = case when nullif(trim(s.test_recipient), '') is null then m.subject
                         else '[TEST for ' || m.to_email || '] ' || m.subject end
  from due, s
  where m.id = due.id
  returning m.id, m.lead_id, m.kind, m.sent_to, m.sent_subject, m.body_html, m.attempts, due.skip_reason
)
select id, lead_id, kind, sent_to, sent_subject, body_html, attempts from upd where skip_reason is null order by id`;
}

export function sqlMarkSent(messageId, gmailId, threadId) {
  return `with m as (
  update messages set status = 'sent', sent_at = now(), last_error = null,
    provider_message_id = ${sqlText(gmailId)}, provider_thread_id = ${sqlText(threadId)}
  where id = ${Number(messageId)} and status = 'sending'
  returning id, lead_id, kind, sent_subject
),
l as (
  update leads set first_reply_at = coalesce(first_reply_at, now()), updated_at = now()
  from m where leads.id = m.lead_id and m.kind in ('booking_link','polite_reply','review_ack')
  returning leads.id
),
a as (insert into activity (lead_id, what) select lead_id, 'Email sent: ' || sent_subject from m)
select id, kind, (select count(*) from l)::int as first_reply from m`;
}

// After a failed send: retry in 2, then 4 minutes; after 3 attempts give up and raise an alert.
export function sqlMarkFailed(messageId, error) {
  return `with m as (
  update messages set
    status = case when attempts >= 3 then 'failed' else 'pending' end,
    send_at = case when attempts >= 3 then send_at else now() + make_interval(mins => power(2, attempts)::int) end,
    last_error = left(${sqlText(error)}, 500)
  where id = ${Number(messageId)} and status = 'sending'
  returning id, lead_id, kind, status, attempts, sent_to, last_error
),
al as (
  insert into alerts (alert_key, level, title, details)
  select 'msg-failed:' || id, 'error', 'Email could not be sent',
         kind || ' to ' || sent_to || ' failed ' || attempts || ' times: ' || coalesce(last_error, '')
  from m where status = 'failed'
  on conflict (alert_key) do nothing
  returning alert_key, title, details
)
select m.id, m.status, m.attempts, (select count(*) from al)::int > 0 as alert, al.title, al.details
from m left join al on true`;
}

// A human stepped in (or handed back). Finds the lead by Gmail thread first,
// then by email or GHL contact id. For team emails, ignores our own sends.
export function sqlHumanEvent(ev) {
  const isTeamGmail = ev.channel === "gmail" && ev.who === "team";
  const ours = isTeamGmail
    ? `exists (select 1 from messages where provider_message_id = ${sqlText(ev.gmail_id)})
    or exists (select 1 from messages where status = 'sending' and lower(sent_to) = lower(${sqlText(ev.email)}) and claimed_at > now() - interval '3 minutes')
    or exists (select 1 from messages where status = 'sent' and lower(sent_to) = lower(${sqlText(ev.email)}) and sent_subject = ${sqlText(ev.subject)} and sent_at > now() - interval '5 minutes')`
    : "false";
  const findLead = `select l.* from leads l
  where (${sqlText(ev.thread_id)} is not null and l.id = (select lead_id from messages where provider_thread_id = ${sqlText(ev.thread_id)} order by id desc limit 1))
     or (${sqlText(ev.contact_id)} is not null and l.ghl_contact_id = ${sqlText(ev.contact_id)})
     or (${sqlText(ev.email)} is not null and l.email = lower(${sqlText(ev.email)}))
  order by (l.id = (select lead_id from messages where provider_thread_id = ${sqlText(ev.thread_id)} order by id desc limit 1)) desc nulls last
  limit 1`;
  if (ev.action === "resume") {
    return `with l as (${findLead}),
u as (update leads set automation_paused = false, paused_reason = null, updated_at = now()
      from l where leads.id = l.id and leads.automation_paused returning leads.*),
a as (insert into activity (lead_id, what) select id, ${sqlText("Automation resumed: " + ev.reason)} from u)
select (select count(*) from l)::int as found, (select count(*) from u)::int as changed, 0 as cancelled, 'resume' as action,
       u.id, u.full_name, u.email, u.phone, u.company, u.website, u.source, u.ghl_contact_id
from (select 1) one left join u on true`;
  }
  return `with ours as (select (${ours}) as is_ours),
l as (${findLead}),
u as (update leads set automation_paused = true, paused_at = now(), paused_reason = ${sqlText(ev.reason)}, updated_at = now()
      from l, ours where leads.id = l.id and not leads.automation_paused and not ours.is_ours returning leads.*),
c as (update messages set status = 'cancelled', cancelled_at = now(), cancel_reason = ${sqlText("automation stopped: " + ev.reason)}
      from u where messages.lead_id = u.id and messages.status = 'pending' returning messages.id),
a as (insert into activity (lead_id, what) select id, ${sqlText("Automation stopped: " + ev.reason)} from u)
select (select count(*) from l)::int as found, (select count(*) from u)::int as changed, (select count(*) from c)::int as cancelled,
       (select is_ours from ours) as is_ours, 'pause' as action, u.id, u.full_name, u.email, u.phone, u.company, u.website, u.source, u.ghl_contact_id
from (select 1) one left join u on true`;
}

// Watchdog: find every current problem, store each one once, return only new ones.
export function sqlWatchdog() {
  return `with s as (select * from app_settings),
hb as (
  insert into heartbeats (name, last_run_at) values ('watchdog', now())
  on conflict (name) do update set last_run_at = now()
),
problems as (
  select 'slow-reply:' || l.id as alert_key, 'warning' as level, 'A lead is still waiting for a first reply' as title,
         coalesce(l.full_name, l.email) || ' (' || l.source || ') opted in ' ||
         round(extract(epoch from now() - l.opted_in_at) / 60) || ' minutes ago and has had no email yet.' as details
  from leads l, s
  where l.first_reply_at is null and not l.automation_paused and l.origin = 'live'
    and l.opted_in_at < now() - make_interval(mins => s.first_reply_sla_minutes)
    and l.opted_in_at > now() - interval '3 days'
  union all
  select 'review-waiting:' || l.id, 'warning', 'A lead needs your review',
         coalesce(l.full_name, l.email) || ' (' || l.source || ') has waited 4+ hours for a person to review: ' || coalesce(l.reason, '')
  from leads l
  where l.qualification = 'Needs Review' and not l.automation_paused and l.booked_at is null and l.origin = 'live'
    and l.opted_in_at < now() - interval '4 hours' and l.opted_in_at > now() - interval '7 days'
  union all
  select 'msg-failed:' || m.id, 'error', 'Email could not be sent',
         m.kind || ' to ' || coalesce(m.sent_to, m.to_email) || ' failed ' || m.attempts || ' times: ' || coalesce(m.last_error, 'unknown error')
  from messages m where m.status = 'failed'
  union all
  select 'msg-stuck:' || m.id, 'error', 'Email stuck while sending (check Gmail before resending)',
         m.kind || ' to ' || coalesce(m.sent_to, m.to_email) || ' has been "sending" since ' || to_char(m.claimed_at, 'YYYY-MM-DD HH24:MI') || ' UTC.'
  from messages m where m.status = 'sending' and m.claimed_at < now() - interval '10 minutes'
  union all
  select 'sender-down:' || to_char(date_trunc('hour', now()), 'YYYYMMDDHH24'), 'error', 'The Message Sender workflow is not running',
         'Last run: ' || coalesce(to_char(max(h.last_run_at), 'YYYY-MM-DD HH24:MI') || ' UTC', 'never') || '. No emails are going out.'
  from (select 1) one left join heartbeats h on h.name = 'sender'
  having max(h.last_run_at) is null or max(h.last_run_at) < now() - interval '5 minutes'
  union all
  select 'overdue:' || to_char(date_trunc('hour', now()), 'YYYYMMDDHH24'), 'error', 'Emails are overdue',
         count(*) || ' email(s) should have gone out more than 10 minutes ago.'
  from messages where status = 'pending' and send_at < now() - interval '10 minutes'
  having count(*) > 0
),
ins as (
  insert into alerts (alert_key, level, title, details)
  select alert_key, level, title, details from problems
  on conflict (alert_key) do nothing
  returning alert_key, level, title, details
)
select * from ins`;
}

export function sqlRecordAlert(key, level, title, details) {
  return `insert into alerts (alert_key, level, title, details)
values (${sqlText(key)}, ${sqlText(level)}, ${sqlText(title)}, ${sqlText(details)})
on conflict (alert_key) do nothing
returning alert_key`;
}
