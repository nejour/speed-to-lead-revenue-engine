// "A human reply stops all automation for that lead."
// Three ways a human can step in:
//   1. the lead replies to one of our emails (Gmail inbox)
//   2. a team member replies to the lead from the same Gmail (Gmail sent)
//   3. a team member takes over in GoHighLevel: tag AA-human-takeover, or the
//      GHL "Customer replied" trigger for SMS / other channels (webhook)

import { cleanText } from "./util.mjs";

function parseAddress(v) {
  if (!v) return null;
  if (typeof v === "object") {
    const first = (v.value && v.value[0]) || v[0] || v;
    return first && first.address ? String(first.address).toLowerCase() : parseAddress(v.text);
  }
  const m = String(v).match(/<([^>]+)>/) || String(v).match(/([^\s<>,;]+@[^\s<>,;]+)/);
  return m ? m[1].toLowerCase() : null;
}

const AUTO_REPLY = /(out of (the )?office|automatic reply|auto[- ]?reply|autoreply|away from (the )?office|on vacation|delivery status notification|undeliverable|mail delivery (failed|subsystem))/i;

// item: one n8n Gmail Trigger item. box: 'inbox' (lead replied) | 'sent' (team replied)
export function normalizeGmailItem(item, box) {
  const j = item || {};
  const subject = cleanText(j.subject || j.Subject, 300) || "";
  const from = parseAddress(j.from || j.From);
  const to = parseAddress(j.to || j.To);
  const headers = j.headers || {};
  const autoHeader = String(headers["auto-submitted"] || headers["Auto-Submitted"] || "").toLowerCase();
  const out = {
    event_key: `human:gmail:${j.id}`,
    channel: "gmail",
    who: box === "sent" ? "team" : "lead",
    action: "pause",
    gmail_id: cleanText(j.id, 100),
    thread_id: cleanText(j.threadId, 100),
    email: box === "sent" ? to : from,
    subject,
    contact_id: null,
    reason: box === "sent" ? "A team member replied by email" : "The lead replied by email",
    skip: null,
  };
  if (!out.gmail_id) out.skip = "no Gmail message id";
  else if (box === "inbox" && /mailer-daemon|postmaster/i.test(from || "")) out.skip = "bounce";
  else if (box === "inbox" && (AUTO_REPLY.test(subject) || (autoHeader && autoHeader !== "no"))) out.skip = "automatic reply (out of office), not a human";
  return out;
}

// body from the GoHighLevel workflow webhook.
export function normalizeGhlHumanWebhook(body, nowIso = new Date().toISOString()) {
  const b = body || {};
  const cd = b.customData || b.custom_data || {};
  const action = String(cd.action || b.action || "pause").toLowerCase() === "resume" ? "resume" : "pause";
  const contact_id = cleanText(cd.contact_id || b.contact_id || b.contactId, 100);
  const email = (cleanText(cd.email || b.email, 200) || "").toLowerCase() || null;
  // GHL sends no event id. Retries of the same action within 10 minutes count as one.
  const bucket = Math.floor(new Date(nowIso).getTime() / 600000);
  return {
    event_key: `human:ghl:${contact_id || email}:${action}:${bucket}`,
    channel: "ghl",
    who: "team",
    action,
    gmail_id: null,
    thread_id: null,
    email,
    subject: null,
    contact_id,
    reason: cleanText(cd.reason || b.reason, 200) || (action === "pause" ? "Team took over in GoHighLevel" : "Team handed the lead back to automation"),
    skip: contact_id || email ? null : "no contact id or email",
  };
}
