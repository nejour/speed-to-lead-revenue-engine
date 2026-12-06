// Runs the real schema and every SQL statement the workflows use against an
// in-memory Postgres (PGlite), walking leads through the full journey.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import * as S from "../lib/sql.mjs";
import { normalizeLeadPayload } from "../lib/intake.mjs";
import { planLeadMessages, STAGES } from "../lib/messages.mjs";
import { decideAppointment } from "../lib/appointments.mjs";
import { normalizeGmailItem, normalizeGhlHumanWebhook } from "../lib/human.mjs";
import { metaLead, websiteLead } from "../scripts/samples.mjs";

const db = new PGlite();
const q = async (sql) => (await db.query(sql)).rows;
const one = async (sql) => (await q(sql))[0];
let settings;

test.before(async () => {
  await db.exec(fs.readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8"));
  await db.exec(fs.readFileSync(new URL("../supabase/schema.sql", import.meta.url), "utf8")); // re-run is safe
  await db.exec("update settings set value = 'me@test.example' where key = 'test_recipient'");
  settings = await one(S.SQL_SETTINGS);
});

async function intake(payload) {
  const { items } = normalizeLeadPayload(payload, {}, new Date().toISOString());
  const it = items[0];
  const ev = await one(S.sqlRecordEvent(it.event_key, "lead", payload));
  if (!ev.is_new) return { ev };
  const lead = await one(S.sqlUpsertLead(it.lead, it.event_key));
  return { ev, lead };
}
async function qualify(lead, label, score = 80) {
  const msgs = planLeadMessages(lead, label, settings, new Date());
  const stage = { Qualified: STAGES.qualified, "Not Qualified": STAGES.not_qualified, "Needs Review": STAGES.needs_review }[label];
  return one(S.sqlSaveQualification(lead.id, { qualification: label, score, reason: "test", qualified_by: "ai" }, stage, msgs));
}
const pending = (leadId) => q(`select kind, dedupe_key, appt_version from messages where lead_id = '${leadId}' and status = 'pending' order by id`);
async function sendAllDue() {
  const claimed = await q(S.sqlClaimDue());
  for (const m of claimed) await q(S.sqlMarkSent(m.id, "gm-" + m.id, "th-" + m.lead_id));
  return claimed;
}
async function apptEvent(email, incoming) {
  const ctx = await one(S.sqlLoadAppointmentContext({ contact_id: null, email, appointment_id: incoming.id }));
  const plan = decideAppointment({ lead: ctx.lead, current: ctx.current, otherActive: ctx.other_active, incoming, settings, now: new Date() });
  if (plan.action === "ignore") return plan;
  return { ...plan, result: await one(S.sqlApplyAppointment(plan)) };
}
const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();

let ana; // the main test lead

test("same lead event arriving 3 times is processed once", async () => {
  const p = metaLead("sql1");
  const r1 = await intake(p), r2 = await intake(p), r3 = await intake(p);
  assert.equal(r1.ev.is_new, true);
  assert.equal(r2.ev.is_new, false);
  assert.equal(r3.ev.times_seen, 3);
  assert.equal(r1.lead.is_new, true);
  assert.equal((await one("select count(*)::int as n from leads")).n, 1);
  ana = r1.lead;
  assert.equal(ana.source, "meta");
});

test("qualification saved once, booking link queued once", async () => {
  const a = await qualify(ana, "Qualified");
  assert.deepEqual(a, { updated: 1, queued: 3 });
  const b = await qualify(ana, "Qualified");
  assert.deepEqual(b, { updated: 0, queued: 0 }, "a repeat cannot re-send");
});

test("sender sends the due email once, to the test inbox, and records first reply", async () => {
  const claimed = await sendAllDue();
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].kind, "booking_link");
  assert.equal(claimed[0].sent_to, "me@test.example");
  assert.match(claimed[0].sent_subject, /^\[TEST for sofia\.lindqvist\+sql1@example\.com\]/);
  assert.equal((await q(S.sqlClaimDue())).length, 0, "nothing sent twice");
  const l = await one(`select first_reply_at from leads where id = '${ana.id}'`);
  assert.ok(l.first_reply_at);
});

test("repeat opt-in from another source: no new emails, first source kept", async () => {
  const p = websiteLead("x");
  p.email = ana.email;
  const r = await intake(p);
  assert.equal(r.lead.is_new, false);
  assert.equal(r.lead.source, "meta");
});

const A1 = "appt-1";
test("booking: confirm + 2 reminders queued, book nudges cancelled, stage moved", async () => {
  const r = await apptEvent(ana.email, { id: A1, status: "booked", start_at: inDays(3) });
  assert.equal(r.action, "booked");
  assert.equal(r.result.queued, 3);
  assert.equal(r.result.cancelled, 2, "book_nudge_1 and book_nudge_2");
  assert.deepEqual((await pending(ana.id)).map((m) => m.kind), ["booking_confirm", "reminder_24h", "reminder_1h"]);
  assert.equal((await one(`select stage from leads where id='${ana.id}'`)).stage, "Call Booked");
});

test("the same booking event again changes nothing", async () => {
  const r = await apptEvent(ana.email, { id: A1, status: "booked", start_at: (await one(`select start_at from appointments where id='${A1}'`)).start_at });
  assert.equal(r.action, "ignore");
});

test("reschedule kills the old reminders and creates new ones", async () => {
  const r = await apptEvent(ana.email, { id: A1, status: "booked", start_at: inDays(5) });
  assert.equal(r.action, "rescheduled");
  assert.equal(r.result.cancelled, 3);
  const p = await pending(ana.id);
  assert.deepEqual(p.map((m) => m.kind), ["reschedule_confirm", "reminder_24h", "reminder_1h"]);
  assert.ok(p.every((m) => m.appt_version === 2));
  assert.equal((await one(`select count(*)::int as n from messages where lead_id='${ana.id}' and status='pending' and appt_version = 1`)).n, 0);
});

test("a stale reminder that slipped through is cancelled at send time", async () => {
  await q(`insert into messages (lead_id, appointment_id, appt_version, kind, dedupe_key, to_email, subject, body_html, send_at)
           values ('${ana.id}', '${A1}', 1, 'reminder_1h', 'stale-test', '${ana.email}', 's', 'b', now() - interval '1 minute')`);
  const claimed = await sendAllDue();
  assert.ok(!claimed.some((m) => m.kind === "reminder_1h"));
  assert.match((await one("select cancel_reason from messages where dedupe_key='stale-test'")).cancel_reason, /appointment changed/);
});

test("reschedule back to the original time still gets reminders (version, not time)", async () => {
  await apptEvent(ana.email, { id: A1, status: "booked", start_at: inDays(3) });
  const p = await pending(ana.id);
  assert.ok(p.some((m) => m.kind === "reminder_24h" && m.appt_version === 3));
});

test("cancel kills reminders and sends a rebook link", async () => {
  const r = await apptEvent(ana.email, { id: A1, status: "cancelled", start_at: inDays(3) });
  assert.equal(r.stage, "Call Cancelled");
  assert.deepEqual((await pending(ana.id)).map((m) => m.kind), ["cancel_rebook_1", "cancel_rebook_2"]);
});

test("no-show starts the re-book sequence; a new booking stops it", async () => {
  await apptEvent(ana.email, { id: A1, status: "booked", start_at: inDays(1) });
  const ns = await apptEvent(ana.email, { id: A1, status: "no_show", start_at: inDays(1) });
  assert.equal(ns.stage, "No-Show");
  assert.deepEqual((await pending(ana.id)).map((m) => m.kind), ["noshow_rebook_1", "noshow_rebook_2", "noshow_rebook_3"]);
  const rb = await apptEvent(ana.email, { id: "appt-2", status: "booked", start_at: inDays(4) });
  assert.equal(rb.action, "booked");
  assert.ok((await pending(ana.id)).every((m) => !m.kind.startsWith("noshow")));
  const l = await one(`select no_show_count, booked_at from leads where id='${ana.id}'`);
  assert.equal(l.no_show_count, 1);
});

test("our own sent email is not mistaken for a team reply", async () => {
  const sent = await one(`select provider_message_id, sent_to, sent_subject from messages where lead_id='${ana.id}' and status='sent' limit 1`);
  const ev = normalizeGmailItem({ id: sent.provider_message_id, threadId: "th-" + ana.id, To: sent.sent_to, Subject: sent.sent_subject }, "sent");
  const r = await one(S.sqlHumanEvent(ev));
  assert.equal(r.is_ours, true);
  assert.equal(r.changed, 0);
});

test("the lead replies: automation stops, every pending email is cancelled", async () => {
  const before = (await pending(ana.id)).length;
  assert.ok(before > 0);
  const ev = normalizeGmailItem({ id: "reply-1", threadId: "th-" + ana.id, From: "Someone <me@test.example>", Subject: "Re: Your strategy call" }, "inbox");
  const r = await one(S.sqlHumanEvent(ev));
  assert.equal(r.found, 1); assert.equal(r.changed, 1); assert.equal(r.cancelled, before);
  assert.equal((await pending(ana.id)).length, 0);
  const again = await one(S.sqlHumanEvent(ev));
  assert.equal(again.changed, 0, "second copy changes nothing");
});

test("after a human took over, booking changes move the stage but send nothing", async () => {
  const r = await apptEvent(ana.email, { id: "appt-2", status: "showed", start_at: inDays(4) });
  assert.equal(r.result.queued, 0);
  assert.equal((await one(`select stage, showed_at is not null as s from leads where id='${ana.id}'`)).s, true);
});

test("team takes over in GHL by tag, and hands back", async () => {
  const { lead } = await intake(websiteLead("sql2"));
  await q(S.sqlSaveGhlIds(lead.id, "C-777", "O-777"));
  await qualify(lead, "Needs Review", 55);
  const pause = await one(S.sqlHumanEvent(normalizeGhlHumanWebhook({ contact_id: "C-777", customData: { action: "pause" } })));
  assert.equal(pause.changed, 1);
  const resume = await one(S.sqlHumanEvent(normalizeGhlHumanWebhook({ contact_id: "C-777", customData: { action: "resume" } })));
  assert.equal(resume.changed, 1);
});

test("failed sends retry twice, then fail with one alert", async () => {
  const { lead } = await intake(websiteLead("sql3", "not_qualified"));
  await qualify(lead, "Not Qualified", 15);
  let last;
  for (let i = 0; i < 3; i++) {
    await q(`update messages set send_at = now() - interval '1 second' where lead_id='${lead.id}' and status='pending'`);
    const [m] = await q(S.sqlClaimDue());
    last = await one(S.sqlMarkFailed(m.id, "Gmail: 'quota' exceeded"));
  }
  assert.equal(last.status, "failed"); assert.equal(last.alert, true);
  assert.equal((await one("select count(*)::int as n from alerts where alert_key like 'msg-failed:%'")).n, 1);
});

test("watchdog: late first reply raises one alert, not one every 5 minutes", async () => {
  const { lead } = await intake(websiteLead("sql4"));
  await q(`update leads set opted_in_at = now() - interval '9 minutes' where id='${lead.id}'`);
  const a1 = await q(S.sqlWatchdog());
  assert.ok(a1.some((a) => a.alert_key === "slow-reply:" + lead.id));
  const a2 = await q(S.sqlWatchdog());
  assert.ok(!a2.some((a) => a.alert_key === "slow-reply:" + lead.id));
  await q("update heartbeats set last_run_at = now() - interval '20 minutes' where name = 'sender'");
  assert.ok((await q(S.sqlWatchdog())).some((a) => a.alert_key.startsWith("sender-down:")));
});

test("nasty text is stored exactly", async () => {
  const p = websiteLead("sql5");
  p.full_name = "Seán O'Brien-\\x"; p.message = "Budget: $5k'); drop table leads;-- \"quoted\" \\n 🚀";
  const { lead } = await intake(p);
  const back = await one(`select full_name, message from leads where id='${lead.id}'`);
  assert.equal(back.full_name, "Seán O'Brien-\\x");
  assert.equal(back.message, p.message);
});

test("dashboard function: one row per source, counts add up", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const rows = await q(`select * from dashboard_by_source('${today}'::date - 1, '${today}'::date)`);
  assert.deepEqual(rows.map((r) => r.source), ["meta", "referral", "website"]);
  const meta = rows.find((r) => r.source === "meta");
  assert.equal(meta.leads, 1); assert.equal(meta.qualified, 1); assert.equal(meta.booked, 1); assert.equal(meta.showed, 1);
  assert.equal(meta.no_show_calls, 1); assert.equal(meta.calls_held, 2);
  const total = await one(`select count(*)::int as n from leads`);
  assert.equal(rows.reduce((s, r) => s + r.leads, 0), total.n);
  const st = await one("select * from system_status()");
  assert.ok(st.sender_last_run);
});
