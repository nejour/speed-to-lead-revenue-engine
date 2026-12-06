// GoHighLevel helpers used inside the workflows.
//
// The sandbox token cannot call the GHL API (no scopes), so n8n never calls
// the API. Instead every change is POSTed to ONE GHL workflow,
// "AA-S2L Sync from n8n" (trigger: Inbound Webhook). That GHL workflow
// creates/updates the contact, moves the deal to the stage, adds the note
// and adds tags. Its URL is the setting ghl_sync_url.

import { splitName } from "./util-work-around.mjs";

export const SOURCE_NAMES = { meta: "AA Meta Ads", website: "AA Website", referral: "AA Referral" };

// What the GHL workflow does for each event (its first If/Else splits on this).
export const GHL_EVENTS = ["new_lead", "stage_change", "human_takeover"];

const str = (v) => (v === undefined || v === null ? "" : String(v));

// The one payload shape sent to the GHL workflow. Every field is always present
// and always a string ("" when empty), so the GHL field mapping never breaks.
export function ghlSyncBody(event, lead, { stage = "", note = "", qualification = "", tag = "" } = {}) {
  if (!GHL_EVENTS.includes(event)) throw new Error(`Unknown GHL event "${event}"`);
  if (!lead || !lead.email) throw new Error("ghlSyncBody needs a lead with an email");
  const { first, last } = splitName(lead.full_name);
  const sourceName = SOURCE_NAMES[lead.source] || "";
  return {
    event,
    email: str(lead.email),
    first_name: str(first),
    last_name: str(last),
    full_name: str(lead.full_name),
    phone: str(lead.phone),
    company: str(lead.company),
    website: str(lead.website),
    source: sourceName,
    qualification: str(qualification),
    stage: str(stage),
    opportunity_name: `${lead.full_name || lead.email} - ${sourceName.replace("AA ", "") || "Lead"}`,
    note: str(note),
    tag: str(tag),
  };
}
