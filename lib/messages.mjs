// Every email the system can send, and when. One place to change wording or timing.

import { escapeHtml, firstName, splitName, addMinutes } from "./util.mjs";

// Pipeline stages in GoHighLevel (pipeline "AA-Speed to Lead"), in order.
export const STAGES = {
  needs_review: "Needs Review",
  not_qualified: "Not Qualified",
  qualified: "Qualified - Link Sent",
  booked: "Call Booked",
  rescheduled: "Call Rescheduled",
  cancelled: "Call Cancelled",
  no_show: "No-Show",
  showed: "Showed",
};
export const STAGE_ORDER = Object.values(STAGES);

// Timings in minutes. "at" = minutes after now; "before" = minutes before the call.
export const PLANS = {
  "Qualified":     [{ kind: "booking_link", at: 0 }, { kind: "book_nudge_1", at: 24 * 60 }, { kind: "book_nudge_2", at: 72 * 60 }],
  "Not Qualified": [{ kind: "polite_reply", at: 0 }],
  "Needs Review":  [{ kind: "review_ack", at: 0 }],
  booked:          [{ kind: "booking_confirm", at: 0 }, { kind: "reminder_24h", before: 24 * 60 }, { kind: "reminder_1h", before: 60 }],
  rescheduled:     [{ kind: "reschedule_confirm", at: 0 }, { kind: "reminder_24h", before: 24 * 60 }, { kind: "reminder_1h", before: 60 }],
  cancelled:       [{ kind: "cancel_rebook_1", at: 0 }, { kind: "cancel_rebook_2", at: 48 * 60 }],
  no_show:         [{ kind: "noshow_rebook_1", at: 10 }, { kind: "noshow_rebook_2", at: 24 * 60 }, { kind: "noshow_rebook_3", at: 72 * 60 }],
  showed:          [],
};

// The first email a lead gets. Its send time is the "first reply" on the dashboard.
export const FIRST_REPLY_KINDS = ["booking_link", "polite_reply", "review_ack"];

export function bookingLink(settings, lead) {
  const base = settings.booking_url || "";
  const { first, last } = splitName(lead.full_name);
  const q = [["first_name", first], ["last_name", last], ["email", lead.email], ["phone", lead.phone || ""]]
    .filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
  return base + (q ? (base.includes("?") ? "&" : "?") + q : "");
}

export function formatCallTime(iso, tz) {
  try {
    return new Intl.DateTimeFormat("en-US", {
      weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit",
      timeZone: tz || "America/New_York", timeZoneName: "short",
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toUTCString();
  }
}

function wrap(lead, settings, paragraphs, cta) {
  const p = paragraphs.map((t) => `<p>${t}</p>`).join("");
  const button = cta ? `<p><a href="${escapeHtml(cta.url)}" style="display:inline-block;background:#14213a;color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(cta.label)}</a></p><p style="font-size:13px;color:#555">Or copy this link: ${escapeHtml(cta.url)}</p>` : "";
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14213a"><p>Hi ${escapeHtml(firstName(lead.full_name))},</p>${p}${button}<p>${escapeHtml(settings.sender_name || "The team")}<br>${escapeHtml(settings.agency_name || "")}</p></div>`;
}

export function renderMessage(kind, { lead, settings, appt }) {
  const agency = escapeHtml(settings.agency_name || "our team");
  const link = { url: bookingLink(settings, lead), label: "Pick a time for your call" };
  const when = appt ? escapeHtml(formatCallTime(appt.start_at, settings.timezone)) : "";
  const company = lead.company ? ` at ${escapeHtml(lead.company)}` : "";
  const T = {
    booking_link: ["Your strategy call with " + (settings.agency_name || "us"), [
      `Thanks for reaching out about growth${company}. From what you shared, it sounds like we can help.`,
      "The next step is a free 30-minute strategy call. Pick any time that suits you below.",
    ], link],
    book_nudge_1: ["Still keen to talk growth?", [
      "Just checking you saw the link to book your free strategy call. It takes 10 seconds and the calendar shows live availability.",
    ], link],
    book_nudge_2: ["Last nudge from me", [
      "I don't want to fill your inbox, so this is my last reminder. If growing your pipeline is still on your list, grab a time below and we'll come prepared with ideas for your business.",
    ], link],
    polite_reply: ["Thanks for getting in touch", [
      `Thank you for your interest in ${agency}. We read every request carefully.`,
      "Right now our programs are built for B2B companies with a dedicated monthly marketing budget, so we're probably not the best fit for you at this stage.",
      "If things change, just reply to this email and we'll happily take another look.",
    ], null],
    review_ack: ["We got your request", [
      `Thanks for reaching out to ${agency}. A strategist is looking at your details now and will reply personally within one business day.`,
    ], null],
    booking_confirm: ["Confirmed: your strategy call on " + (appt ? formatCallTime(appt.start_at, settings.timezone) : ""), [
      `You're booked in for <b>${when}</b>.`,
      "To make the 30 minutes count, have a rough idea of your current lead volume and monthly marketing budget. If you need to move the call, use the link in your calendar invite.",
    ], null],
    reschedule_confirm: ["Updated: your call is now on " + (appt ? formatCallTime(appt.start_at, settings.timezone) : ""), [
      `No problem, your call has moved to <b>${when}</b>. Your earlier reminders are cancelled and you'll get new ones for this time.`,
    ], null],
    reminder_24h: ["Tomorrow: your strategy call", [`A quick reminder that we're speaking <b>${when}</b>. See you then!`], null],
    reminder_1h: ["In 1 hour: your strategy call", [`We're speaking in about an hour (<b>${when}</b>). The meeting link is in your calendar invite.`], null],
    cancel_rebook_1: ["Sorry we won't speak this time", [
      "Your call has been cancelled. If you'd still like to talk, you can pick a new time below whenever suits you.",
    ], link],
    cancel_rebook_2: ["Want to pick a new time?", ["Just making sure you have the link if you'd like to rebook your strategy call."], link],
    noshow_rebook_1: ["We missed you today", [
      "We were ready for our call but couldn't connect. No worries, these things happen. Pick a new time below.",
    ], link],
    noshow_rebook_2: ["Shall we try again?", ["Your spot is still open. Choose a time that works better for you."], link],
    noshow_rebook_3: ["Closing the loop", [
      "This is my last message about the call. If now isn't the right time, no problem. The link below stays open if you change your mind.",
    ], link],
  };
  const t = T[kind];
  if (!t) throw new Error(`No email template for "${kind}"`);
  return { subject: t[0], body_html: wrap(lead, settings, t[1], t[2]) };
}

// Messages a lead should get right after qualification.
export function planLeadMessages(lead, qualification, settings, now) {
  return (PLANS[qualification] || []).map((step) => ({
    kind: step.kind,
    dedupe_key: `lead:${lead.id}:${step.kind}`,
    appointment_id: null,
    appt_version: null,
    to_email: lead.email,
    send_at: addMinutes(now, step.at).toISOString(),
    ...renderMessage(step.kind, { lead, settings }),
  }));
}

// Messages after an appointment change. Reminders that would already be in the
// past (or within 2 minutes) are skipped.
export function planAppointmentMessages(action, lead, appt, settings, now) {
  const out = [];
  for (const step of PLANS[action] || []) {
    const sendAt = step.before !== undefined ? addMinutes(appt.start_at, -step.before) : addMinutes(now, step.at);
    if (step.before !== undefined && sendAt.getTime() < new Date(now).getTime() + 2 * 60000) continue;
    out.push({
      kind: step.kind,
      dedupe_key: `appt:${appt.id}:v${appt.version}:${step.kind}`,
      appointment_id: appt.id,
      appt_version: appt.version,
      to_email: lead.email,
      send_at: sendAt.toISOString(),
      ...renderMessage(step.kind, { lead, settings, appt }),
    });
  }
  return out;
}
