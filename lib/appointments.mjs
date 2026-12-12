// Booking events from the GoHighLevel calendar.
// GHL tells us "something happened to appointment X". We then read the real
// appointment from the GHL API and compare it with what we stored, so the
// decision never depends on the order or the number of webhook copies.

import { cleanText, hashText, toIso } from "./util.mjs";
import { STAGES, planAppointmentMessages } from "./messages.mjs";

const STATUS_MAP = {
  new: "booked", confirmed: "booked", booked: "booked", rescheduled: "booked",
  cancelled: "cancelled", canceled: "cancelled", invalid: "cancelled",
  noshow: "no_show", no_show: "no_show", "no-show": "no_show",
  showed: "showed", show: "showed", completed: "showed",
};

export function normalizeApptStatus(s) {
  const k = String(s || "").trim().toLowerCase().replace(/\s+/g, "");
  return STATUS_MAP[k] || null;
}

// The GHL workflow "Webhook" action sends contact fields at the top, the
// appointment under "calendar", and anything we add under "customData".
export function normalizeAppointmentWebhook(body) {
  const b = body || {};
  const cd = b.customData || b.custom_data || {};
  const cal = b.calendar || b.appointment || {};
  const out = {
    appointment_id: cleanText(cd.appointment_id || b.appointment_id || cal.appointmentId || cal.appointment_id || cal.id, 100),
    contact_id: cleanText(cd.contact_id || b.contact_id || b.contactId || cal.contactId, 100),
    email: (cleanText(cd.email || b.email || b.contact?.email, 200) || "").toLowerCase() || null,
    status_hint: normalizeApptStatus(cd.status || cal.appoinmentStatus || cal.appointmentStatus || cal.status || b.status),
    // The first value that is a real date wins: GHL's {{appointment.start_time}} custom value is only "9:30 AM".
    start_hint: toIso(cd.start_time) || toIso(cal.startTime) || toIso(cal.start_time) || toIso(b.start_time),
  };
  const errors = [];
  if (!out.appointment_id) errors.push("no appointment id in the webhook");
  return { ok: errors.length === 0, errors, ...out };
}

// Response of GET /calendars/events/appointments/{id}. Falls back to the
// webhook's own values if the API call failed.
export function normalizeGhlAppointment(apiResponse, hint) {
  const a = (apiResponse && (apiResponse.appointment || apiResponse.event)) || (apiResponse && apiResponse.id ? apiResponse : null);
  const fromApi = !!(a && a.id && !apiResponse.error);
  const appt = {
    id: fromApi ? a.id : hint.appointment_id,
    contact_id: (fromApi && a.contactId) || hint.contact_id,
    status: fromApi ? normalizeApptStatus(a.appointmentStatus || a.appoinmentStatus || a.status) : hint.status_hint,
    start_at: fromApi ? toIso(a.startTime) : hint.start_hint,
    updated: fromApi ? cleanText(a.dateUpdated || a.updatedAt, 60) : null,
    verified: fromApi,
  };
  const errors = [];
  const apiErr = apiResponse && apiResponse.error ? JSON.stringify(apiResponse.error) : "";
  if (!fromApi && /\b(404|not found)\b/i.test(apiErr)) {
    errors.push(`GoHighLevel has no appointment ${hint.appointment_id}, so this webhook was ignored`);
    return { ok: false, errors, event_key: `appt:missing:${hint.appointment_id}`, appt };
  }
  if (!appt.status) errors.push("could not tell the appointment status");
  if (!appt.start_at) errors.push("could not tell the appointment time");
  const event_key = `appt:${appt.id}:${appt.status}:${appt.start_at}:${appt.updated ? hashText(appt.updated) : "-"}`;
  return { ok: errors.length === 0, errors, event_key, appt };
}

const sameMinute = (a, b) => Math.floor(new Date(a).getTime() / 60000) === Math.floor(new Date(b).getTime() / 60000);

// lead: leads row, current: stored appointment (or null), otherActive: other
// booked/rescheduled appointments of this lead, incoming: normalized appt.
// Returns a plan, or { action: 'ignore', why }.
export function decideAppointment({ lead, current, otherActive = [], incoming, settings, now }) {
  const ignore = (why) => ({ action: "ignore", why });
  let action;
  const cur = current && current.status;
  switch (incoming.status) {
    case "booked":
      if (!current) action = otherActive.length ? "rescheduled" : "booked";
      else if (cur === "booked" || cur === "rescheduled") {
        if (sameMinute(current.start_at, incoming.start_at)) return ignore("same booking, nothing changed");
        action = "rescheduled";
      } else if (cur === "showed") return ignore("call already marked as showed");
      else action = "booked"; // re-booked after cancel / no-show
      break;
    case "cancelled":
      if (cur === "cancelled") return ignore("already cancelled");
      if (cur === "showed") return ignore("call already marked as showed");
      action = "cancelled"; break;
    case "no_show":
      if (cur === "no_show") return ignore("already marked as no-show");
      action = "no_show"; break;
    case "showed":
      if (cur === "showed") return ignore("already marked as showed");
      action = "showed"; break;
    default:
      return ignore(`unknown status ${incoming.status}`);
  }

  const version = (current?.version || 0) + 1;
  const appt = { id: incoming.id, start_at: incoming.start_at, version };
  const storedStatus = action; // booked | rescheduled | cancelled | no_show | showed
  const messages = lead.automation_paused ? [] : planAppointmentMessages(action, lead, appt, settings, now);
  const label = { booked: "Call booked", rescheduled: "Call rescheduled", cancelled: "Call cancelled", no_show: "No-show", showed: "Showed up" }[action];
  return {
    action,
    appointment: { id: appt.id, lead_id: lead.id, status: storedStatus, start_at: appt.start_at, version },
    replace_ids: !current && action === "rescheduled" ? otherActive.map((a) => a.id) : [],
    stage: STAGES[action],
    messages,
    keep_keys: messages.map((m) => m.dedupe_key),
    activity: `${label} (${new Date(appt.start_at).toISOString().slice(0, 16).replace("T", " ")} UTC)` +
      (lead.automation_paused ? ", no emails because a person has taken over" : `, ${messages.length} email(s) scheduled`),
  };
}
